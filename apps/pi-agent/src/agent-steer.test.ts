import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeModel, FakePiSession } from '../test-support/fake-pi-session.js';

const sdk = vi.hoisted(() => ({ model: undefined as unknown as FakeModel, sessions: [] as FakePiSession[] }));
vi.mock('@earendil-works/pi-coding-agent', async () => (await import('../test-support/fake-pi-session.js')).fakePiSdk(sdk));
vi.mock('./project-skills.js', () => ({
  getProjectSkills: () => [{ name: 'dify-saas-support', filePath: '/tmp/SKILL.md' }],
  inlineSkillBody: () => '# support skill',
  createProjectSkillReadTool: () => ({ name: 'read', label: 'read', description: 'read', promptSnippet: 'read', parameters: {}, execute: async () => ({ content: [] }) }),
}));

import { MAX_UPDATE_REVISIONS, runPiSupportAgent } from './agent.js';
import { ModelTurnWatchdog } from './model-turn-watchdog.js';
import { CustomerUpdateChannel, type CustomerUpdate, type FinalCheckDecision } from './customer-updates.js';
import { finalOutput } from '../test-support/fake-pi-session.js';

const plan = { messages: [], startingSeq: 1n };

const update = (cursor: string, text: string, language?: CustomerUpdate['language']): CustomerUpdate =>
  ({ cursors: [cursor], text, attachments: [], ...(language ? { language } : {}) });

/** A model that answers every customer fact it has actually seen. */
function factModel(hooks: { duringTool?: () => Promise<void>; duringReview?: () => Promise<void>; duringAnswer?: () => Promise<void> } = {}) {
  let toolRuns = 0;
  const seen = { reviews: [] as string[] };
  const model: FakeModel = async ({ lastUser, userTexts }) => {
    if (lastUser.startsWith('Customer Ticket') && toolRuns === 0) {
      toolRuns++;
      return { tool: { name: 'execute_action', args: { actionId: 'dify.read_logs' }, run: async () => {
        await hooks.duringTool?.();
        return { ok: true, data: { logs: 'workflow failed' } };
      } } };
    }
    if (lastUser.startsWith('Final reply quality review')) {
      seen.reviews.push(lastUser);
      await hooks.duringReview?.();
    } else {
      await hooks.duringAnswer?.();
    }
    const facts = [...new Set(userTexts.flatMap(text => text.match(/FACT-[A-Z0-9]+/g) ?? []))];
    const spanish = userTexts.some(text => text.includes('Reply language is now Spanish'));
    return { text: finalOutput(spanish
      ? `Hola, revisamos su caso y lo que nos contó: ${facts.join(', ')}. Gracias por su paciencia.`
      : `We checked your case covering ${facts.join(', ')}.`) };
  };
  return { model, seen, toolRuns: () => toolRuns };
}

const baseOptions = {
  ticketId: 4242, customerMessage: 'My workflow keeps failing. FACT-WORKFLOW', tools: [], apiKey: 'k',
  modelBaseUrl: 'https://model.test/v1', modelName: 'test-model', publicReplyAllowed: true, replyLanguage: 'en' as const,
};

beforeEach(() => {
  sdk.sessions.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

describe('customer updates steered into a live Pi session', () => {
  it('caps a single turn even if the model keeps streaming', () => {
    vi.useFakeTimers();
    try {
      const watchdog = new ModelTurnWatchdog();
      watchdog.start();
      for (let n = 0; n < 5; n++) {
        vi.advanceTimersByTime(30_000);
        watchdog.progress();
      }
      vi.advanceTimersByTime(30_000);
      expect(watchdog.controller.signal.reason.message).toMatch(/total limit after 180000ms/);
    } finally { vi.useRealTimers(); }
  });

  it('aborts an idle model turn and drops queued steers before the SDK can restart it', async () => {
    vi.useFakeTimers();
    try {
      const updates = new CustomerUpdateChannel();
      sdk.model = async ({ signal }) => {
        updates.push([update('messaging:followup', 'Still there?')]);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { text: 'interrupted' };
      };
      const rejected = expect(runPiSupportAgent({ ...baseOptions, customerUpdates: updates })).rejects.toThrow('idle limit');
      await vi.advanceTimersByTimeAsync(60_000);
      await rejected;
      expect(sdk.sessions[0].queuedSteering).toEqual([]);
      expect(sdk.sessions[0].prompts).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('feeds a message that arrives during a tool call into the next model call without restarting the investigation', async () => {
    const channel = new CustomerUpdateChannel();
    const { model, toolRuns } = factModel({ duringTool: async () => {
      channel.push([update('messaging:pdf', 'It only fails when I upload a PDF. FACT-PDF')]);
    } });
    sdk.model = model;
    const checks: string[][] = [];
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel,
      finalCheck: async consumed => { checks.push([...consumed]); return { action: 'deliver', plan }; } });

    const session = sdk.sessions[0];
    expect(sdk.sessions).toHaveLength(1);
    expect(toolRuns()).toBe(1);
    // Steered (not re-prompted) during streaming, then consumed before the draft.
    expect(session.steered).toHaveLength(1);
    expect(session.prompts.filter(prompt => prompt.startsWith('Customer Ticket'))).toHaveLength(1);
    expect(result.customerReply).toContain('FACT-PDF');
    expect(result.customerReply).toContain('FACT-WORKFLOW');
    expect(result.consumedUpdateCursors).toEqual(['messaging:pdf']);
    expect(checks).toEqual([['messaging:pdf']]);
    expect(result.finalCheck).toEqual({ action: 'deliver', plan });
  });

  it('reviews again when an update reaches the model during the review, using the evidence and draft as they are then', async () => {
    const channel = new CustomerUpdateChannel();
    let pushed = false;
    const { model, seen } = factModel({ duringReview: async () => {
      if (pushed) return;
      pushed = true;
      channel.push([update('messaging:correction', 'Sorry, the workspace is ws-2. FACT-WS2')]);
    } });
    sdk.model = model;
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel, finalCheck: async () => ({ action: 'deliver', plan }) });

    expect(seen.reviews).toHaveLength(2);
    // The steered correction was answered after the first review, so the
    // delivered draft is the one produced by the second review.
    const session = sdk.sessions[0];
    const lastReviewIndex = session.messages.map(message => message.role === 'user' && message.content[0].text.startsWith('Final reply quality review')).lastIndexOf(true);
    const correctionIndex = session.messages.findIndex(message => message.role === 'user' && message.content[0].text.includes('FACT-WS2'));
    expect(correctionIndex).toBeLessThan(lastReviewIndex);
    expect(result.customerReply).toContain('FACT-WS2');
    expect(result.consumedUpdateCursors).toEqual(['messaging:correction']);
  });

  it('revises in the same session when the final check finds an unread message, then reviews the revision', async () => {
    const channel = new CustomerUpdateChannel();
    const { model, seen } = factModel();
    sdk.model = model;
    const decisions: FinalCheckDecision[] = [{ action: 'revise' }, { action: 'deliver', plan }];
    const checks: string[][] = [];
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel, finalCheck: async consumed => {
      checks.push([...consumed]);
      if (checks.length === 1) channel.push([update('zendesk:late', 'Also my API key stopped working. FACT-APIKEY')]);
      return decisions.shift()!;
    } });

    const session = sdk.sessions[0];
    expect(sdk.sessions).toHaveLength(1);
    // The session was idle, so the update rode on the revision prompt itself.
    expect(session.steered).toHaveLength(0);
    expect(session.prompts.some(prompt => prompt.startsWith('Customer input update') && prompt.includes('FACT-APIKEY'))).toBe(true);
    expect(seen.reviews).toHaveLength(2);
    expect(checks).toEqual([[], ['zendesk:late']]);
    expect(result.customerReply).toContain('FACT-APIKEY');
    expect(result.finalCheck).toEqual({ action: 'deliver', plan });
  });

  it('consumes a steer queued after the last answer only through another model call', async () => {
    const channel = new CustomerUpdateChannel();
    sdk.model = factModel().model;
    let calls = 0;
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel, finalCheck: async consumed => {
      calls++;
      if (calls === 1) {
        // Simulate the update landing in Pi's queue while the run is idle.
        const session = sdk.sessions[0];
        session.isStreaming = true;
        channel.push([update('messaging:queued', 'One more detail. FACT-QUEUED')]);
        session.isStreaming = false;
        expect(session.queuedSteering).toHaveLength(1);
        return { action: 'revise' };
      }
      expect(consumed).toEqual(['messaging:queued']);
      return { action: 'deliver', plan };
    } });
    expect(result.customerReply).toContain('FACT-QUEUED');
    expect(result.consumedUpdateCursors).toEqual(['messaging:queued']);
  });

  it('switches the reply language to the language of a consumed update', async () => {
    const channel = new CustomerUpdateChannel();
    const { model, seen } = factModel({ duringTool: async () => {
      channel.push([update('messaging:es', 'Hola, solo falla con archivos PDF. ¿Pueden ayudarme? FACT-ES', 'es')]);
    } });
    sdk.model = model;
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel, finalCheck: async () => ({ action: 'deliver', plan }) });
    expect(seen.reviews.at(-1)).toContain('must be written in Spanish');
    expect(result.customerReply).toMatch(/^Hola/);
    expect(result.reply).toContain('Dify AI Agent envió esta respuesta');
  });

  it('keeps the draft but produces no public reply when the final check stops the run', async () => {
    sdk.model = factModel().model;
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: new CustomerUpdateChannel(),
      finalCheck: async () => ({ action: 'stop', reason: 'ticket_assigned_to_human' }) });
    expect(result).toMatchObject({ reply: '', finalCheck: { action: 'stop', reason: 'ticket_assigned_to_human' } });
    expect(result.customerReply).toContain('FACT-WORKFLOW');
  });

  it('gives up after a bounded number of revisions and leaves the input to the durable queue', async () => {
    const channel = new CustomerUpdateChannel();
    sdk.model = factModel().model;
    let n = 0;
    const result = await runPiSupportAgent({ ...baseOptions, customerUpdates: channel, finalCheck: async () => {
      channel.push([update(`messaging:burst-${n++}`, `More FACT-B${n}`)]);
      return { action: 'revise' };
    } });
    expect(result).toMatchObject({ reply: '', finalCheck: { action: 'revise' } });
    expect(n).toBe(MAX_UPDATE_REVISIONS + 1);
  });

  it('checks a greeting shortcut and falls through to the model when more input arrived', async () => {
    const channel = new CustomerUpdateChannel();
    sdk.model = factModel().model;
    const checks: string[][] = [];
    const result = await runPiSupportAgent({ ...baseOptions, customerMessage: 'hello', customerUpdates: channel,
      finalCheck: async consumed => {
        checks.push([...consumed]);
        if (checks.length === 1) {
          channel.push([update('messaging:real-question', 'My billing shows two charges. FACT-BILLING')]);
          return { action: 'revise' };
        }
        return { action: 'deliver', plan };
      } });
    expect(sdk.sessions).toHaveLength(1);
    expect(sdk.sessions[0].prompts[0]).toContain('FACT-BILLING');
    expect(result.customerReply).toContain('FACT-BILLING');
    expect(checks).toEqual([[], ['messaging:real-question']]);
  });

  it('emits full partial trace with tool calls and steps when aborted mid-session', async () => {
    const controller = new AbortController();
    let turn = 0;
    sdk.model = async ({ signal }) => {
      turn++;
      if (turn === 1) {
        return {
          tool: {
            id: 'call-1',
            name: 'execute_action',
            args: { actionId: 'dify.read_logs', input: { workspace: 'ws-5868' } },
            run: async () => ({ ok: true, data: { entries: ['timeout'] } }),
          },
        };
      }
      await new Promise<void>(resolve => {
        if (signal.aborted) { resolve(); return; }
        signal.addEventListener('abort', () => resolve(), { once: true });
        controller.abort();
      });
      return { text: '' };
    };
    const traces: any[] = [];
    const telemetryAfterTrace: any[] = [];
    await expect(runPiSupportAgent({
      ...baseOptions,
      ticketId: 5868,
      requesterEmail: 'user@example.test',
      abortSignal: controller.signal,
      onRoundTelemetry: rounds => {
        if (traces.length > 0) telemetryAfterTrace.push(rounds);
      },
      onTrace: trace => { traces.push(trace); },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(traces).toHaveLength(1);
    expect(telemetryAfterTrace).toEqual([]);
    expect(traces[0]).toMatchObject({
      ticketId: 5868,
      requesterEmail: 'user@example.test',
      customerMessage: baseOptions.customerMessage,
      model: 'test-model',
      finalReply: '',
    });
    expect(traces[0].toolCalls).toHaveLength(1);
    expect(traces[0].toolCalls[0]).toMatchObject({
      toolCallId: 'call-1',
      toolName: 'execute_action',
      arguments: { actionId: 'dify.read_logs', input: { workspace: 'ws-5868' } },
      status: 'succeeded',
    });
    expect(traces[0].steps.some((step: any) => step.type === 'tool_call' && step.toolCallId === 'call-1' && step.result)).toBe(true);
    expect(traces[0].rounds.length).toBeGreaterThanOrEqual(1);
    expect(sdk.sessions[0].disposed).toBe(true);
  });

  it('does not emit empty investigation checkpoints on CONVERSATION_ONLY turns', async () => {
    sdk.model = async ({ lastUser }) => {
      if (lastUser.startsWith('Final reply quality review')) {
        return { text: finalOutput('Hi there, how can we help with your workspace?') };
      }
      return { text: '=== INTERNAL NOTE ===\nCONVERSATION_ONLY\n=== CUSTOMER REPLY ===\nHi there, how can we help?' };
    };
    const checkpoints: unknown[] = [];
    await runPiSupportAgent({
      ...baseOptions,
      customerMessage: 'Name: Alex\nEmail: alex@example.test',
      onCheckpoint: digest => { checkpoints.push(digest); },
    });
    expect(checkpoints).toEqual([]);
  });
});
