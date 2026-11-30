import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFauxCore, fauxAssistantMessage, type Context } from '@earendil-works/pi-ai';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createCompactionExtension, type CompactionRecord } from './context-compaction.js';
import type { CompactionSource } from './investigation-digest.js';

// Exercises the real Pi 0.84.4 session, compaction trigger and extension
// boundary. Only the model transport is Pi's own faux provider.
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

const textOf = (message: any) => typeof message.content === 'string' ? message.content
  : (message.content ?? []).filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n');

async function realSession(source: () => CompactionSource, compaction: { reserveTokens: number; keepRecentTokens: number }) {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-compaction-'));
  dirs.push(dir);
  const contexts: Context[] = [];
  const core = createFauxCore({ provider: 'faux-test', models: [{ id: 'faux-model', contextWindow: 8_000, maxTokens: 400 }] });
  const reply = (context: Context) => {
    contexts.push(structuredClone(context));
    return fauxAssistantMessage(`Noted turn ${contexts.length}.`);
  };
  core.setResponses(Array.from({ length: 40 }, () => reply));
  const runtime = await ModelRuntime.create({ agentDir: dir } as any);
  runtime.registerProvider('faux-test', {
    api: core.api as any, baseUrl: 'http://faux.invalid', apiKey: 'test', streamSimple: core.streamSimple as any,
    models: [{ id: 'faux-model', name: 'faux-model', api: core.api as any, reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8_000, maxTokens: 400 }],
  });
  const records: CompactionRecord[] = [];
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, noContextFiles: true,
    extensionFactories: [createCompactionExtension(source, record => records.push(record))],
    skillsOverride: current => ({ skills: [], diagnostics: current.diagnostics }),
    systemPromptOverride: () => 'You are a test assistant.', appendSystemPromptOverride: () => [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, ...compaction } }),
    modelRuntime: runtime, model: runtime.getModel('faux-test', 'faux-model')!, tools: [],
  });
  return { session, core, contexts, records };
}

const source = (inputs: CompactionSource['customerInputs']): CompactionSource => ({
  customerInputs: inputs,
  conversationContext: '[Key facts from earlier public messages not shown in full (verbatim excerpts, oldest first):]\n' +
    '- Customer [2026-11-01T00:09:00Z]: Correction: only PDF uploads fail. The exact error code is PDF_RENDER_428.\n' +
    '- Customer [2026-11-01T00:11:00Z]: I already retried with a freshly exported PDF.\n[End of key facts]',
  attachments: [{ name: 'error.png', contentType: 'image/png', url: 'https://example.zendesk.com/error.png' }],
  checks: [{ id: 'policy', question: 'Which file types are supported?', source: 'dify-docs', kind: 'document', status: 'verified', callIds: ['doc-1'], explanation: 'Upload limits page.' }],
  phases: new Map([['policy', 'verified']]),
  observations: [{ id: 'doc-1', source: 'dify-docs', action: 'read_page', status: 'succeeded', empty: false, locator: false, content: true,
    unavailable: false, fingerprint: 'read_page:{}', excerpt: 'PDF files up to 15 MB are supported.' }],
  gaps: ['render (dify-logs, record): not_queried.'],
});

describe('deterministic compaction through the Pi SDK hook', () => {
  it('compacts a long conversation near the budget without a summary model call and keeps facts and recent turns', async () => {
    const inputs = [{ label: 'Customer message (start of run)', text: 'Same error again today.' }];
    const { session, core, contexts, records } = await realSession(() => source(inputs), { reserveTokens: 2_000, keepRecentTokens: 1_500 });
    const filler = (n: number) => `Turn ${n} tool output: ${'log line with request metadata; '.repeat(90)}`;
    for (let n = 1; n <= 8; n++) await session.prompt(filler(n));
    await session.prompt('LATEST-TURN: the customer now says it fails on every PDF.');

    expect(records.length).toBeGreaterThan(0);
    expect(records.every(record => record.summaryModelCalls === 0)).toBe(true);
    // Every model request was a real turn: compaction added none.
    expect(core.state.callCount).toBe(9);
    const last = contexts.at(-1)!;
    const lastText = last.messages.map(textOf).join('\n');
    expect(lastText).toContain('generated by the Worker from run state');
    expect(lastText).toContain('Correction: only PDF uploads fail. The exact error code is PDF_RENDER_428.');
    expect(lastText).toContain('I already retried with a freshly exported PDF.');
    expect(lastText).toContain('error.png (image/png)');
    expect(lastText).toContain('policy [dify-docs, document] verified');
    expect(lastText).toContain('PDF files up to 15 MB are supported.');
    expect(lastText).toContain('render (dify-logs, record): not_queried.');
    // The newest turns stay verbatim; the oldest are summarized away.
    expect(lastText).toContain('LATEST-TURN: the customer now says it fails on every PDF.');
    expect(lastText).toContain(filler(8));
    expect(lastText).not.toContain(filler(1));
    expect(last.messages.length).toBeLessThan(contexts[7].messages.length);
  }, 30_000);

  it('does not compact a short conversation', async () => {
    const { session, core, records } = await realSession(() => source([]), { reserveTokens: 2_000, keepRecentTokens: 1_500 });
    await session.prompt('Hello, my PDF upload fails.');
    await session.prompt('Here is the error code PDF_RENDER_428.');
    expect(records).toEqual([]);
    expect(core.state.callCount).toBe(2);
  }, 30_000);

  it('keeps the uncompacted context working when the summary cannot be built', async () => {
    const { session, contexts, records } = await realSession(() => { throw new Error('state unavailable'); },
      { reserveTokens: 2_000, keepRecentTokens: 1_500 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const filler = (n: number) => `Turn ${n}: ${'x '.repeat(1_000)}`;
    // Pi's own compaction is the fallback; with the faux model it produces a
    // summary turn, and the session continues either way.
    for (let n = 1; n <= 6; n++) await session.prompt(filler(n));
    expect(records).toEqual([]);
    expect(contexts.length).toBeGreaterThanOrEqual(6);
    expect(contexts.at(-1)!.messages.map(textOf).join('\n')).toContain(filler(6));
  }, 30_000);
});
