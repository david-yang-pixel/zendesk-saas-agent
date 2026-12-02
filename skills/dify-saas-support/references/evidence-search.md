# Knowledge, Documents, and Search Recovery

Adapted from the local dify-support evidence-source and OpenConnector routes. Use these concrete entry points through live read-only discovery; do not assume a saved token or title proves current access or policy freshness.

## Formal Feishu knowledge

On `feishu / dify`, search `SaaS知识库` with `feishu.search_documents`. Select the exact-title `FOLDER`, follow the relevant category folders with `feishu.list_drive_files`, then read the document body with `feishu.fetch_document`. Choose the applicable dated section. For a Wiki result resolve the node first. A zero-result folder-token search can miss existing documents.

Discover capabilities with scoped `list_read_tools` and queries such as `wiki`, `document`, or `message`. The directory is alphabetically paginated: the first 50 entries are not the complete Feishu capability list. `query` filters all permitted entries before pagination. Use live `get_action_guide` for exact parameters. `feishu.search_documents` searches documents and Wiki resources; it does not search chats. Use `get_document_content`/`fetch_document` or other discovered read tools to open relevant bodies.

Search short distinctive terms such as `教育优惠` or the relevant feature, error or issue ID. Avoid overly generic single-word internal queries like `发票` or `报销` on `feishu / dify`—they match unrelated company-wide HR/finance reimbursement templates instead of customer support docs. Prefer navigating `SaaS知识库` or pairing the topic with SaaS/Dify Cloud terms (for example `SaaS 发票`, `Dify Cloud billing`, or `Stripe invoice`). Read the current education terms on the official Cloud page. Use formal Feishu knowledge when public terms leave a material policy gap.

A zero result for `教育版 积分 刷新` proves only that this query returned no match. Shorten or change the term, check the canonical knowledge-base entry, and use a relevant alternative search surface before declaring a gap. Do not scan every document or every page of a broad query; refine around the ticket's actual question.

## Discussions and secondary sources

When formal documents are missing, ambiguous, old, or contradicted, discover Feishu message/chat/thread search capabilities. Search by topic, exact error/issue, or a useful date range; read the matched original message and follow-up thread, including links to policy or engineering records. A chat statement is dated supporting evidence; verify author/context and any subsequent correction before treating it as policy.

Record `unresolved` when visible material still cannot establish the current policy. Do not claim the knowledge base is empty, or blame permissions, merely because a query returned no hits. Distinguish “no match for these terms,” “candidate not yet read,” “read but inapplicable,” and an actual tool/permission failure.

## Official documents and website

Use `custom_mcp / dify-docs`. Call `official_docs_search` with `source=official_docs_community` and `edition=cloud`, then use `official_docs_read` for the matching page. For website material use `official_site_list`, `official_site_search` and `official_site_read`. Follow `next_offset` to the applicable passage.

Keep internal policy and public promises as separate planned checks. A successful DB query cannot satisfy either check; a document search title/snippet cannot satisfy a body read. Verify URL, SaaS versus Enterprise, language, update/effective date, and applicability. Cite the original `docs.dify.ai` or `dify.ai` URL in the customer draft when useful. Do not replace this route with Zendesk Help Center or third-party copies.

## Conflicts and stopping

Compare source authority, effective date, cohort/plan, version, and the customer's event time. When a current official page answers the question, state it plainly; a documented rule does not need account data to be true. Describe a real contradiction between sources instead of choosing the easiest result. Stop when the relevant statement is supported or when bounded focused attempts establish an explicit gap; do not consume the budget cataloging unrelated tools.
