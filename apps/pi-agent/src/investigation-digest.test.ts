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

  describe('OpenConnector forwarded MCP evidence excerpts', () => {
    const openConnectorMeta = (connectionName: string, inlineBytes = 6192) => ({
      'io.oomol.open-connector/result': { truncated: false, inlineBytes, maxInlineBytes: 65536, storageMode: 'inline' },
      'io.oomol.open-connector/forwarded-mcp-result': true,
      'io.oomol.open-connector/execution': {
        executionId: 'exec-5868-abcdef0123456789',
        connection: { name: connectionName, service: 'custom_mcp', status: 'active' },
      },
      'io.modelcontextprotocol/serverInfo': { name: 'oomol-connect', version: '0.1.0' },
    });

    function forwardedMcpResult(
      connectionName: string,
      innerText: string,
      options: { structuredContent?: Record<string, unknown>; isError?: boolean } = {},
    ) {
      const forwarded = {
        _meta: openConnectorMeta(connectionName),
        content: [{ type: 'text', text: innerText }],
        ...(options.structuredContent !== undefined ? { structuredContent: options.structuredContent } : {}),
        isError: options.isError ?? false,
        resultType: 'complete',
      };
      const outerStructured = { ok: true, data: forwarded };
      const mcpResult = {
        content: [{ type: 'text', text: JSON.stringify(outerStructured) }],
        structuredContent: outerStructured,
        isError: options.isError ?? false,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(mcpResult) }],
        modelFiles: [],
        details: mcpResult,
        isError: options.isError ?? false,
      };
    }

    it('preserves official_docs_search results without _meta boilerplate or duplication', async () => {
      const docsPayload = {
        success: true,
        data: {
          results: [
            { title: 'Billing and Plans', url: 'https://docs.dify.ai/billing/plans', snippet: 'Professional includes 5000 credits.' },
          ],
        },
      };
      const inner = forwardedMcpResult('dify-docs', JSON.stringify(docsPayload), { structuredContent: docsPayload });
      const tracker = new InvestigationTracker();
      const wrappedTool = tracker.wrap({
        name: 'execute_action', label: '', description: '', promptSnippet: '', parameters: {},
        execute: async () => inner,
      });
      const wrapped = await wrappedTool.execute('call-docs-search', {
        actionId: 'custom_mcp.call_tool', connectionName: 'dify-docs',
        input: { toolName: 'official_docs_search', arguments: { query: 'Billing' } },
      });

      for (const sample of [inner, wrapped]) {
        const excerpt = evidenceExcerpt(sample)!;
        expect(excerpt).toContain('Billing and Plans');
        expect(excerpt).toContain('https://docs.dify.ai/billing/plans');
        expect(excerpt).not.toContain('_meta');
        expect(excerpt).not.toContain('io.oomol.open-connector');
        expect(excerpt).not.toContain('oomol-connect');
        expect(excerpt).not.toContain('observationId');
        // structuredContent and content must not be duplicated
        expect(excerpt.match(/Billing and Plans/g)).toHaveLength(1);
      }
    });

    it('preserves zendesk.get_ticket business fields from forwarded MCP payloads', () => {
      const ticketPayload = {
        success: true,
        data: {
          ticket: {
            id: 5868,
            subject: 'Workspace subscription status mismatch',
            status: 'open',
            requester: { id: 42, name: 'Ada', email: 'ada@example.com' },
            custom_fields: [{ id: 1001, value: 'dify-cloud' }],
          },
        },
      };
      const result = forwardedMcpResult('zendesk', JSON.stringify(ticketPayload), { structuredContent: ticketPayload });
      const excerpt = evidenceExcerpt(result)!;
      expect(excerpt).toContain('"id":5868');
      expect(excerpt).toContain('Workspace subscription status mismatch');
      expect(excerpt).toContain('dify-cloud');
      expect(excerpt).not.toContain('_meta');
      expect(excerpt).not.toContain('forwarded-mcp-result');
      expect(excerpt.match(/Workspace subscription status mismatch/g)).toHaveLength(1);
    });

    it('preserves db_gateway_schema columns without hitting the nesting limit', () => {
      const schemaPayload = {
        success: true,
        database: 'billing',
        tables: [
          {
            schema: 'public',
            table: 'tenant_stripe_status',
            columns: [
              { name: 'id', type: 'uuid', nullable: false },
              { name: 'tenant_id', type: 'uuid', nullable: false },
              { name: 'subscription_status', type: 'varchar', nullable: true },
            ],
          },
        ],
      };
      const result = forwardedMcpResult('dify-db', JSON.stringify(schemaPayload));
      const excerpt = evidenceExcerpt(result)!;
      expect(excerpt).toContain('"database":"billing"');
      expect(excerpt).toContain('tenant_stripe_status');
      expect(excerpt).toContain('"name":"subscription_status"');
      expect(excerpt).toContain('"type":"uuid"');
      expect(excerpt).not.toContain('[nested content omitted]');
      expect(excerpt).not.toContain('_meta');
    });

    it('preserves db_gateway_query CSV output and official_docs_read content cleanly', () => {
      const queryPayload = {
        success: true,
        database: 'billing',
        row_count: 2,
        csv: 'tenant_id,plan,status\nt-5868,professional,active\nt-5869,team,canceled',
      };
      const queryExcerpt = evidenceExcerpt(forwardedMcpResult('dify-db', JSON.stringify(queryPayload)))!;
      expect(queryExcerpt).toContain('t-5868,professional,active');
      expect(queryExcerpt).toContain('t-5869,team,canceled');
      expect(queryExcerpt).not.toContain('_meta');

      const docJsonPayload = {
        success: true,
        data: {
          title: 'Workspace Billing',
          url: 'https://docs.dify.ai/billing',
          content: '# Workspace Billing\nCredits reset on the first day of each billing cycle.',
        },
      };
      const docJsonExcerpt = evidenceExcerpt(forwardedMcpResult('dify-docs', JSON.stringify(docJsonPayload), { structuredContent: docJsonPayload }))!;
      expect(docJsonExcerpt).toContain('Credits reset on the first day of each billing cycle.');
      expect(docJsonExcerpt).not.toContain('_meta');

      const docMarkdownExcerpt = evidenceExcerpt(forwardedMcpResult('dify-docs', '# Billing Guide\nInvoices are issued monthly.'))!;
      expect(docMarkdownExcerpt).toBe('# Billing Guide\nInvoices are issued monthly.');
    });

    it('preserves multi-block text, strips trailing observation metadata, and keeps business details fields', () => {
      const multiBlock = evidenceExcerpt({
        details: {
          content: [
            { type: 'text', text: JSON.stringify({ success: true, data: { note: 'Primary finding' } }) },
            { type: 'text', text: 'End of result.' },
          ],
        },
      })!;
      expect(multiBlock).toContain('Primary finding');
      expect(multiBlock).toContain('End of result.');

      const withoutDetails = evidenceExcerpt({
        content: [
          { type: 'text', text: JSON.stringify({ results: [{ title: 'Doc A' }] }) },
          { type: 'text', text: JSON.stringify({ observationId: 'c1', source: 'dify-docs', action: 'official_docs_search', status: 'succeeded', empty: false }) },
        ],
      })!;
      expect(withoutDetails).toBe('{"results":[{"title":"Doc A"}]}');

      const paginationSidecar = evidenceExcerpt({
        structuredContent: { 'io.oomol.open-connector/pagination': { nextCursor: 'ocmcp1.next' } },
        content: [{ type: 'resource_link', uri: 'mcp://result/page' }, { type: 'text', text: '{"records":[1,2]}' }],
      })!;
      expect(paginationSidecar).toBe('{"records":[1,2]}');

      const businessDetails = evidenceExcerpt({ id: 5868, status: 'past_due', details: 'card declined' })!;
      expect(businessDetails).toContain('"id":5868');
      expect(businessDetails).toContain('"status":"past_due"');
      expect(businessDetails).toContain('"details":"card declined"');
    });

    it('preserves error responses without stripping error messages', () => {
      expect(evidenceExcerpt({ ok: false, error: { code: 'invalid_input', message: 'bad cursor' } }))
        .toBe('{"ok":false,"error":{"code":"invalid_input","message":"bad cursor"}}');

      const mcpError = forwardedMcpResult('dify-db', JSON.stringify({ success: false, error: 'relation missing does not exist' }), { isError: true });
      const mcpErrorExcerpt = evidenceExcerpt(mcpError)!;
      expect(mcpErrorExcerpt).toContain('relation missing does not exist');
      expect(mcpErrorExcerpt).not.toContain('_meta');

      const plainError = forwardedMcpResult('dify-db', 'Tool error: permission denied for table secrets', { isError: true });
      expect(evidenceExcerpt(plainError)).toBe('Tool error: permission denied for table secrets');

      expect(evidenceExcerpt({ isError: true, details: { error: 'HTTP 503' }, content: [{ type: 'text', text: 'Tool error: HTTP 503' }] }))
        .toBe('{"error":"HTTP 503"}');
    });

    it('still strips attachments, binary fields, thinking and secrets inside forwarded MCP results and bounds cycles', () => {
      const sensitivePayload = {
        success: true,
        data: {
          ticket: {
            id: 5868,
            subject: 'Auth token="sk-live-999" Bearer eyJ.secret.jwt',
            apiKey: 'api-key-secret',
            api_key: 'snake-key-secret',
            password: 'pw-secret',
            session_id: 'sess-secret',
            authorization: 'Basic dXNlcjpwYXNz',
            cookie: 'sid=abc',
            credential: 'cred-secret',
          },
          attachments: [
            { type: 'image', data: 'IMG_BYTES_1' },
            { type: 'file', data: 'FILE_BYTES_1' },
            { type: 'input_file', file_data: 'INPUT_FILE_BYTES_1' },
            { type: 'document', data: 'DOC_BYTES_1' },
            { type: 'thinking', thinking: 'HIDDEN_THOUGHT_1' },
            { filename: 'raw.bin', data: 'NON_ENVELOPE_DATA_1' },
            { resource: { blob: 'BLOB_BYTES_1', base64: 'B64_BYTES_1' } },
            { ok: true, mimeType: 'image/png', data: 'MIME_IMG_BYTES_1' },
            { success: true, contentType: 'application/pdf', data: 'MIME_PDF_BYTES_1' },
          ],
          thinking: 'HIDDEN_THOUGHT_2',
          signature: 'SIG_SECRET_1',
        },
      };
      const result = forwardedMcpResult('zendesk', JSON.stringify(sensitivePayload), { structuredContent: sensitivePayload });
      const excerpt = evidenceExcerpt(result)!;
      expect(excerpt).toContain('"id":5868');
      expect(excerpt).toContain('[redacted]');
      expect(excerpt).not.toMatch(
        /sk-live-999|eyJ\.secret\.jwt|api-key-secret|snake-key-secret|pw-secret|sess-secret|dXNlcjpwYXNz|sid=abc|cred-secret|IMG_BYTES_1|FILE_BYTES_1|INPUT_FILE_BYTES_1|DOC_BYTES_1|HIDDEN_THOUGHT_1|HIDDEN_THOUGHT_2|NON_ENVELOPE_DATA_1|BLOB_BYTES_1|B64_BYTES_1|MIME_IMG_BYTES_1|MIME_PDF_BYTES_1|SIG_SECRET_1|_meta/,
      );

      const cyclicDetails: Record<string, unknown> = {};
      cyclicDetails.details = cyclicDetails;
      expect(evidenceExcerpt(cyclicDetails)).toBe('[nested content omitted]');

      const cyclicData: Record<string, unknown> = { ok: true };
      cyclicData.data = cyclicData;
      expect(evidenceExcerpt(cyclicData)).toBe('[nested content omitted]');

      const deep = { a: { b: { c: { d: { e: { f: { g: { h: 'too deep' } } } } } } } };
      expect(evidenceExcerpt(deep)).toContain('[nested content omitted]');
    });
  });
});
