# Questions, Evidence, and Completion

Use `investigation_check` to keep important unanswered questions visible throughout the run. This is a local planning tool; it does not send anything or modify a ticket. The source map in the main Skill remains a navigation aid, not a demand to query every provider.

## Plan with the first independent reads

Plan only checks that can change the answer, alongside the first independent reads. For education credit entitlement, verify the applicable current Cloud policy and workspace records. For a general product question one official page can suffice. For a known defect check engineering records and the customer path before claiming recovery.

```json
{"checks":[
  {"id":"policy","question":"What credit terms apply to education workspaces?","source":"dify-docs","kind":"document","status":"pending"},
  {"id":"account","question":"Which workspace matches this customer, and is it on the education promotion?","source":"dify-db","kind":"record","status":"pending"},
  {"id":"refresh","question":"What do its credit grants, usage, and monthly reload records show?","source":"dify-db","kind":"record","status":"pending"}
]}
```

`source` is the Custom MCP connection name (e.g. `dify-docs`), the native provider for a default connection (`linear`, `notion`), or `provider/connectionName` such as `feishu/dify`. `kind` is `record`, `document` or `discussion`. Use a body read for document and discussion claims. IDs are short stable labels.

## Execute and review

Business tool responses include `observationId`, `source`, `action`, and the real data. Inspect the data, then upsert the same check with those IDs:

```json
{"checks":[{"id":"account","status":"verified","callIds":["<actual observationId from a record read>"],"explanation":"The matching workspace has an active education promotion through the recorded end date."}]}
```

Omitted checks remain in the plan. Reuse existing IDs and link results from the same provider and named connection. A verified check records the review of evidence. Explain applicability, limitations and contradictions. Schema metadata alone cannot establish entitlement.

`investigation_check` with `checks: []` shows progress:

- `not_queried`: execute a business read; catalogs do not count.
- `search_empty`: shorten/refine the query or try a relevant search surface/known entry. Repeating the same query is not refinement.
- `candidate_unread`: read the candidate document, issue, or conversation body and required continuation.
- `failed`: diagnose permissions/input/availability or name the exact inaccessible hop.
- `unreviewed`: connect actual results to this question, object, time, and version.
- `verified`: reviewed evidence; qualify inference and contradictions in the answer.
- `unresolved`: attempts completed but the needed fact is unverified. Name the next customer/owner check.
- `not_needed`: an explicit relevance decision, never a substitute for a failed search.

For `unresolved`, link an actual access/availability failure, a body read that does not establish the claim, or at least two distinct inconclusive attempts. Correct an invalid-input/schema error before giving up; one malformed query does not make the source unavailable. Do not fabricate IDs or use a result from another source. After finding unrelated candidates, inspect them and refine the query; do not label a promising unread result unavailable.

## Final output

Finish relevant pending checks within the bounded continuation budget, then answer with what the evidence and documented rules support. The internal note stays in the run trace. An operator mention delivers the operator answer and the English customer draft as an internal Zendesk note. A remaining gap goes in one sentence, only when it changes what the reader should do next. Do not replace a partial investigation with a generic “contact support” message. The Worker controls delivery.
