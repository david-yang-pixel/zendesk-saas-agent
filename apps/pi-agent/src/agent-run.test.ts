import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomTool } from './mcp.js';

const mocked = vi.hoisted(() => ({
  messages: [] as any[], prompts: [] as string[], tools: [] as any[],
  subscriber: undefined as ((event: any) => void) | undefined,
  initial: undefined as (() => Promise<void>) | undefined,
  initialText: undefined as string | undefined,
  recovery: undefined as (() => Promise<void>) | undefined,
  review: undefined as (() => Promise<void>) | undefined,
  reviewText: undefined as string | undefined,
  rawReviewText: undefined as string | undefined,
  fixText: undefined as string | undefined,
  reviewDecision: undefined as any,
  reviewStopReason: undefined as string | undefined,
  splitReviewText: false,
  fileHook: undefined as ((event: any) => any) | undefined,
  loaderOptions: undefined as any,
  abort: vi.fn(),
  dispose: vi.fn(),
  results: new Map<string, any>(),
}));
vi.mock('@earendil-works/pi-coding-agent', () => ({
  ModelRuntime: { create: async () => ({ registerProvider() {}, getModel: () => ({}) }) },
  createAgentSession: async (options: any) => {
    mocked.tools = options.customTools;
    return { session: {
      get messages() { return mocked.messages; },
      subscribe(callback: (event: any) => void) { mocked.subscriber = callback; },
      async prompt(prompt: string) {
        mocked.prompts.push(prompt);
        mocked.messages.push({ role: 'user', content: prompt });
        const fixing = prompt.startsWith('Output check before delivery');
        if (prompt.startsWith('Final reply quality review') || fixing) {
          if (!fixing) await mocked.review?.();
          const text = (fixing ? mocked.fixText : undefined) ?? mocked.reviewText ??
            '=== INTERNAL NOTE ===\nReply reviewed.\n=== OPERATOR ANSWER ===\n结论：已核对该工作区。\n=== CUSTOMER REPLY ===\nHello, here is what we verified.';
          const reviewedText = !fixing && mocked.rawReviewText !== undefined
            ? mocked.rawReviewText
            : text.replace(
              '=== INTERNAL NOTE ===\n', `=== INTERNAL NOTE ===\n${JSON.stringify(mocked.reviewDecision)}\n`,
            );
          mocked.messages.push({ role: 'assistant', stopReason: mocked.reviewStopReason,
            content: [{ type: 'text', text: reviewedText }, ...(mocked.splitReviewText ? [{ type: 'text', text: 'Additional reviewed next step.' }] : [])] });
          return;
        }
        if (mocked.prompts.length === 1) await mocked.initial?.();
        if (mocked.prompts.length === 2) await mocked.recovery?.();
        mocked.messages.push({ role: 'assistant', content: [{ type: 'text', text: mocked.initialText ??
          '=== INTERNAL NOTE ===\nEvidence checked.\n=== CUSTOMER REPLY ===\nHello, here is what we verified.' }] });
      },
      clearQueue() {},
      abort: mocked.abort,
      dispose: mocked.dispose,
    } };
  },
  SessionManager: { inMemory: () => ({}) },
  DefaultResourceLoader: class {
    constructor(options: any) {
      mocked.loaderOptions = options;
      for (const factory of options.extensionFactories ?? []) factory({ on(event: string, handler: any) {
        if (event === 'before_provider_request') mocked.fileHook = handler;
      } });
    }
    async reload() {}
  }, getAgentDir: () => '/tmp',
}));
vi.mock('./project-skills.js', () => ({
  getProjectSkills: () => [
    { name: 'dify-saas-support', filePath: '/tmp/SKILL.md' },
    { name: 'openconnector-routing', filePath: '/tmp/routing/SKILL.md' },
  ],
  inlineSkillBody: (skill: { name: string }) => `# Inlined ${skill.name} body`,
  createProjectSkillReadTool: () => ({ name: 'read', label: 'read', description: 'read', promptSnippet: 'read', parameters: {}, execute: async () => ({ content: [] }) }),
}));

import { runPiSupportAgent, type AgentTracePayload } from './agent.js';
import { ModelTurnTimeout } from './model-turn-watchdog.js';
import { buildInternalDraftBody } from './internal-draft-delivery.js';
const external: CustomTool = { name: 'execute_action', label: '', description: '', promptSnippet: '', parameters: {},
  execute: async id => mocked.results.get(id) ?? { ok: true, data: { content: 'Current dated policy body.' } } };
async function execute(name: string, id: string, args: any) {
  mocked.subscriber?.({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  const result = await mocked.tools.find(tool => tool.name === name).execute(id, args);
  mocked.subscriber?.({ type: 'tool_execution_end', toolCallId: id, toolName: name, args, result, isError: result.isError });
  return result;
}
const update = (id: string, checks: any[]) => execute('investigation_check', id, { checks });
const check = (id: string, source: string, kind = 'document') => ({ id, question: 'What does the current policy grant?', source, kind, status: 'pending' });
const read = (id: string, source: string, tool: string) => execute('execute_action', id, source.startsWith('dify-')
  ? { connectionName: source, actionId: 'custom_mcp.call_tool', input: { toolName: tool, arguments: {} } }
  : { connectionName: 'default', actionId: source + '.' + tool, input: {} });
const options = { ticketId: 3726, customerMessage: 'Check the education offer and credit refresh.', tools: [external], apiKey: 'test-key', modelBaseUrl: 'https://example.test/v1', modelName: 'test-model', publicReplyAllowed: false };
beforeEach(() => {
  mocked.messages = []; mocked.prompts = []; mocked.tools = []; mocked.results.clear();
  mocked.subscriber = undefined; mocked.initial = undefined; mocked.recovery = undefined;
  mocked.abort.mockReset();
  mocked.initialText = undefined;
  mocked.review = undefined; mocked.reviewText = undefined; mocked.rawReviewText = undefined; mocked.fixText = undefined; mocked.dispose.mockClear();
  mocked.reviewDecision = { approved: true, claimMode: 'qualified', answersLatestQuestion: true, requestsOnlyMissingDetails: true, usesApplicableEvidence: true };
  mocked.reviewStopReason = undefined; mocked.splitReviewText = false;
  mocked.fileHook = undefined;
});

describe('Pi Agent evidence continuation and delivery', () => {
  it('supplies the support Skill and tool directory up front instead of asking the model to read them', async () => {
    await runPiSupportAgent({ ...options, toolDirectory: 'DIRECTORY-SNAPSHOT' });
    const systemPrompt = mocked.loaderOptions.systemPromptOverride();
    expect(systemPrompt).toContain('# Inlined dify-saas-support body');
    expect(systemPrompt).toContain('DIRECTORY-SNAPSHOT');
    expect(mocked.loaderOptions.skillsOverride({ skills: [], diagnostics: [] }).skills.map((skill: any) => skill.name))
      .toEqual(['openconnector-routing']);
    expect(mocked.prompts[0]).not.toContain('/tmp/SKILL.md');
  });
  it('uses the model-reviewed reply for a contact form the worker sends to the model (not a first-contact welcome)', async () => {
    const welcome = 'Hi Alex, what would you like to work on in Dify?';
    mocked.reviewText = `=== INTERNAL NOTE ===\nReviewed the conversation.\n=== CUSTOMER REPLY ===\n${welcome}`;
    const form = 'Name: Alex\nEmail: alex@example.test\nWorkspace ID: example';
    const result = await runPiSupportAgent({ ...options, customerMessage: form,
      conversationContext: `Customer [now]:\n${form}`, publicReplyAllowed: true });
    expect(mocked.prompts[0]).toContain(`Customer Message:\n"""\n${form}\n"""`);
    expect(mocked.prompts[0]).not.toContain('Compose a brief, natural welcome');
    expect(result.customerReply).toBe(welcome);
    expect(result.trace.model).toBe(options.modelName);
  });
  it('repairs an absent plan through registered tools and stops after a reviewed read', async () => {
    mocked.recovery = async () => {
      await update('plan', [check('policy', 'feishu')]);
      await read('body', 'feishu', 'get_document_content');
      await update('review', [{ id: 'policy', status: 'verified', callIds: ['body'], explanation: 'Read the current applicable dated policy.' }]);
    };
    let captured: AgentTracePayload | undefined;
    const result = await runPiSupportAgent({ ...options, onTrace: trace => { captured = trace; } });
    expect(mocked.prompts).toHaveLength(3);
    expect(mocked.prompts[1]).toContain('No evidence plan');
    expect(captured?.toolCalls.filter(call => call.toolName === 'execute_action')).toHaveLength(1);
    expect(result.internalNote).toContain('policy [feishu]: verified');
    expect(result.reply).toBe('');
  });
  it('continues an empty search and never-discovered official source despite completed DB reads', async () => {
    mocked.initial = async () => {
      await update('plan', [check('policy', 'feishu'), check('public', 'dify-docs'), check('account', 'dify-db', 'record')]);
      await read('db', 'dify-db', 'db_gateway_query');
      await update('account-review', [{ id: 'account', status: 'verified', callIds: ['db'], explanation: 'Matching account state checked.' }]);
      mocked.results.set('empty', { ok: true, data: { results: [], total: 0 } });
      await read('empty', 'feishu', 'search_documents');
    };
    mocked.recovery = async () => {
      await read('policy-body', 'feishu', 'get_document_content');
      await read('official-body', 'dify-docs', 'official_docs_read');
      await update('review', [
        { id: 'policy', status: 'verified', callIds: ['policy-body'], explanation: 'Applicable current policy.' },
        { id: 'public', status: 'verified', callIds: ['official-body'], explanation: 'Public guidance agrees for this plan.' },
      ]);
    };
    const result = await runPiSupportAgent(options);
    expect(mocked.prompts).toHaveLength(3);
    expect(mocked.prompts[1]).toContain('search_empty');
    expect(mocked.prompts[1]).toContain('public (dify-docs, document): not_queried');
    expect(result.internalNote).not.toContain('Remaining investigation gaps');
    expect(result.customerReply).toBe('Hello, here is what we verified.');
    const draftBody = buildInternalDraftBody('job-3726', result.customerReply);
    expect(draftBody).toContain('Not sent to the customer.');
    expect(draftBody).not.toContain('Evidence coverage:');
  });
  it('keeps actual failures in the trace and still returns a useful draft', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nBilling read failed; no subscription state verified.\n=== OPERATOR ANSWER ===\n账单查询失败，订阅状态未核实。\n=== CUSTOMER REPLY ===\nI could not verify the billing records for this workspace. A billing engineer needs to check the subscription; no further customer details are missing.';
    mocked.initial = async () => {
      await update('plan', [check('account', 'dify-db', 'record')]);
      mocked.results.set('bad-sql', { isError: true, content: [{ type: 'text', text: 'Tool error: malformed SQL' }] });
      await read('bad-sql', 'dify-db', 'db_gateway_query');
      await update('review', [{ id: 'account', status: 'unresolved', callIds: ['bad-sql'], explanation: 'Query failed; account evidence remains unavailable.' }]);
    };
    const result = await runPiSupportAgent(options);
    expect(result.trace.toolCalls.find(call => call.toolCallId === 'bad-sql')).toMatchObject({ status: 'failed' });
    expect(result.customerReply).toContain('could not verify the billing records');
    expect(result.reply).toBe('');
    expect(result.internalNote).toContain('No connected business read succeeded');
  });
  it('reviews a qualified no-evidence reply without overwriting it with a template', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nNo business evidence.\n=== CUSTOMER REPLY ===\nPlease describe the error you are seeing so we can identify the affected operation.';
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true });
    expect(mocked.prompts).toHaveLength(4);
    expect(result.customerReply).toContain('describe the error');
    expect(result.reply).toContain('This reply was sent by Dify AI Agent');
    expect(result.reply).not.toContain('here is what we verified');
  });
  it('takes a pure form from clarification directly to delivery review', async () => {
    mocked.initialText = '=== INTERNAL NOTE ===\nCONVERSATION_ONLY\n=== CUSTOMER REPLY ===\nHow can we help?';
    mocked.reviewText = '=== INTERNAL NOTE ===\nOnly contact details supplied.\n=== CUSTOMER REPLY ===\nWhat would you like help with?';
    mocked.reviewDecision.claimMode = 'conversation';
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: 'Name: Alex\nEmail: alex@example.test' });
    expect(mocked.prompts).toHaveLength(2);
    expect(mocked.prompts[1]).toMatch(/^Final reply quality review/);
    expect(result.customerReply).toBe('What would you like help with?');
  });

  it('delivers ticket #5853 cleanly even if the review turn carries over CONVERSATION_ONLY before the review JSON', async () => {
    mocked.initialText = '=== INTERNAL NOTE ===\nCONVERSATION_ONLY\nRafael provided workspace details only.\n=== CUSTOMER REPLY ===\nHi Rafael, how can we help?';
    mocked.rawReviewText = [
      '=== INTERNAL NOTE ===',
      'CONVERSATION_ONLY',
      '{"approved":true,"claimMode":"conversation","answersLatestQuestion":true,"requestsOnlyMissingDetails":true,"usesApplicableEvidence":true,"claimEvidence":[]}',
      'Reviewed Rafael’s form-only message.',
      '',
      '=== CUSTOMER REPLY ===',
      'Hi Rafael, thanks for sharing your workspace details. What can we help you with in Dify?',
    ].join('\n');
    const result = await runPiSupportAgent({ ...options, ticketId: 5853, publicReplyAllowed: true, customerMessage: 'Name: Rafael\nPlan: Professional' });
    expect(mocked.prompts).toHaveLength(2);
    expect(result.customerReply).toBe('Hi Rafael, thanks for sharing your workspace details. What can we help you with in Dify?');
    expect(result.reply).toContain('This reply was sent by Dify AI Agent');
    expect(result.internalNote).toContain('Reviewed Rafael’s form-only message.');
    expect(result.internalNote).not.toContain('CONVERSATION_ONLY');
  });

  it('keeps an earlier question in context when a customer pings support', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nNo new account evidence.\n=== CUSTOMER REPLY ===\nWhat do you see when you try to remove the card?';
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: 'Hello!',
      conversationContext: 'Customer [earlier]: Why can I not remove my credit card?' });
    expect(mocked.prompts[0]).toContain('remove my credit card');
    expect(result.customerReply).toContain('remove the card');
  });

  it('answers a complete thank-you without initializing a model or investigating', async () => {
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true,
      customerMessage: 'Perfect I should be able to work with that. Thank you' });
    expect(result).not.toHaveProperty('finalCheck');
    expect(result.customerReply).toBe("You're welcome!");
    expect(result.trace.toolCalls).toEqual([]);
    expect(mocked.prompts).toEqual([]);
  });
  it('returns the final-check decision from the greeting shortcut', async () => {
    const decision = { action: 'deliver' as const, plan: { messages: [{ cursors: ['zendesk:1'] }], startingSeq: 7n } };
    const finalCheck = vi.fn(async () => decision);
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: 'Hello!', finalCheck });
    expect(finalCheck).toHaveBeenCalledExactlyOnceWith([]);
    expect(result.finalCheck).toBe(decision);
    expect(mocked.prompts).toEqual([]);
  });
  it('answers a Japanese language request directly in Japanese without tool calls', async () => {
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: '日本語で話せますか' });
    expect(result.customerReply).toContain('日本語');
    expect(result.reply).not.toContain('This reply was sent');
    expect(mocked.prompts).toEqual([]);
  });
  it.each([
    ['¡Hola!', '¡Hola! ¿En qué podemos ayudarte?'],
    ['¡Muchas gracias!', '¡De nada!'],
    ['Can we speak Spanish?', 'Sí, podemos atenderte en español. ¿En qué podemos ayudarte?'],
  ])('answers %s with a Spanish acknowledgement and footer without a model turn', async (customerMessage, acknowledgement) => {
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage });
    expect(result.customerReply).toBe(acknowledgement);
    expect(result.reply).toContain('Dify AI Agent envió esta respuesta');
    expect(result.reply).toContain('responde «human»');
    expect(mocked.prompts).toEqual([]);
  });
  it('reviews the Spanish billing question for ticket #5691 and corrects an English reply before delivery', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nReviewed.\n=== CUSTOMER REPLY ===\nFor a possible duplicate charge, check your invoices in the billing portal.';
    const spanishReply = 'Si ves dos cargos, revisa las facturas en el portal de facturación y dinos qué importes aparecen.';
    mocked.fixText = `=== INTERNAL NOTE ===\nReviewed.\n=== CUSTOMER REPLY ===\n${spanishReply}`;
    const result = await runPiSupportAgent({ ...options, ticketId: 5691, publicReplyAllowed: true, contextPrepared: true,
      customerMessage: 'Hi there. How can I help you today?\nName: Test\nEmail: test@example.invalid\nHola, ¿por qué me cobraron dos veces por la suscripción?\nConnecting you with someone now.',
    });
    expect(mocked.prompts[0]).toContain('Reply language: Spanish');
    expect(mocked.prompts.some(prompt => prompt.includes('The CUSTOMER REPLY must be written in Spanish.'))).toBe(true);
    expect(mocked.prompts.at(-1)).toContain('not written in Spanish');
    expect(result.customerReply).toBe(spanishReply);
    expect(result.reply).toContain('Dify AI Agent envió esta respuesta');
    expect(result.reply).not.toContain('This reply was sent');
  });
  it('blocks a reply that is still English after the Spanish correction turn', async () => {
    const result = runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: '¿Dónde puedo descargar mi factura?' });
    await expect(result).rejects.toThrow('customer reply must be written in Spanish');
    expect(mocked.prompts.filter(prompt => prompt.startsWith('Output check before delivery'))).toHaveLength(1);
  });
  it('keeps an operator request in Spanish on the English-draft path', async () => {
    const result = await runPiSupportAgent({ ...options, customerMessage: '¿Puedes revisar la factura?' });
    expect(mocked.prompts[0]).toContain('English customer-sendable draft');
    expect(result.customerReply).toBe('Hello, here is what we verified.');
    expect(result.reply).toBe('');
  });
  it('supplies earlier context and accepts the newly reviewed customer-language answer', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nNo account claim required.\n=== CUSTOMER REPLY ===\nエラーが発生する操作を教えてください。';
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true, customerMessage: 'まだ動きません',
      conversationContext: 'Customer: I use the Dify Cloud website.\nSupport: Please try again.' });
    expect(mocked.prompts[0]).toContain('I use the Dify Cloud website');
    expect(mocked.prompts.at(-1)).toContain('Do not ask again for details or attachments already present');
    expect(result.customerReply).toContain('教えて');
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });
  it('answers the operator first and keeps the customer draft English', async () => {
    const result = await runPiSupportAgent(options);
    expect(mocked.prompts[0]).toContain('=== OPERATOR ANSWER ===');
    expect(mocked.prompts.some(prompt => prompt.startsWith('Output check before delivery'))).toBe(false);
    expect(result.operatorAnswer).toBe('结论：已核对该工作区。');
    expect(result.customerReply).toBe('Hello, here is what we verified.');
    expect(result.reply).toBe('');
  });
  it('asks once for a missing operator answer instead of posting only the draft', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nReviewed.\n=== CUSTOMER REPLY ===\nHello, here is what we verified.';
    mocked.fixText = '=== INTERNAL NOTE ===\nReviewed.\n=== OPERATOR ANSWER ===\n这个工作区是教育版，积分不会按月刷新。\n=== CUSTOMER REPLY ===\nHello, here is what we verified.';
    const result = await runPiSupportAgent(options);
    expect(mocked.prompts.at(-1)).toContain('OPERATOR ANSWER === section is missing');
    expect(result.operatorAnswer).toBe('这个工作区是教育版，积分不会按月刷新。');
  });
  it('rewrites a public reply that is not in the language the Worker chose', async () => {
    mocked.reviewText = '=== INTERNAL NOTE ===\nReviewed.\n=== CUSTOMER REPLY ===\nYour iteration skips failed items only.';
    mocked.fixText = '=== INTERNAL NOTE ===\nReviewed.\n=== CUSTOMER REPLY ===\n失敗した項目のみスキップされます。';
    const result = await runPiSupportAgent({ ...options, publicReplyAllowed: true,
      customerMessage: 'Hi there. How can I help you today?\nName: Yusuke\nConnecting you with someone now.\nなぜイテレーションが途中で終わらないのか' });
    expect(mocked.prompts[0]).toContain('Reply language: Japanese');
    expect(mocked.prompts.at(-1)).toContain('not written in Japanese');
    expect(result.customerReply).toBe('失敗した項目のみスキップされます。');
    expect(result.reply).toContain('この返信は Dify AI Agent');
  });
  it('does not reuse the first draft if the quality review fails and disposes the session', async () => {
    mocked.review = async () => { throw new Error('review unavailable'); };
    let captured: AgentTracePayload | undefined;
    await expect(runPiSupportAgent({ ...options, onTrace: trace => { captured = trace; } })).rejects.toThrow('review unavailable');
    expect(captured?.finalReply).toBe('');
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });
  it('blocks an empty review instead of delivering the earlier draft', async () => {
    mocked.reviewText = '';
    await expect(runPiSupportAgent(options)).rejects.toThrow('no text response');
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });
  it('blocks a supposedly verified reply when no business read succeeded', async () => {
    mocked.reviewDecision.claimMode = 'verified';
    await expect(runPiSupportAgent(options)).rejects.toThrow('verified reply has no reviewed business evidence');
  });
  it.each([['policy-body', true], ['unrelated-id', false]] as const)('checks the claim evidence ID %s before delivery', async (id, valid) => {
    mocked.initial = async () => {
      await update('plan', [check('policy', 'dify-docs')]);
      await read('policy-body', 'dify-docs', 'official_docs_read');
      await update('review', [{ id: 'policy', status: 'verified', callIds: ['policy-body'], explanation: 'Read the applicable policy.' }]);
    };
    mocked.reviewDecision.claimMode = 'verified';
    mocked.reviewDecision.claimEvidence = [{ claim: 'Current policy', observationIds: [id] }];
    const run = runPiSupportAgent(options);
    if (valid) {
      const result = await run;
      expect(result.internalNote).toContain('Current policy [policy-body]');
      expect(result.customerReply).not.toContain('policy-body');
    } else {
      await expect(run).rejects.toThrow('matching evidence IDs');
    }
  });
  it('asks once to correct claim evidence the run did not review, then delivers the corrected review', async () => {
    mocked.initial = async () => {
      await update('plan', [check('policy', 'dify-docs')]);
      await read('policy-body', 'dify-docs', 'official_docs_read');
      await update('review', [{ id: 'policy', status: 'verified', callIds: ['policy-body'], explanation: 'Read the applicable policy.' }]);
    };
    const verified = { ...mocked.reviewDecision, claimMode: 'verified' };
    mocked.rawReviewText = `=== INTERNAL NOTE ===\n${JSON.stringify({ ...verified,
      claimEvidence: [{ claim: 'Current policy', observationIds: ['policy-body', 'unrelated-id'] }] })}\nReviewed.\n` +
      '=== OPERATOR ANSWER ===\n结论：已核对。\n=== CUSTOMER REPLY ===\nHello, here is what we verified.';
    mocked.reviewDecision = { ...verified, claimEvidence: [{ claim: 'Current policy', observationIds: ['policy-body'] }] };
    const result = await runPiSupportAgent(options);
    expect(mocked.prompts.at(-1)).toContain('Output check before delivery');
    expect(mocked.prompts.at(-1)).toContain('not reviewed evidence in this run: unrelated-id.');
    expect(result.internalNote).toContain('Current policy [policy-body]');
  });
  it('blocks a review that still asks for already supplied details', async () => {
    mocked.reviewDecision.requestsOnlyMissingDetails = false;
    await expect(runPiSupportAgent(options)).rejects.toThrow('reply quality review did not pass');
  });
  it('accepts a fresh reviewed answer after SDK history compaction', async () => {
    mocked.review = async () => { mocked.messages = [{ role: 'user', content: 'Compacted history and the current review instruction' }]; };
    expect((await runPiSupportAgent(options)).customerReply).toBe('Hello, here is what we verified.');
  });
  it('blocks a truncated review and never sends its partial text', async () => {
    mocked.reviewStopReason = 'length';
    await expect(runPiSupportAgent(options)).rejects.toThrow('no text response');
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });
  it('preserves all reviewed text blocks in the final answer', async () => {
    mocked.splitReviewText = true;
    expect((await runPiSupportAgent(options)).customerReply).toContain('Additional reviewed next step.');
  });
  it('surfaces a model turn timeout during the first prompt as ModelTurnTimeout', async () => {
    vi.useFakeTimers();
    try {
      mocked.initial = () => new Promise<void>(resolve => {
        // The SDK settles the pending prompt when the session aborts.
        mocked.abort.mockImplementationOnce(resolve);
        mocked.subscriber?.({ type: 'turn_start' });
      });
      const run = runPiSupportAgent(options);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocked.prompts).toHaveLength(1);
      expect(mocked.abort).not.toHaveBeenCalled();

      vi.advanceTimersByTime(60_001);
      expect(mocked.abort).toHaveBeenCalledOnce();
      await expect(run).rejects.toBeInstanceOf(ModelTurnTimeout);
      await expect(run).rejects.not.toHaveProperty('name', 'AbortError');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not deliver the first draft when the review is cancelled', async () => {
    const controller = new AbortController();
    mocked.review = async () => { controller.abort(); };
    await expect(runPiSupportAgent({ ...options, abortSignal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });
  it('blocks delivery and keeps a failed trace when the native file hook cannot build a Responses request', async () => {
    const fileData = 'data:application/pdf;base64,JVBERi0xLjQ=';
    mocked.initial = async () => {
      mocked.results.set('receipt', { content: [{ type: 'text', text: 'Receipt downloaded' }],
        modelFiles: [{ type: 'input_file', filename: 'receipt.pdf', file_data: fileData }] });
      await read('receipt', 'zendesk', 'download_attachment');
      try { mocked.fileHook?.({ payload: { messages: [] } }); } catch { /* SDK reports extension errors and continues. */ }
    };
    let captured: AgentTracePayload | undefined;
    await expect(runPiSupportAgent({ ...options, onTrace: trace => { captured = trace; } })).rejects.toThrow('Native attachment transport failed');
    expect(captured?.finalReply).toBe('');
    expect(captured?.toolCalls).toHaveLength(1);
    expect(JSON.stringify(captured)).not.toContain(fileData);
    expect(mocked.dispose).toHaveBeenCalledOnce();
    // Final cleanup releases the run's binary sidecar even after an extension failure.
    expect(mocked.fileHook?.({ payload: { input: [] } })).toEqual({ input: [] });
  });

  it('emits a partial trace with tool calls and metadata before disposing when aborted mid-run', async () => {
    const controller = new AbortController();
    let disposedAtTraceTime: boolean | undefined;
    const captured: AgentTracePayload[] = [];
    mocked.initial = async () => {
      mocked.subscriber?.({ type: 'turn_start' });
      const assistantMessage = {
        role: 'assistant',
        model: 'test-model',
        stopReason: 'toolUse',
        usage: { input: 120, output: 45 },
        content: [
          { type: 'thinking', thinking: 'Checking account policy first.' },
          { type: 'toolCall', id: 'policy-read', name: 'execute_action', arguments: { connectionName: 'default', actionId: 'feishu.get_document_content', input: {} } },
        ],
      };
      mocked.messages.push(assistantMessage);
      await read('policy-read', 'feishu', 'get_document_content');
      mocked.messages.push({ role: 'toolResult', toolCallId: 'policy-read', content: [{ type: 'text', text: '{"ok":true,"data":{"content":"Current dated policy body."}}' }] });
      mocked.subscriber?.({ type: 'turn_end', message: assistantMessage });
    };
    mocked.recovery = async () => {
      controller.abort();
    };
    await expect(runPiSupportAgent({
      ...options,
      requesterEmail: 'customer@example.test',
      abortSignal: controller.signal,
      onTrace: trace => {
        disposedAtTraceTime = mocked.dispose.mock.calls.length > 0;
        captured.push(trace);
      },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(captured).toHaveLength(1);
    expect(disposedAtTraceTime).toBe(false);
    expect(mocked.dispose).toHaveBeenCalledOnce();
    expect(captured[0]).toMatchObject({
      ticketId: 3726,
      requesterEmail: 'customer@example.test',
      customerMessage: options.customerMessage,
      model: 'test-model',
      finalReply: '',
      thinking: ['Checking account policy first.'],
      tokens: { input: 120, output: 45 },
    });
    expect(captured[0].rounds).toHaveLength(1);
    expect(captured[0].toolCalls).toHaveLength(1);
    expect(captured[0].toolCalls[0]).toMatchObject({
      toolCallId: 'policy-read',
      toolName: 'execute_action',
      arguments: { connectionName: 'default', actionId: 'feishu.get_document_content', input: {} },
      status: 'succeeded',
    });
    expect(captured[0].steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'thinking', thinking: 'Checking account policy first.' }),
      expect.objectContaining({ type: 'tool_call', toolCallId: 'policy-read', status: 'succeeded' }),
    ]));
  });

  it('emits partial trace once on mid-run error and preserves the original error even if onTrace throws', async () => {
    const captured: AgentTracePayload[] = [];
    mocked.initial = async () => {
      await read('doc-read', 'feishu', 'get_document_content');
    };
    mocked.recovery = async () => {
      throw new Error('upstream provider 503');
    };
    await expect(runPiSupportAgent({
      ...options,
      requesterEmail: 'customer@example.test',
      onTrace: trace => {
        captured.push(trace);
        throw new Error('trace sink crashed');
      },
    })).rejects.toThrow('upstream provider 503');

    expect(captured).toHaveLength(1);
    expect(captured[0].toolCalls).toHaveLength(1);
    expect(captured[0].toolCalls[0]).toMatchObject({ toolCallId: 'doc-read', status: 'succeeded' });
    expect(mocked.dispose).toHaveBeenCalledOnce();
  });

  it('does not save an empty checkpoint on turn_end and ignores empty restored checkpoints', async () => {
    const checkpoints: any[] = [];
    mocked.initialText = '=== INTERNAL NOTE ===\nCONVERSATION_ONLY\n=== CUSTOMER REPLY ===\nHow can we help?';
    mocked.reviewText = '=== INTERNAL NOTE ===\nOnly contact details supplied.\n=== CUSTOMER REPLY ===\nWhat would you like help with?';
    mocked.reviewDecision.claimMode = 'conversation';
    mocked.initial = async () => {
      mocked.subscriber?.({ type: 'turn_start' });
      mocked.subscriber?.({ type: 'turn_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: mocked.initialText }] } });
    };
    await runPiSupportAgent({
      ...options,
      publicReplyAllowed: true,
      customerMessage: 'Name: Alex\nEmail: alex@example.test',
      onCheckpoint: digest => { checkpoints.push(digest); },
    });
    expect(checkpoints).toEqual([]);

    // Non-empty investigation turns still emit checkpoints.
    mocked.prompts = [];
    mocked.messages = [];
    mocked.initialText = undefined;
    mocked.reviewText = undefined;
    mocked.reviewDecision.claimMode = 'qualified';
    mocked.initial = async () => {
      mocked.subscriber?.({ type: 'turn_start' });
      await update('plan', [check('policy', 'feishu')]);
      mocked.subscriber?.({ type: 'turn_end', message: { role: 'assistant', stopReason: 'toolUse', content: [] } });
    };
    await runPiSupportAgent({
      ...options,
      publicReplyAllowed: true,
      onCheckpoint: digest => { checkpoints.push(digest); },
    });
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].checks).toHaveLength(1);

    // An empty restored checkpoint does not block the greeting shortcut.
    mocked.prompts = [];
    const greeting = await runPiSupportAgent({
      ...options,
      publicReplyAllowed: true,
      customerMessage: 'Hello!',
      restoredInvestigation: { version: 1, capturedAt: '2026-12-02T00:00:00.000Z', messages: ['messaging:1'], checks: [], observations: [] },
    });
    expect(greeting.customerReply).toContain('Hello');
    expect(mocked.prompts).toEqual([]);
  });
});
