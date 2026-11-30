import { describe, expect, it } from 'vitest';
import { InvestigationTracker } from './investigation.js';
import {
  buildInvestigationDigest, conversationKeyFacts, evidenceExcerpt, keyFactSentences, minimize, parseInvestigationDigest,
  renderCompactionSummary, renderRestoredInvestigation,
} from './investigation-digest.js';

function trackerWithEvidence() {
  const tracker = new InvestigationTracker();
  tracker.update([
    { id: 'policy', question: 'What does the plan include?', source: 'dify-docs', kind: 'document', status: 'pending' },
    { id: 'usage', question: 'Current credit usage?', source: 'dify-db', kind: 'record', status: 'pending' },
  ]);
  tracker.observe({ toolCallId: 'doc-1', toolName: 'execute_action', arguments: { connectionName: 'dify-docs', actionId: 'custom_mcp.call_tool', input: { toolName: 'read_page', arguments: { id: 'plans' } } },
    result: { content: [{ type: 'text', text: JSON.stringify({ content: 'Professional includes 5000 credits.' }) }] } });
  tracker.observe({ toolCallId: 'db-1', toolName: 'execute_action', arguments: { connectionName: 'dify-db', actionId: 'custom_mcp.call_tool', input: { toolName: 'query', arguments: { sql: 'select 1' } } },
    result: { content: [{ type: 'text', text: JSON.stringify({ rows: [{ used: 4100 }] }) }] } });
  tracker.update([
    { id: 'policy', status: 'verified', callIds: ['doc-1'], explanation: 'Current plan page.' },
    { id: 'usage', status: 'verified', callIds: ['db-1'], explanation: 'Workspace used 4100 credits.' },
  ]);
  return tracker;
}

describe('investigation digest', () => {
  it('stores bounded evidence without binary payloads, credentials or thinking', () => {
    const excerpt = evidenceExcerpt({ details: { content: [
      { type: 'text', text: `result token="sk-live-123" Authorization: Bearer abc.def ${'A'.repeat(500)}` },
      { type: 'image', data: 'iVBORw0KGgo' }, { type: 'thinking', thinking: 'private reasoning' },
    ] } })!;
    expect(excerpt).not.toContain('sk-live-123');
    expect(excerpt).not.toContain('abc.def');
    expect(excerpt).toContain('[binary omitted]');
    expect(excerpt).not.toContain('private reasoning');
    expect(excerpt).not.toContain('iVBORw0KGgo');
    expect(minimize('see data:image/png;base64,AAAA')).toBe('see [binary omitted]');
    expect(evidenceExcerpt({ rows: [{ password: 'hunter2', used: 1 }] })).not.toContain('hunter2');
  });

  it('keeps OpenConnector evidence in restored and compacted prompts while filtering private fields', () => {
    const fact = 'Professional includes 5000 credits.';
    const payload = { ok: true, data: {
      content: fact,
      rows: [{ used: 4100, apiKey: 'private-key' }],
      attachments: [{ type: 'image', data: 'aW1n' }, { resource: { blob: 'Ymlu' } }],
      thinking: 'private reasoning',
    } };
    const block = { type: 'text', text: JSON.stringify(payload) };
    const results = [payload, { details: { content: [block, { type: 'text', text: 'End of result.' }] } }, { structuredContent: payload }];
    for (const result of results) {
      const excerpt = evidenceExcerpt(result)!;
      expect(excerpt).toContain(fact);
      expect(excerpt).toContain('4100');
      expect(excerpt).not.toMatch(/private-key|private reasoning|aW1n|Ymlu/);
      const digest = buildInvestigationDigest(trackerWithEvidence(), new Map([['doc-1', excerpt]]));
      expect(renderRestoredInvestigation(digest, true)).toContain(fact);
      expect(renderCompactionSummary({ ...digest, customerInputs: [], attachments: [], phases: new Map(), gaps: [] })).toContain(fact);
    }
  });

  it('round-trips through the strict reader and stays within its byte budget', () => {
    const tracker = trackerWithEvidence();
    const excerpts = new Map(Array.from({ length: 40 }, (_, i) => [`x-${i}`, 'y'.repeat(1_500)] as const));
    for (let i = 0; i < 40; i++) {
      tracker.observe({ toolCallId: `x-${i}`, toolName: 'execute_action', arguments: { actionId: 'dify.read', input: { i } }, result: { content: [{ type: 'text', text: 'z' }] } });
    }
    excerpts.set('doc-1', 'Professional includes 5000 credits.');
    const digest = buildInvestigationDigest(tracker, excerpts, ['messaging:a']);
    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThanOrEqual(48_000);
    expect(digest.observations.find(value => value.id === 'doc-1')?.excerpt).toBe('Professional includes 5000 credits.');
    expect(parseInvestigationDigest(JSON.parse(JSON.stringify(digest)))).toEqual(digest);
    expect(parseInvestigationDigest({ version: 2 })).toBeNull();
    expect(parseInvestigationDigest({ ...digest, checks: [{ id: 'x', kind: 'evil' }] })?.checks).toEqual([]);
  });

  it('resumes the same plan with records reset to pending, and carries only reviewed documents to new messages', () => {
    const digest = buildInvestigationDigest(trackerWithEvidence(), new Map());
    const resumed = new InvestigationTracker();
    resumed.restore(digest, { samePlan: true });
    expect(resumed.snapshot().map(check => [check.id, check.phase])).toEqual([['policy', 'verified'], ['usage', 'not_queried']]);
    expect([...resumed.reviewedEvidenceIds()]).toEqual(['doc-1']);
    expect(resumed.gaps().join('\n')).toContain('usage');

    resumed.update([{ id: 'usage', status: 'verified', callIds: ['db-1'], explanation: 'Old usage row.' }]);
    expect(resumed.reviewedEvidenceIds().has('db-1')).toBe(false);

    const successor = new InvestigationTracker();
    successor.restore(digest, { samePlan: false });
    expect(successor.snapshot().map(check => check.id)).toEqual(['policy']);
    expect([...successor.reviewedEvidenceIds()]).toEqual(['doc-1']);
    expect(renderRestoredInvestigation(digest, false)).toContain('leads, not evidence');
  });

  it('keeps verbatim corrections, error codes, attachments, sources and gaps in the compaction summary', () => {
    const tracker = trackerWithEvidence();
    const snapshot = tracker.snapshot();
    const context = '[Key facts from earlier public messages not shown in full (verbatim excerpts, oldest first):]\n' +
      '- Customer [2026-11-01T00:09:00Z]: Correction: only PDF uploads fail. The exact error code is PDF_RENDER_428.\n[End of key facts]\n\n' +
      'Customer [2026-11-01T00:11:00Z]:\nI already retried with a freshly exported PDF.';
    const summary = renderCompactionSummary({
      customerInputs: [{ label: 'Customer message (start of run)', text: 'Same error again today.' },
        { label: 'Customer update [t2]', text: 'Correction: it is workspace ws-2, not ws-1.' }],
      conversationContext: context,
      attachments: [{ name: 'error.png', contentType: 'image/png', url: 'https://example.zendesk.com/error.png' }],
      checks: tracker.exportState().checks, phases: new Map(snapshot.map(check => [check.id, check.phase])),
      observations: buildInvestigationDigest(tracker, new Map([['doc-1', 'Professional includes 5000 credits.']])).observations,
      gaps: ['refund (billing, record): not_queried.'],
    });
    expect(summary).toContain('"""Correction: it is workspace ws-2, not ws-1."""');
    expect(summary).toContain('Customer [2026-11-01T00:09:00Z]: Correction: only PDF uploads fail.');
    expect(summary).toContain('Customer [2026-11-01T00:11:00Z]: I already retried with a freshly exported PDF.');
    expect(summary).toContain('PDF_RENDER_428');
    expect(summary).toContain('error.png (image/png)');
    expect(summary).toContain('policy [dify-docs, document] verified');
    expect(summary).toContain('Professional includes 5000 credits.');
    expect(summary).toContain('refund (billing, record): not_queried.');
  });

  it('honors the byte limit when large multilingual checks alone exceed it', () => {
    const tracker = new InvestigationTracker();
    tracker.update(Array.from({ length: 12 }, (_, index) => ({ id: 'q-' + index, question: '问'.repeat(500),
      explanation: '答'.repeat(1500), source: 'docs', kind: 'document' as const, status: 'pending' as const })));
    const digest = buildInvestigationDigest(tracker, new Map(), Array.from({ length: 100 }, (_, i) => '测'.repeat(251) + i));
    expect(Buffer.byteLength(JSON.stringify(digest))).toBeLessThanOrEqual(48_000);
    expect(digest.checks.length).toBeGreaterThan(0);
    expect(parseInvestigationDigest(digest)).toEqual(digest);
  });

  it('extracts key sentences in several languages', () => {
    expect(keyFactSentences('Hello there. 其实是 PDF 上传失败。我已经重试过了。')).toEqual(['其实是 PDF 上传失败。', '我已经重试过了。']);
    expect(conversationKeyFacts('Customer [t1]:\nThe error is HTTP 502 now.\n\nSupport [t2]:\nThe error is known.'))
      .toEqual(['Customer [t1]: The error is HTTP 502 now.']);
  });
});
