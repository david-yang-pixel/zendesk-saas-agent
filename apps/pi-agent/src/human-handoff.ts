import type pg from 'pg';
import type { FeishuAlertParams, HumanAlertTracker } from './alerts.js';
import { zendeskTicketUrl } from './internal-draft-delivery.js';
import { ticketIdFromDatabase } from './job-queue.js';
import { detectCustomerLanguage, SPANISH_SUPPORT_HOURS, type ReplyLanguage } from './reply-policy.js';

/**
 * Follow-up work for a customer's request for a human.
 *
 * Requests reach the human_handoffs table two ways: ingress records one in the
 * same transaction that cancels the AI run when a customer replies exactly
 * "human", 人工 or 真人; the worker records one (recordWorkerHandoff) when it
 * detects a request phrased as a sentence. This module claims those rows and,
 * for each one:
 *   1. tags the Zendesk ticket,
 *   2. alerts Feishu once,
 *   3. for a new request, sends the customer one acknowledgement through
 *      Browser Relay, unless support has already replied. That reply is fenced
 *      and never retried, so a customer can never receive it twice.
 * A failed tag or Feishu alert is retried until attempts run out.
 */

export const DEFAULT_HANDOFF_TAG = 'human_requested';
export const MAX_HANDOFF_ATTEMPTS = 5;
const HANDOFF_LEASE_SECONDS = 180;
// The loop is serial, so every external call is bounded well inside the lease.
export const HANDOFF_ALERT_TIMEOUT_MS = 10_000;
export const HANDOFF_CONVERSATION_TIMEOUT_MS = 30_000;
export const HANDOFF_REPLY_TIMEOUT_MS = 60_000;

/** True for the error an AbortSignal.timeout() raises. */
export function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

// Support hours are New York Sunday–Thursday nights, 9 PM–6 AM EDT or
// 8 PM–5 AM EST. Both are exactly 01:00–10:00 UTC, Monday–Friday, so the
// window needs no time-zone database and is the same on DST transition days.
const SUPPORT_START_UTC_HOUR = 1;
const SUPPORT_END_UTC_HOUR = 10;

export function isWithinSupportHours(now: Date): boolean {
  const day = now.getUTCDay(); // 0 = Sunday
  const hour = now.getUTCHours();
  return day >= 1 && day <= 5 && hour >= SUPPORT_START_UTC_HOUR && hour < SUPPORT_END_UTC_HOUR;
}

// Keep in sync with customerFooter() in reply-policy.ts (a test checks this).
export const SUPPORT_HOURS_TEXT: Record<ReplyLanguage, string> = {
  en: 'Sunday–Thursday nights, 9:00 PM–6:00 AM EDT (daylight saving time) or 8:00 PM–5:00 AM EST (standard time)',
  es: SPANISH_SUPPORT_HOURS,
  zh: '纽约时间：周日至周四晚间，夏令时 21:00 至次日 6:00，标准时间 20:00 至次日 5:00',
  ja: 'ニューヨーク時間：日曜～木曜、夏時間 21:00～翌6:00、標準時間 20:00～翌5:00',
};

export function handoffAcknowledgement(language: ReplyLanguage, inSupportHours: boolean): string {
  if (inSupportHours) {
    switch (language) {
      case 'es':
        return 'Gracias por escribirnos. Hemos derivado tu solicitud al equipo de soporte humano. Un especialista te atenderá en breve.';
      case 'zh':
        return '您好，已为您转接人工支持，工程师马上就来，请您稍等一会。';
      case 'ja':
        return 'お問い合わせありがとうございます。サポート担当者におつなぎしました。まもなく担当者が対応いたしますので、少々お待ちください。';
      default:
        return 'Thanks for reaching out. Your request has been passed to our human support team, and a support engineer will be with you shortly. Please wait a moment.';
    }
  }
  switch (language) {
    case 'es':
      return `Gracias por escribirnos. Hemos derivado tu solicitud al equipo de soporte humano. En este momento estamos fuera del horario de atención. Un especialista revisará tu caso en cuanto se reanude la atención, ${SUPPORT_HOURS_TEXT.es} (hora de Nueva York).`;
    case 'zh':
      return `您好，已为您转接人工支持。当前不在人工服务时间内，人工支持会在服务时间内第一时间查看您的问题（${SUPPORT_HOURS_TEXT.zh}）。`;
    case 'ja':
      return `お問い合わせありがとうございます。サポート担当者におつなぎしました。現在はサポート時間外のため、サポート時間内に担当者が最優先で確認いたします（${SUPPORT_HOURS_TEXT.ja}）。`;
    default:
      return `Thanks for reaching out. Your request has been passed to our human support team. We are currently outside support hours, so a support engineer will review your issue first thing during support hours (New York time): ${SUPPORT_HOURS_TEXT.en}.`;
  }
}

// The footer tells every customer to reply with the English word "human", so
// that word says nothing about their language; 人工 and 真人 still read as Chinese.
const ENGLISH_HUMAN_ONLY = /^[\s\p{P}]*human[\s\p{P}]*$/iu;

export function handoffLanguage(customerMessage: string, conversationContext = ''): ReplyLanguage {
  const message = ENGLISH_HUMAN_ONLY.test(customerMessage) ? '' : customerMessage;
  const context = conversationContext
    .split(/\n\n(?=(?:Customer|Support) \[)/)
    .filter(block => !(block.startsWith('Customer [') &&
      ENGLISH_HUMAN_ONLY.test(block.slice(block.indexOf('\n') + 1))))
    .join('\n\n');
  return detectCustomerLanguage(message, context);
}

/** Add tags to a ticket. Zendesk's PUT .../tags.json adds without removing existing tags. */
export async function addZendeskTicketTags(options: {
  baseUrl: string;
  email: string;
  apiToken: string;
  ticketId: number;
  tags: string[];
  fetchImpl?: typeof fetch;
}): Promise<void> {
  if (!options.email.trim() || !options.apiToken.trim()) {
    throw new Error('Zendesk credentials are missing');
  }
  const url = zendeskTicketUrl(options.baseUrl, options.ticketId, 'tags');
  const authorization = Buffer.from(`${options.email.trim()}/token:${options.apiToken.trim()}`).toString('base64');
  const response = await (options.fetchImpl ?? fetch)(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${authorization}` },
    body: JSON.stringify({ tags: options.tags }),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  if (!response.ok) {
    // Never log the response body: it may contain customer data.
    throw new Error(`Zendesk tag request failed with HTTP ${response.status}`);
  }
}

export interface HandoffRow {
  handoff_id: string;
  ticket_id: number;
  acknowledge: boolean;
  customer_message: string | null;
  attempts: number;
  alerted_at: Date | null;
  tagged_at: Date | null;
  ack_state: string | null;
}

type Queryable = Pick<pg.Pool, 'query'>;

export type WorkerHandoffOutcome = 'recorded' | 'already_locked' | 'resume_changed' | 'lease_lost';

/**
 * Lock the ticket for humans and record a handoff for a request the worker
 * detected. If the ticket is already locked, whoever locked it (usually
 * ingress, for an exact "human") already recorded the handoff, so nothing is
 * added. Only a request in the customer's unanswered messages is acknowledged;
 * one found only in older history is alerted and tagged but not answered.
 */
export async function recordWorkerHandoff(
  pool: Pick<pg.Pool, 'connect'>,
  options: { jobId: string; ticketId: number; customerMessage: string; acknowledge: boolean; reason: string;
    leaseOwner: string; attempt: number; generation: number;
    observedResume?: { occurredAt: Date | string; cursor: string | null } | null; requestOccurredAt?: string },
): Promise<WorkerHandoffOutcome> {
  const handoffId = `handoff:${options.jobId}`;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO ticket_states (ticket_id, updated_at) VALUES ($1, NOW()) ON CONFLICT (ticket_id) DO NOTHING`,
      [options.ticketId],
    );
    const state = await client.query(`
      SELECT human_cancelled_at,
        (human_resumed_at IS DISTINCT FROM $2::timestamptz OR human_resume_cursor IS DISTINCT FROM $3::text) AS resume_changed
      FROM ticket_states WHERE ticket_id = $1 FOR UPDATE
    `, [options.ticketId, options.observedResume?.occurredAt ?? null, options.observedResume?.cursor ?? null]);
    if (state.rows[0]?.resume_changed) {
      await client.query('COMMIT');
      return 'resume_changed';
    }
    if (state.rows[0]?.human_cancelled_at) {
      await client.query('COMMIT');
      return 'already_locked';
    }
    const owned = await client.query(`
      SELECT 1 FROM case_jobs j JOIN ticket_states s ON s.ticket_id = j.ticket_id AND s.generation = j.generation
      WHERE j.job_id = $1 AND j.ticket_id = $2 AND j.status = 'running' AND j.lease_owner = $3
        AND j.attempts = $4 AND j.generation = $5 AND j.lease_expires_at > clock_timestamp() FOR UPDATE OF j
    `, [options.jobId, options.ticketId, options.leaseOwner, options.attempt, options.generation]);
    if (!owned.rowCount) {
      await client.query('COMMIT');
      return 'lease_lost';
    }
    await client.query(
      'UPDATE ticket_states SET human_cancelled_at = COALESCE($2::timestamptz, NOW()), updated_at = NOW() WHERE ticket_id = $1',
      [options.ticketId, options.requestOccurredAt ?? null],
    );
    // An internal event, so the in-flight monitor does not read it as a new
    // customer message; human_handoffs.handoff_id references it.
    await client.query(`
      INSERT INTO events (event_id, ticket_id, occurred_at, source, customer_origin, event_type, payload, received_at)
      VALUES ($1, $2, COALESCE($4::timestamptz, NOW()), 'pi-agent', 'internal', 'human.handoff_detected', $3::json, NOW())
      ON CONFLICT (event_id) DO NOTHING
    `, [handoffId, options.ticketId, JSON.stringify({ job_id: options.jobId, reason: options.reason }), options.requestOccurredAt ?? null]);
    await client.query(`
      INSERT INTO human_handoffs (handoff_id, ticket_id, acknowledge, customer_message, status, attempts, available_at, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'pending', 0, NOW(), NOW(), NOW())
      ON CONFLICT (handoff_id) DO NOTHING
    `, [handoffId, options.ticketId, options.acknowledge, options.customerMessage.trim() || null]);
    await client.query('COMMIT');
    return 'recorded';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Claim the next due handoff, or reclaim one whose lease expired. */
export async function claimNextHandoff(pool: Queryable): Promise<HandoffRow | null> {
  // A row that keeps losing its lease is given up instead of retried forever.
  await pool.query(`
    UPDATE human_handoffs
    SET status = 'failed', lease_expires_at = NULL, updated_at = NOW(),
        last_error = COALESCE(last_error, 'lease_expired_max_attempts_exceeded')
    WHERE status = 'processing' AND lease_expires_at <= NOW() AND attempts >= $1
  `, [MAX_HANDOFF_ATTEMPTS]);
  const res = await pool.query(`
    WITH next AS (
      SELECT handoff_id FROM human_handoffs
      WHERE attempts < $1 AND (
        (status = 'pending' AND available_at <= NOW())
        OR (status = 'processing' AND lease_expires_at <= NOW())
      )
      ORDER BY available_at, created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE human_handoffs h
    SET status = 'processing', attempts = h.attempts + 1,
        lease_expires_at = NOW() + make_interval(secs => $2), updated_at = NOW()
    FROM next
    WHERE h.handoff_id = next.handoff_id
    RETURNING h.handoff_id, h.ticket_id, h.acknowledge, h.customer_message,
              h.attempts, h.alerted_at, h.tagged_at, h.ack_state
  `, [MAX_HANDOFF_ATTEMPTS, HANDOFF_LEASE_SECONDS]);
  const row = res.rows[0];
  if (!row) return null;
  return { ...row, ticket_id: ticketIdFromDatabase(row.ticket_id) } as HandoffRow;
}

export interface HandoffDependencies {
  pool: Queryable;
  tag: string;
  now: () => Date;
  alertTracker: Pick<HumanAlertTracker, 'shouldAlert' | 'recordAlert'>;
  /** Resolves true once Feishu accepted the alert (or alerts are disabled). */
  sendAlert: (params: FeishuAlertParams) => Promise<boolean>;
  addTags: (ticketId: number, tags: string[]) => Promise<void>;
  /** The public conversation: picks the reply language and shows whether support already replied. */
  loadConversation: (ticketId: number) => Promise<{ message: string; conversationContext: string; isAlreadyAnswered?: boolean }>;
  /** Send one public reply; throws unless the relay reports it as sent. */
  sendReply: (ticketId: number, body: string) => Promise<void>;
  log?: Pick<Console, 'log' | 'warn'>;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export async function processHandoff(row: HandoffRow, deps: HandoffDependencies): Promise<void> {
  const log = deps.log ?? console;
  const ticketId = row.ticket_id;
  const inHours = isWithinSupportHours(deps.now());
  const customerMessage = row.customer_message?.trim() || 'human';
  // An admin pressed 转人工 in the console: nothing was asked for by a customer, so
  // the alert must not say so or show a message that is only the 'human' default.
  const byOperator = isOperatorHandoff(row);

  // 1. Tag (retried).
  let tagError: string | undefined;
  if (!row.tagged_at) {
    try {
      await deps.addTags(ticketId, [deps.tag]);
      await deps.pool.query(
        'UPDATE human_handoffs SET tagged_at = NOW(), updated_at = NOW() WHERE handoff_id = $1',
        [row.handoff_id],
      );
    } catch (error) {
      tagError = errorText(error);
      log.warn(`[Handoff] Tagging ticket #${ticketId} failed (attempt ${row.attempts}/${MAX_HANDOFF_ATTEMPTS}): ${tagError}`);
    }
  }

  // 2. Alert once (retried until Feishu accepts it). A repeated command inside
  // the cooldown is not re-announced, but the first command of a takeover is.
  let alertError: string | undefined;
  if (!row.alerted_at) {
    let delivered = true;
    if (row.acknowledge || deps.alertTracker.shouldAlert(ticketId)) {
      const tagLine = tagError
        ? `打标签 ${deps.tag} 失败，将自动重试：${tagError}`
        : `已给工单打标签 ${deps.tag}。`;
      delivered = await deps.sendAlert({
        title: `🙋 工单 #${ticketId} 需要人工处理`,
        color: 'red',
        ticketId,
        status: `${byOperator ? '管理员在后台把工单转给人工' : '客户请求人工支持'}，AI 已停止回复。${inHours
          ? '当前在支持时间内，请尽快跟进。'
          : '当前不在支持时间内，请在支持时间开始后第一时间处理。'}`,
        ...(byOperator ? {} : { customerMessage: customerMessage.slice(0, 500) }),
        note: `${tagLine}\n${acknowledgementLine(row, inHours)}`,
        draftReply: row.ack_state === 'failed' || row.ack_state === 'uncertain'
          ? handoffAcknowledgement(handoffLanguage(customerMessage), inHours)
          : undefined,
      });
      if (delivered) deps.alertTracker.recordAlert(ticketId);
    } else {
      log.log(`[Handoff] Alert for ticket #${ticketId} suppressed (cooldown active).`);
    }
    if (delivered) {
      await deps.pool.query(
        'UPDATE human_handoffs SET alerted_at = NOW(), updated_at = NOW() WHERE handoff_id = $1',
        [row.handoff_id],
      );
    } else {
      alertError = 'Feishu alert was not delivered';
      log.warn(`[Handoff] Feishu alert for ticket #${ticketId} was not delivered (attempt ${row.attempts}/${MAX_HANDOFF_ATTEMPTS}).`);
    }
  }

  // A failed reply is reported in its own alert. If Feishu rejects that one,
  // re-open the takeover alert: its retry states the failure and the draft.
  const reportReplyProblem = async (params: FeishuAlertParams) => {
    if (await deps.sendAlert(params)) return;
    await deps.pool.query(
      'UPDATE human_handoffs SET alerted_at = NULL, updated_at = NOW() WHERE handoff_id = $1',
      [row.handoff_id],
    );
    alertError = [alertError, 'Feishu reply-failure alert was not delivered'].filter(Boolean).join('; ');
  };

  // 3. Acknowledge the customer at most once.
  if (row.acknowledge && row.ack_state === 'attempting') {
    // A previous attempt stopped mid-send: the customer may already have it.
    await deps.pool.query(
      `UPDATE human_handoffs SET ack_state = 'uncertain', updated_at = NOW() WHERE handoff_id = $1`,
      [row.handoff_id],
    );
    await reportReplyProblem({
      title: '⚠️ 转人工确认消息状态未知',
      color: 'orange',
      ticketId,
      status: '确认消息可能未发送',
      note: '发送转人工确认消息时 worker 中断，无法确认客户是否收到。为避免重复发送，系统不会重试，请人工检查并回复客户。',
    });
  } else if (row.acknowledge && !row.ack_state) {
    let language: ReplyLanguage;
    let alreadyAnswered = false;
    try {
      const conversation = await deps.loadConversation(ticketId);
      language = handoffLanguage(customerMessage, conversation.conversationContext);
      alreadyAnswered = Boolean(conversation.isAlreadyAnswered);
    } catch (error) {
      log.warn(`[Handoff] Could not load ticket #${ticketId} to pick the reply language: ${errorText(error)}`);
      language = handoffLanguage(customerMessage);
    }
    const body = handoffAcknowledgement(language, inHours);
    // Support may have replied while this row waited (a backlog or a restart);
    // promising that a human is on the way would then be wrong.
    const claimed = alreadyAnswered ? { rowCount: 0 } : await deps.pool.query(
      `UPDATE human_handoffs SET ack_state = 'attempting', updated_at = NOW()
       WHERE handoff_id = $1 AND ack_state IS NULL RETURNING handoff_id`,
      [row.handoff_id],
    );
    if (alreadyAnswered) {
      await deps.pool.query(
        `UPDATE human_handoffs SET ack_state = 'skipped', updated_at = NOW() WHERE handoff_id = $1 AND ack_state IS NULL`,
        [row.handoff_id],
      );
      log.log(`[Handoff] Support already replied on ticket #${ticketId}; acknowledgement skipped.`);
    } else if ((claimed.rowCount ?? 0) === 1) {
      try {
        await deps.sendReply(ticketId, body);
        await deps.pool.query(
          `UPDATE human_handoffs SET ack_state = 'sent', ack_sent_at = NOW(), updated_at = NOW() WHERE handoff_id = $1`,
          [row.handoff_id],
        );
        log.log(`[Handoff] Acknowledged human request on ticket #${ticketId} (${language}, ${inHours ? 'in' : 'outside'} support hours).`);
      } catch (error) {
        const reason = errorText(error);
        if (isTimeoutError(error)) {
          // The relay may still post it: report it as unknown, never resend.
          await deps.pool.query(
            `UPDATE human_handoffs SET ack_state = 'uncertain', updated_at = NOW() WHERE handoff_id = $1`,
            [row.handoff_id],
          );
          await reportReplyProblem({
            title: '⚠️ 转人工确认消息状态未知',
            color: 'orange',
            ticketId,
            status: '确认消息发送超时',
            reason,
            draftReply: body,
            note: '发送转人工确认消息超时，无法确认客户是否收到。为避免重复发送，系统不会重试，请人工检查并回复客户。',
          });
        } else {
          await deps.pool.query(
            `UPDATE human_handoffs SET ack_state = 'failed', updated_at = NOW() WHERE handoff_id = $1`,
            [row.handoff_id],
          );
          await reportReplyProblem({
            title: '🚨 转人工确认消息发送失败',
            color: 'orange',
            ticketId,
            status: '未能自动回复客户',
            reason,
            draftReply: body,
            note: '客户已请求人工，但自动确认消息发送失败。为避免重复发送，系统不会重试，请人工回复客户。',
          });
        }
      }
    }
  }

  // 4. Finish, or schedule another attempt at the tag or the alert.
  const retryError = [tagError, alertError].filter(Boolean).join('; ');
  if (!retryError) {
    await deps.pool.query(
      `UPDATE human_handoffs SET status = 'completed', lease_expires_at = NULL, last_error = NULL, updated_at = NOW()
       WHERE handoff_id = $1`,
      [row.handoff_id],
    );
    return;
  }
  if (row.attempts >= MAX_HANDOFF_ATTEMPTS) {
    await deps.pool.query(
      `UPDATE human_handoffs SET status = 'failed', lease_expires_at = NULL, last_error = $2, updated_at = NOW()
       WHERE handoff_id = $1`,
      [row.handoff_id, retryError],
    );
    await deps.sendAlert(tagError && !alertError
      ? {
        title: 'ℹ️ 转人工工单打标签失败（低优先级）',
        ticketId,
        status: `打标签 ${deps.tag} 已重试 ${row.attempts} 次仍失败`,
        reason: tagError,
        note: '转人工提醒和客户确认不受影响，请手动给工单加上该标签。',
      }
      : {
        title: `🙋 工单 #${ticketId} 需要人工处理（提醒多次发送失败后重发）`,
        color: 'red',
        ticketId,
        status: `${byOperator ? '管理员在后台把工单转给人工' : '客户请求人工支持'}，AI 已停止回复；转人工处理已重试 ${row.attempts} 次仍未完成`,
        reason: retryError,
        ...(byOperator ? {} : { customerMessage: customerMessage.slice(0, 500) }),
        note: tagError ? `请手动给工单加上标签 ${deps.tag}，并尽快跟进客户。` : '请尽快跟进客户。',
      });
    return;
  }
  await deps.pool.query(
    `UPDATE human_handoffs SET status = 'pending', lease_expires_at = NULL, last_error = $2,
       available_at = NOW() + make_interval(secs => $3), updated_at = NOW()
     WHERE handoff_id = $1`,
    [row.handoff_id, retryError, 30 * row.attempts],
  );
}

/** The admin console's 转人工 records its handoff under this prefix (api_v2.escalate_job). */
function isOperatorHandoff(row: HandoffRow): boolean {
  return row.handoff_id.startsWith('handoff:operator:');
}

function acknowledgementLine(row: HandoffRow, inHours: boolean): string {
  if (isOperatorHandoff(row)) return '本次不自动回复客户：由管理员在后台转人工。';
  if (!row.acknowledge) return '本次不自动回复客户：客户此前已请求过人工，或转人工诉求只出现在较早的对话中。';
  switch (row.ack_state) {
    case 'sent': return '已自动回复客户转人工确认消息。';
    case 'skipped': return '人工已回复客户，未再发送自动确认消息。';
    case 'failed':
    case 'uncertain': return '自动确认消息发送失败或状态未知，请人工回复客户。';
    default: return `AI 将自动回复客户：${inHours ? '人工支持马上就来，请稍等' : '当前不在支持时间，人工会在支持时间内第一时间查看'}。`;
  }
}

/** Poll and process handoffs one at a time until isRunning() turns false. */
export async function runHandoffLoop(options: {
  pool: Queryable;
  isRunning: () => boolean;
  process: (row: HandoffRow) => Promise<void>;
  idleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  while (options.isRunning()) {
    try {
      const row = await claimNextHandoff(options.pool);
      if (!row) {
        await sleep(options.idleMs ?? 1500);
        continue;
      }
      try {
        await options.process(row);
      } catch (error) {
        // The row keeps its lease and is reclaimed once it expires.
        console.error(`[Handoff] Processing ${row.handoff_id} for ticket #${row.ticket_id} failed:`, errorText(error));
      }
    } catch (error) {
      console.error('[Handoff] Polling failed:', errorText(error));
      await sleep(2000);
    }
  }
}
