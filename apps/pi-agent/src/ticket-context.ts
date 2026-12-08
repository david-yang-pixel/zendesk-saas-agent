import type { McpServiceConfig } from './mcp.js';
import type { AgentAttachment } from './agent.js';
import { callOpenConnectorCustomMcpTool, parseOpenConnectorResult } from './openconnector.js';
import { detectHumanHandoffIntent } from './intent.js';
import { loadConversation } from './conversation.js';
import { publicDeliveryIdsInBody } from './relay.js';
import { zendeskTicketUrl } from './internal-draft-delivery.js';
import { entryKeyFacts, KEY_FACTS_END, KEY_FACTS_HEADER } from './investigation-digest.js';

const KEY_FACTS_BUDGET = 6_000;

function identifier(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

const SUNCO_REFERENCE = 'zen:sunco:conversation_message:';
const COMMENT_REFERENCE = 'zen:ticket:comment:';
const CUSTOMER_TYPES = /^(?:end[-_]?user|customer|requester|user)$/;
const STAFF_TYPES = /^(?:agent|admin|staff)$/;
const AI_AGENT_TYPES = /^ai[-_]?agent$/;
const QUOTED_REPLY_FOOTER = /(?:^|\n\s*---\s*\n)(?:This reply was sent by Dify AI Agent|此回复由 Dify AI Agent 发送|この返信は Dify AI Agent が送信しました|Dify AI Agent envió esta respuesta)[\s\S]*$/i;
const AI_FOOTER_ANYWHERE = /(?:This reply was sent by Dify AI Agent|此回复由 Dify AI Agent 发送|この返信は Dify AI Agent が送信しました|Dify AI Agent envió esta respuesta)[\s\S]*$/i;

/**
 * Reply text without the footer, separators, whitespace or delivery marker. Browser Relay
 * reflows paragraphs and substitutes its own footer, so only this core is comparable.
 */
function replyFingerprint(text: string): string {
  return text.replace(AI_FOOTER_ANYWHERE, '').replace(/[\s\u200b-\u200d\u2060\u2063\ufeff]+|-{3,}/g, '');
}

/** Zendesk's conversation event ID and the SunCo message ID are different namespaces. */
export function customerEventCursors(ev: { id?: unknown; reference?: unknown }): string[] {
  const cursors = new Set<string>();
  const add = (namespace: string, id: string) => {
    if (id && !id.includes(':') && namespace.length + id.length <= 255) cursors.add(`${namespace}${id}`);
  };
  const reference = identifier(ev.reference);
  const id = identifier(ev.id);
  if (reference.startsWith(SUNCO_REFERENCE)) add('messaging:', reference.slice(SUNCO_REFERENCE.length));
  if (id.startsWith(SUNCO_REFERENCE)) add('messaging:', id.slice(SUNCO_REFERENCE.length));
  if (id.startsWith('messaging:')) add('messaging:', id.slice('messaging:'.length));
  if (reference.startsWith(COMMENT_REFERENCE)) add('zendesk:', reference.slice(COMMENT_REFERENCE.length));
  if (id.startsWith(COMMENT_REFERENCE)) add('zendesk:', id.slice(COMMENT_REFERENCE.length));
  add('zendesk:', id.startsWith('zendesk:') ? id.slice('zendesk:'.length) : id);
  return [...cursors];
}

function isContactFormOnly(text: string): boolean {
  const fields = new Set<string>();
  for (const line of text.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
    const match = /^(name|email|workspace id|plan)\s*:\s*(.+)$/i.exec(line);
    if (!match) return false;
    const field = match[1].toLowerCase();
    if (fields.has(field) || (field === 'email' && !/^[^\s@]+@[^\s@]+$/.test(match[2]))) return false;
    fields.add(field);
  }
  return fields.has('name') && fields.has('email');
}

function extractEventDetails(ev: any) {
  const content = ev.content;
  const structuredForm = /^(?:form|form[_-]?response)$/i.test(content?.type ?? ev.type ?? '') ||
    (Array.isArray(content?.fields) && !content.text && !content.body);
  const candidates = typeof content === 'string'
    ? [content, ev.body, ev.message]
    : [content?.text, content?.body, ev.body, ev.body?.text, ev.message, ev.message?.text];
  const text = candidates.find(value => typeof value === 'string' && value.trim())?.trim() ?? '';
  const fallback = typeof content?.text_fallback === 'string' ? content.text_fallback.trim() : '';
  const form = (structuredForm && !text) || isContactFormOnly(text || fallback);
  const attachments: AgentAttachment[] = [];

  function addAttachment(attachment: any, url: unknown) {
    if (typeof url !== 'string' || !url.trim()) return;
    attachments.push({
      id: identifier(attachment.id ?? attachment.attachment_id) || url,
      name: String(attachment.alt_text || attachment.file_name || attachment.name || 'attachment'),
      url,
      contentType: attachment.media_type || attachment.content_type || attachment.contentType ||
        (/\.pdf(?:$|\?)/i.test(url) ? 'application/pdf' :
          attachment.type === 'image' ? 'image/png' : undefined),
    });
  }

  if (content && typeof content === 'object') {
    const mediaUrl = content.media_url || content.mediaUrl ||
      (['image', 'file', 'audio', 'video'].includes(content.type) ? content.url || content.content_url || content.contentUrl : undefined);
    addAttachment(content, mediaUrl);
  }
  for (const list of [content?.attachments, ev.attachments]) {
    if (!Array.isArray(list)) continue;
    for (const attachment of list) {
      if (attachment && typeof attachment === 'object') {
        addAttachment(attachment, attachment.content_url || attachment.contentUrl || attachment.url || attachment.media_url || attachment.mediaUrl);
      }
    }
  }
  // HTML comments can carry an image and no text.
  if (content?.type === 'html') {
    for (const image of text.matchAll(/<img\b[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) {
      addAttachment({ type: 'image', name: 'inline image' }, image[1]);
    }
  }
  const issueText = content?.type === 'html' && !text.replace(/<[^>]*>|&nbsp;|&#160;/gi, '').trim()
    ? '' : text;
  const rendered = text || fallback || (form && content?.fields?.length ? JSON.stringify(content.fields) : '');
  return { text: form ? rendered : issueText || (content?.type === 'html' ? '' : fallback), historyText: rendered, attachments, form };
}

export interface ReadCustomerMessage {
  cursors: string[];
  occurredAt?: string;
}

/** An unreplied customer message with the content the model needs. */
export interface UnrepliedCustomerMessage extends ReadCustomerMessage {
  text: string;
  attachments: AgentAttachment[];
  requestsHuman: boolean;
}

/** Ticket fields that decide whether automation may still reply publicly. */
export interface TicketState {
  assigneeId: string | null;
  status: string;
}

export type TicketEligibility = 'eligible' | 'assigned_to_human' | 'status_ineligible' | 'unknown';

const AUTOMATED_STATUSES = new Set(['new', 'open']);

/**
 * Mirrors ingress admission: an individual assignee means a person owns the
 * ticket, and only new/open tickets are answered. Automation accounts listed
 * in CASEWORK_AUTOMATION_AUTHOR_IDS do not count as a person.
 */
export function ticketEligibility(state: TicketState | null | undefined, automationIds: ReadonlySet<string> = new Set()): TicketEligibility {
  if (!state) return 'unknown';
  const assignee = state.assigneeId?.trim();
  if (assignee && assignee !== '0' && !['null', 'none'].includes(assignee.toLowerCase()) && !automationIds.has(assignee)) {
    return 'assigned_to_human';
  }
  return AUTOMATED_STATUSES.has(state.status.trim().toLowerCase()) ? 'eligible' : 'status_ineligible';
}

interface CustomerMessage extends ReadCustomerMessage {
  formOnly: boolean;
  id: string;
  text: string;
  attachments: AgentAttachment[];
  requestsHuman: boolean;
}

export interface ConversationCoverage {
  pendingCursors: ReadonlySet<string>;
  coveredCursors: ReadonlySet<string>;
}

export interface HandoffResume {
  occurredAt: string | Date;
  /** The signed Zendesk internal note cursor, in the mention:<comment ID> namespace. */
  cursor: string | null;
}

export interface TicketContextOptions {
  handoffResume?: HandoffResume | null;
  /** Provider cursors for confirmed automated public deliveries on this ticket. */
  automatedReplyCursors?: ReadonlySet<string>;
  /** Public delivery IDs of this ticket, sent or still in flight; their body marker proves our relay posted them. */
  ownDeliveryIds?: ReadonlySet<string>;
  /** Reply bodies of this ticket's public deliveries, matched when Zendesk shows no marker. */
  ownReplyBodies?: readonly string[];
  /** Stable provider author IDs for accounts used exclusively by automation. */
  automationAuthorIds?: ReadonlySet<string>;
}

function isInternalEvent(ev: any): boolean {
  return ev.public === false || ev.is_public === false || ev.metadata?.is_public === false;
}

function resumeNoteIndex(events: any[], resume: HandoffResume | null | undefined): number {
  if (!resume?.cursor?.startsWith('mention:')) return -1;
  const commentId = resume.cursor.slice('mention:'.length);
  return events.findIndex(ev => ev && isInternalEvent(ev) && (
    identifier(ev.reference) === `${COMMENT_REFERENCE}${commentId}` ||
    identifier(ev.id) === `${COMMENT_REFERENCE}${commentId}` ||
    identifier(ev.id) === commentId
  ));
}

export interface TicketDetails {
  message: string;
  conversationContext: string;
  ticketUpdatedAt?: string;
  email?: string;
  attachments: AgentAttachment[];
  lastEventId?: string;
  lastEventTime?: string;
  customerEventsCount: number;
  hasRequestedHuman: boolean;
  latestRequestedHuman: boolean;
  humanRequestOccurredAt?: string;
  humanRequestMessage?: string;
  isAlreadyAnswered: boolean;
  /** Any public support or automated reply exists in the conversation. */
  hasSupportReply: boolean;
  unrepliedCount: number;
  contactFormOnly: boolean;
  /** The substantive customer messages actually included in the model input. */
  readCustomerMessages: ReadCustomerMessage[];
  unrepliedMessages: UnrepliedCustomerMessage[];
  /** Null when the ticket metadata could not be read. */
  ticketState: TicketState | null;
  visibleCustomerCursors: Set<string>;
  staffAnsweredCursors: string[];
}

function parseTicketState(ticket: any): TicketState | null {
  if (typeof ticket?.status !== 'string' || !ticket.status.trim()) return null;
  // A projection may omit the assignee field. Only an explicit null confirms
  // that the ticket is unassigned; a missing field needs another read.
  const assignee = ticket.assignee_id !== undefined ? ticket.assignee_id
    : ticket.assignee === null ? null : ticket.assignee?.id;
  if (assignee === null) return { assigneeId: null, status: ticket.status };
  const id = identifier(assignee);
  return id ? { assigneeId: id, status: ticket.status } : null;
}

/** Direct Zendesk read of the fields ingress admission uses; null when unavailable. */
export async function readZendeskTicketState(options: {
  baseUrl: string; email: string; apiToken: string; ticketId: number; signal?: AbortSignal; fetchImpl?: typeof fetch;
}): Promise<TicketState | null> {
  if (!options.baseUrl || !options.email.trim() || !options.apiToken.trim()) return null;
  try {
    const authorization = Buffer.from(`${options.email.trim()}/token:${options.apiToken.trim()}`).toString('base64');
    const response = await (options.fetchImpl ?? fetch)(zendeskTicketUrl(options.baseUrl, options.ticketId), {
      headers: { Authorization: `Basic ${authorization}` }, redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const ticket = ((await response.json()) as any)?.ticket;
    return parseTicketState(ticket);
  } catch {
    return null;
  }
}

export async function readTicketMetadata(ticketId: number, openConnector: McpServiceConfig, signal?: AbortSignal) {
  return callOpenConnectorCustomMcpTool(
    openConnector, 'zendesk', 'get_ticket', { ticket_id: ticketId, force_refresh: true }, signal,
  ).then(rawTicket => {
    const ticket = parseOpenConnectorResult(rawTicket)?.data?.ticket;
    const ticketState = parseTicketState(ticket);
    return { email: ticket?.requester?.email || ticket?.email || '', subject: ticket?.subject || '',
      updatedAt: typeof ticket?.updated_at === 'string' ? ticket.updated_at : undefined, ticketState };
  }).catch((error: any) => {
    console.warn('[Worker] Could not fetch ticket metadata:', error.message);
    return { email: '', subject: '', updatedAt: undefined, ticketState: null };
  });
}

export async function getTicketDetails(
  ticketId: number, openConnector: McpServiceConfig, signal?: AbortSignal, coverage?: ConversationCoverage,
  options: TicketContextOptions = {},
): Promise<TicketDetails> {
  try {
    // Metadata is optional and independent of the conversation, so both reads
    // run together; a metadata failure never blocks the conversation.
    const metadata = readTicketMetadata(ticketId, openConnector, signal);
    const [allEvents, ticketMetadata] = await Promise.all([
      loadConversation(ticketId, openConnector, signal),
      metadata,
    ]);
    let email = ticketMetadata.email;
    const subject = ticketMetadata.subject;
    if (allEvents.every(event => Number.isFinite(Date.parse(event?.created_at)))) {
      allEvents.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    }
    const resume = options.handoffResume;
    const resumeTime = resume?.occurredAt instanceof Date ? resume.occurredAt.getTime() : Date.parse(resume?.occurredAt ?? '');
    const noteIndex = resumeNoteIndex(allEvents, resume);
    const allAttachments: AgentAttachment[] = [];
    const history: string[] = [];
    const historyEntries: Array<{ customer: boolean; header: string; body: string; attachments: AgentAttachment[] }> = [];
    const visibleCustomerCursors = new Set<string>();
    const customerMessages: CustomerMessage[] = [];
    let lastReplyIndex = 0;
    let lastStaffReplyIndex = 0;
    let foundAgentReply = false;
    let latestReplyAllowsPending = false;
    let hasRequestedHuman = false;
    let humanRequestOccurredAt: string | undefined;

    // Fallback for a composer that drops the zero-width delivery marker.
    const ownReplyFingerprints = new Set((options.ownReplyBodies ?? []).map(replyFingerprint).filter(Boolean));
    for (const [index, ev] of allEvents.entries()) {
      if (!ev || isInternalEvent(ev)) continue;
      const authorType = (identifier(ev.author?.type) || identifier(ev.author?.role)).toLowerCase();
      const isCustomer = CUSTOMER_TYPES.test(authorType);
      const isAgent = STAFF_TYPES.test(authorType) || AI_AGENT_TYPES.test(authorType);
      if (!isAgent && !isCustomer) continue;
      const { text, historyText, attachments, form } = extractEventDetails(ev);
      if (isAgent && !form && (text || attachments.length)) {
        foundAgentReply = true;
        lastReplyIndex = customerMessages.length;
        const authorId = identifier(ev.author?.id ?? ev.author?.user_id ?? ev.author?.['zen:support:user_id'] ?? ev.author_id);
        const isAutomated = AI_AGENT_TYPES.test(authorType) ||
          options.automationAuthorIds?.has(authorId) ||
          publicDeliveryIdsInBody(historyText).some(id => options.ownDeliveryIds?.has(id)) ||
          customerEventCursors(ev).some(cursor => options.automatedReplyCursors?.has(cursor)) ||
          ownReplyFingerprints.has(replyFingerprint(historyText));
        // An unidentifiable legacy support reply is visible as a reply, but cannot
        // settle an exact pending message permanently or hide it from this run.
        latestReplyAllowsPending = Boolean(isAutomated) || !authorId;
        if (!latestReplyAllowsPending) lastStaffReplyIndex = customerMessages.length;
      }
      if (isCustomer) {
        allAttachments.push(...attachments);
        if (!email && Array.isArray(ev.content?.fields)) {
          email = ev.content.fields.find((field: any) => field.type === 'EMAIL')?.email || '';
        }
        const cursors = customerEventCursors(ev);
        cursors.forEach(cursor => visibleCustomerCursors.add(cursor));
        if (form || text || attachments.length) {
          const occurredAt = typeof ev.created_at === 'string' ? ev.created_at : undefined;
          const occurredTime = Date.parse(occurredAt ?? '');
          const afterResume = Number.isFinite(resumeTime) && Number.isFinite(occurredTime) && occurredTime !== resumeTime
            ? occurredTime > resumeTime
            : noteIndex === -1 || index > noteIndex;
          const requestsHuman = !form && afterResume && detectHumanHandoffIntent(text.replace(QUOTED_REPLY_FOOTER, ''));
          if (requestsHuman && Number.isFinite(occurredTime) &&
              (!humanRequestOccurredAt || occurredTime > Date.parse(humanRequestOccurredAt))) {
            humanRequestOccurredAt = occurredAt;
          }
          customerMessages.push({
            id: identifier(ev.id) || identifier(ev.reference), text, attachments, cursors,
            formOnly: form && attachments.length === 0,
            occurredAt, requestsHuman,
          });
          hasRequestedHuman ||= requestsHuman;
        }
      }
      if (historyText || attachments.length) {
        const header = `${isAgent ? 'Support' : 'Customer'} [${ev.created_at || 'time unknown'}]`;
        historyEntries.push({ customer: !isAgent, header, body: historyText, attachments });
        history.push(
          `${header}:\n${historyText.slice(0, 4000)}${historyText.length > 4000 ? '\n[Message truncated; fetch this event if needed.]' : ''}` +
          attachments.map(a => `\n[Attachment: ${a.name} (${a.contentType || 'file'}), URL: ${a.url || 'N/A'}]`).join(''),
        );
      }
    }

    // An older AI run may have posted after an admitted follow-up appeared.
    // An exact pending cursor can recover that follow-up from before the AI reply.
    const unreplied = customerMessages.filter((message, index) => {
      if (message.cursors.some(cursor => coverage?.coveredCursors.has(cursor))) return false;
      return index >= lastReplyIndex ||
        (latestReplyAllowsPending && index >= lastStaffReplyIndex && message.cursors.some(cursor => coverage?.pendingCursors.has(cursor)));
    });
    const customerMessage = unreplied.map(message => [message.text, ...message.attachments.map(a =>
      `[Attachment: ${a.name} (${a.contentType || 'file'}), URL: ${a.url || 'N/A'}]`,
    )].filter(Boolean).join('\n')).filter(Boolean).join('\n\n');
    const latest = unreplied.at(-1);
    const contactFormOnly = unreplied.length > 0 && unreplied.every(message => message.formOnly);

    const selectedIndices: Array<number | null> = history.length > 25
      ? [0, 1, null, ...history.slice(-23).map((_, offset) => history.length - 23 + offset)]
      : history.map((_, index) => index);
    const selected = selectedIndices.map(index => index === null
      ? `[${history.length - 25} older public messages omitted; fetch older history if material.]` : history[index]);
    const boundedHistory: string[] = [];
    const shown = new Set<number>();
    let remaining = 36_000;
    for (let i = selected.length - 1; i >= 0; i--) {
      if (selected[i].length > remaining) {
        boundedHistory.unshift('[Earlier public context omitted due to size; fetch it if material.]');
        break;
      }
      boundedHistory.unshift(selected[i]);
      const index = selectedIndices[i];
      if (index !== null) shown.add(index);
      remaining -= selected[i].length;
    }
    // Corrections, error codes, attempted steps and attachments in messages the
    // bounded history drops (or truncates) stay visible with their provenance.
    const keyFacts: string[] = [];
    historyEntries.forEach((entry, index) => {
      if (!entry.customer) return;
      const facts = shown.has(index) && entry.body.length <= 4000 ? [] : entryKeyFacts(entry.header, entry.body);
      if (!shown.has(index)) facts.push(...entry.attachments.map(a => `${entry.header}: [Attachment: ${a.name} (${a.contentType || 'file'}), URL: ${a.url || 'N/A'}]`));
      keyFacts.push(...facts);
    });
    const keptFacts: string[] = [];
    let factBudget = KEY_FACTS_BUDGET;
    for (let i = keyFacts.length - 1; i >= 0 && keyFacts[i].length + 3 <= factBudget; i--) {
      keptFacts.unshift(`- ${keyFacts[i]}`);
      factBudget -= keyFacts[i].length + 3;
    }
    if (keptFacts.length) boundedHistory.unshift([KEY_FACTS_HEADER, ...keptFacts, KEY_FACTS_END].join('\n'));

    return {
      message: customerMessage || subject || `Ticket #${ticketId}`,
      conversationContext: boundedHistory.join('\n\n'),
      email,
      attachments: [...new Map(allAttachments.map(attachment => [attachment.id, attachment])).values()].slice(-8),
      lastEventId: latest?.id,
      lastEventTime: latest?.occurredAt,
      customerEventsCount: unreplied.length,
      hasRequestedHuman,
      latestRequestedHuman: unreplied.some(message => message.requestsHuman),
      humanRequestOccurredAt,
      humanRequestMessage: customerMessages.filter(message => message.requestsHuman).at(-1)?.text,
      isAlreadyAnswered: unreplied.length === 0 && foundAgentReply,
      hasSupportReply: foundAgentReply,
      unrepliedCount: unreplied.length,
      contactFormOnly,
      readCustomerMessages: unreplied.map(({ cursors, occurredAt }) => ({ cursors, occurredAt })),
      unrepliedMessages: unreplied.map(({ cursors, occurredAt, text, attachments, requestsHuman }) =>
        ({ cursors, occurredAt, text, attachments, requestsHuman })),
      ticketState: ticketMetadata.ticketState,
      ticketUpdatedAt: ticketMetadata.updatedAt,
      visibleCustomerCursors,
      staffAnsweredCursors: customerMessages.slice(0, lastStaffReplyIndex)
        .flatMap(message => message.cursors).filter(cursor => coverage?.pendingCursors.has(cursor)),
    };
  } catch (error: any) {
    throw new Error(`Unable to load complete ticket context for #${ticketId}: ${error.message}`);
  }
}
