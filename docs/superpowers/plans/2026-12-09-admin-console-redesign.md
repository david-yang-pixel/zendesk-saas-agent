# Admin Console Redesign (v3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the admin console UI with the approved C1 four-column design and fix the backend, runtime and deploy defects that make parts of the current console lie or not take effect.

**Architecture:** `apps/admin-web` is rewritten in place (Vue 3 + TS + Vite + hand-written CSS). It keeps `api/client.ts`, `useI18n`, `useTheme`, `base-path.ts` and the `?preview` fake API. Two foundation tasks fix the API contracts, routes and UI kit. After that, every page is its own task. The trace endpoints in `apps/admin-api/.../api_v2.py` start returning per-round steps and stop inventing content. Skip and escalate become correct ORM transactions. Skill edits go into a shared Docker volume that the agent overlays on the skills baked into its image. The deploy script stops resetting the rules.

**Tech Stack:** Vue 3.5, vue-router 4, Vitest 2 + @vue/test-utils + jsdom (admin-web); Python 3.12, FastAPI, SQLAlchemy 2, pytest (admin-api, deploy); TypeScript + Vitest 3 (pi-agent); Docker Compose (deploy files only, never started here).

**Spec:** `docs/superpowers/specs/2026-12-09-admin-console-redesign-design.md`. Read it before starting any task. All UI copy, colours, status names and behaviour rules live in the spec. This plan names the spec section rather than repeating it. Mockups: `docs/design/console-v3/` (open the HTML files in a browser; screenshots in `shots/`).

## Global Constraints

- No new runtime dependencies in any package, and no UI component library or CSS framework.
- No database migrations.
- Start no Docker container or Compose service. Verification uses unit tests only (the user's CLAUDE.md rule). If a test seems to need a real database, stop and report.
- Every visible string goes through `t(key)`, in both `zh-CN` and `en-US`. Write keys only in your own task's `src/i18n/<area>.ts` file.
- Colours come only from the CSS tokens in `src/styles/tokens.css`. Green, amber, red and blue mean status only (spec §3 "要避免").
- Where an API field is missing, show `—` or show nothing. Never invent text, numbers or IDs, in the UI or in the API.
- One primary (black) button per page at most.
- Monospace font is only for code, tool names, IDs and logs.
- Keep `localStorage` keys as spec'd: `zd_admin_lang`, `zd_admin_theme`, `zd_sidebar_width`, `zd_tickets_status`, `zd_tickets_days`. Wrap every storage access in try/catch.
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Commands:
  - Frontend: `pnpm --filter @casework/admin-web test` and `pnpm --filter @casework/admin-web build`.
  - pi-agent: `pnpm --dir apps/pi-agent test` and `pnpm --dir apps/pi-agent build`.
  - Python: `uv run pytest <path> -q` and `uv run ruff check apps/admin-api deploy tests`.

## Review Focus

1. **Fast ticket switching.** A user clicking tickets quickly, or typing in search, must always end up seeing the last ticket or query, never a late response for an earlier one. Tests for this belong to Task 11.
2. **Legacy or malformed run data.** Cases include `rounds` = null, a string, or entries without `round`; tool steps without `call_id`; string, number or image results; and a 5,000-row result array. Each must render without throwing, and must neither drop steps nor invent them. Tests belong to Task 3 (API) and Task 10 (tree/detail).
3. **Run/pause while the Rules page has an unsaved draft.** Toggling must not submit the draft, must not wipe it, and must not leave the Rules page holding a stale revision (its next save should not 409). Tests belong to Task 2 (store) and Task 14.
4. **Skill content saved without its front matter, or with `name:` changed.** The API must reject it, and the agent must ignore such an override instead of dropping the skill. Tests belong to Task 6 and Task 7.
5. **Search text containing `%`, `_` or `\`.** These must be matched literally, not as LIKE wildcards. Tests belong to Task 4.

## Execution Order

| Wave | Tasks | Notes |
|---|---|---|
| 0 | Frontend 1 → 2, in parallel with backend 3, 6, 7, 8 | Task 3 adds the shared SQLite test fixture that Tasks 4 and 5 use. |
| 1 | 4, 5 (after 3), in parallel with 9, 10, 12, 13, 14, 15 (after 2) | Each task owns disjoint files. Tasks 4, 5 and 6 edit different functions in `api_v2.py`. |
| 2 | 11 (after 10) | Uses Task 10's components. |
| 3 | 16 | Preview data, docs and full verification. |

If tasks run in separate worktrees, merge them in task-number order. Expected overlaps:
- Different functions in `api_v2.py` (Tasks 3–6).
- New icons in `AppIcon.vue`, which any page task may add. Resolve these conflicts by taking the union of both sides.

---

### Task 1: Frontend contracts and route skeleton

**Files:**
- Create: `apps/admin-web/src/api/contracts.ts`, `apps/admin-web/src/test/fake-api.ts`, and the placeholder pages `apps/admin-web/src/pages/{TicketsPage,ModelPage,SkillsPage,ToolsPage}.vue`.
- Replace: `apps/admin-web/src/pages/RulesPage.vue` (with a placeholder).
- Modify: `apps/admin-web/src/api/client.ts`, `apps/admin-web/src/api/client.spec.ts`, `apps/admin-web/src/router.ts`, `apps/admin-web/src/router.spec.ts`, `apps/admin-web/src/preview-api.ts`, `apps/admin-web/src/App.vue` (nav list only), `apps/admin-web/src/App.spec.ts`.
- Delete: `pages/RunsPage.vue`, `pages/RunsPage.spec.ts`, `pages/HarnessPage.vue`, `pages/HarnessPage.spec.ts`, `pages/McpMeshPage.vue`, `pages/McpMeshPage.spec.ts`, `components/StatusBadge.vue`. The old code stays readable via `git show origin/main:<path>`, and later tasks port logic from it.

**Interfaces:**
- Produces, in `src/api/contracts.ts` (field names match the API exactly):
  ```ts
  export interface TicketCoverage { status: 'unknown' | 'pending' | 'answered'; latest_customer_seq: number | null; latest_customer_at: string | null; answered_customer_seq: number | null; answered_by_job_id: string | null; pending_age_seconds: number | null; human_takeover: boolean | null; human_cancelled_at: string | null }
  export type TraceStatusFilter = 'all' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  export interface TraceListItem { ticket_id: number; job_id: string; status: string; created_at: string; finished_at: string | null; duration_ms: number | null; customer_message: string; requester_email: string; model: string; tool_calls_count: number; reply_preview: string; delivery_status: string | null; end_reason: string | null; ticket_coverage: TicketCoverage }
  export interface TraceRoundToolCall { call_id: string; tool_name: string | null; status: string | null; duration_ms: number | null }
  export interface TraceRound { round: number; duration_ms: number | null; tool_call_count: number; tool_calls: TraceRoundToolCall[] }
  export interface ThinkingStep { type: 'thinking'; thinking: string; round: number | null }
  export interface TextStep { type: 'text'; text: string; round: number | null }
  export interface ToolStep { type: 'tool_call'; toolName: string; display_name: string | null; service: string; arguments: unknown; result: unknown; status: string | null; duration_ms: number | null; evidence_ids: string[]; call_id: string | null; round: number | null }
  export type TraceStep = ThinkingStep | TextStep | ToolStep
  export interface TraceDelivery { channel?: string; status?: string; delivery_id?: string }
  export interface TraceDetail { ticket_id: number; job_id: string; status: string; created_at: string; finished_at: string | null; duration_ms: number | null; customer_message: string; requester_email: string; model: string; steps: TraceStep[]; rounds: TraceRound[] | null; final_reply: string; reply_kind: 'public' | 'internal_draft'; delivery: TraceDelivery | null; error: string | null; ticket_coverage: TicketCoverage }
  export interface SkillItem { id: string; name: string; description: string; content: string; revision: string; edited: boolean; repo_changed_since_edit: boolean }
  export interface LiveLogs { lines: string[]; total: number; available: boolean }
  export interface McpTool { name: string; description?: string; inputSchema?: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } }
  export interface McpService { id: string; name: string; label: string; service_type: 'query' | 'action'; endpoint: string; online: boolean; latency_ms: number; tool_count: number; tools: McpTool[]; error: string | null }
  ```
- Produces, as changes to `AdminApiClient`:
  - `getTraces(input?: { query?: string; status?: TraceStatusFilter; days?: number }): Promise<{ items: TraceListItem[]; total: number }>`. It sends `days` only when the value is given.
  - `getTrace(ticketId: number, jobId?: string): Promise<TraceDetail>`.
  - `resolveDeliveryByStaff(id: string, messageId: string): Promise<{ status: string }>`. No longer optional.
  - `getSkills(): Promise<SkillItem[]>`.
  - `saveSkill(id: string, content: string, expectedRevision: string): Promise<SkillItem>`. Sends `PUT /api/skills/{id}` with body `{content, expected_revision}`.
  - `restoreSkill(id: string): Promise<SkillItem>`. Sends `DELETE /api/skills/{id}/edit`.
  - `getLiveLogs(tail?: number): Promise<LiveLogs>`.
  - `getMcpMesh(): Promise<{ services: McpService[]; total_tools: number }>`.
  - All other methods are unchanged.
- Produces `fakeApi(overrides?: Partial<AdminApiClient>): AdminApiClient` in `src/test/fake-api.ts`. Every method is a `vi.fn()` resolving neutral data: an empty list, a paused config snapshot whose `revision` is `'rev-1'`, `{ lines: [], total: 0, available: true }`, and so on.
- Produces placeholder pages. Each renders `<section :data-page="<name>">` with its nav label, and later tasks replace the whole file.
- Produces the router:
  - `/tickets`, `/model`, `/skills`, `/rules`, `/tools`, with route names equal to the path segment.
  - Redirects: `/`, `/runs`, `/logs`, `/traces` and the catch-all go to `/tickets`; `/harness` → `/model`; `/safety` → `/rules`; `/mcp` → `/tools`.
- Produces App.vue nav items with `data-nav` set to `tickets | model | skills | rules | tools`. The labels come from spec §5.1.

- [ ] **Step 1: Write failing tests**
  - `client.spec.ts`:
    - `getTraces({ status: 'running', days: 7, query: 'a b' })` requests `/api/traces?query=a+b&status=running&days=7`.
    - `saveSkill('core', 'x', 'r1')` sends PUT with JSON `{"content":"x","expected_revision":"r1"}`.
    - `restoreSkill('core')` sends DELETE to `/api/skills/core/edit`.
  - `router.spec.ts`: a table test. Each old path resolves to its new path, `/skills` stays at `/skills`, and `/nope` resolves to `/tickets`.
  - `App.spec.ts`: the five `[data-nav]` items appear in spec order, and `/` lands on `/tickets`.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: the new assertions FAIL.
- [ ] **Step 3: Implement** the contracts, the client changes, the placeholders, the router and the nav list. Update `preview-api.ts` only as far as needed to satisfy the new types; Task 16 adds the rich data.
- [ ] **Step 4: Run** `pnpm --filter @casework/admin-web test && pnpm --filter @casework/admin-web build`. Expected: PASS, with no type errors.
- [ ] **Step 5: Commit** with message `Lay out the new console routes and API contracts`.

### Task 2: UI kit, i18n split, shared composables

**Files:**
- Create:
  - Styles: `src/styles/tokens.css`, `src/styles/base.css`, `src/styles/components.css`.
  - i18n: `src/i18n/{common,shell,tickets,model,skills,rules,tools,auth}.ts`.
  - Helpers: `src/lib/format.ts`, `src/lib/status.ts`.
  - Composables: `src/composables/useToast.ts`, `src/composables/useAdminConfig.ts`, `src/composables/useUnsavedGuard.ts`.
  - Components: `src/components/ToastHost.vue`, `src/components/PageHeader.vue`, `src/components/Notice.vue`, `src/components/CopyButton.vue`.
  - Tests: `src/lib/format.spec.ts`, `src/lib/status.spec.ts`, `src/composables/useAdminConfig.spec.ts`, `src/components/ConfirmDialog.spec.ts`.
- Modify: `src/composables/useI18n.ts`, `src/components/AppIcon.vue`, `src/components/ConfirmDialog.vue`, `src/components/EmptyState.vue`, `src/main.ts`, `index.html`.
- Delete: `src/styles.css`.

**Interfaces:**
- Consumes: Task 1's contracts and `fakeApi`.
- Produces CSS. Copy the tokens and classes from `docs/design/console-v3/mock.css` and `pages.css`, and add a dark theme under `:root[data-theme="dark"]`.
  - Shared class names that later tasks use as-is: `.btn`, `.btn.primary`, `.btn.ghost`, `.btn.danger`, `.btn.icon`, `.input`, `.select`, `.st` with the `.dot` tones `ok | fail | run | warn | idle`, the tree row `.tn` (with `.l1`, `.grp`, `.on`, `.tool`), the detail parts `.dt-head`, `.dt-title`, `.dt-sub`, `.dt-body`, `.sec`, `.sec-h`, plus `pre.code`, `table.grid` and `.kv`.
  - Long-text rule: every flex or grid child that holds user text gets `min-width: 0` and `overflow-wrap: anywhere`.
- Produces i18n. Each `src/i18n/<area>.ts` exports `default` as `{ 'zh-CN': Record<string,string>, 'en-US': Record<string,string> }`, and `useI18n` merges them all.
  - Key prefixes match the file name: `common.`, `shell.`, `tickets.`, `model.`, `skills.`, `rules.`, `tools.`, `auth.`. Move the keys that the surviving `App.vue` and `AdminAccess.vue` still use into `shell.ts` and `auth.ts`, then delete the old `messages` object.
  - `useI18n()` keeps returning `{ locale, setLocale, t }`.
- Produces `src/lib/format.ts`:
  - `formatListTime(iso: string, now: Date, locale: Locale): string`. Returns `HH:mm` for today, `昨天` / `Yesterday` for yesterday, otherwise `MM-DD`. Uses browser local time.
  - `formatDateTime(iso: string | null, withSeconds?: boolean): string`. Returns `MM-DD HH:mm[:ss]`, or `—` when `iso` is null.
  - `formatDurationShort(ms: number | null): string`. Examples: `1.8s`, `25.0s`, `2m 5s`; returns `''` when `ms` is null. Used in the tree.
  - `formatDurationLong(ms: number | null, locale: Locale): string`. Examples: `25 秒`, `2 分 5 秒`, `25 s`, `2 min 5 s`. Used in headers.
  - `formatWait(seconds: number, locale: Locale): string`. Uses the largest unit, rounded down: `45 秒`, `9 分钟`, `3 小时`, `2 天`.
- Produces `src/lib/status.ts`, with `type Tone = 'ok' | 'fail' | 'run' | 'warn' | 'idle'`:
  - `jobStatusView(status: string, t: Translate): { label: string; tone: Tone }`. Follows spec §5.5.
  - `toolStatusView(status: string | null, t: Translate): { label: string; tone: Tone }`. Follows spec §5.5.
  - `deliveryView(delivery: TraceDelivery | null, replyKind: 'public' | 'internal_draft', hasReply: boolean, t: Translate): { label: string; tone: Tone } | null`. Follows the spec §6.1.3 table. Internal drafts always show `仅内部备注` with tone warn. With a reply but no delivery, it shows `没有发出` with tone idle. With neither, it returns `null`.
  - `channelLabel(channel: string | undefined, t: Translate): string`. Follows spec §6.1.4.
  - `isInProgress(status: string): boolean`. True for `queued`, `claimed`, `sandbox_creating`, `running` and `finalizing`.
  - Shared type: `type Translate = (key: string) => string`.
- Produces `useToast(): { toasts: Readonly<Ref<Array<{ id: number; message: string; tone: 'ok' | 'fail' }>>>; show(message: string, tone?: 'ok' | 'fail'): void }`.
  - State lives at module level, so toasts can stack.
  - An `ok` toast closes itself after 3000 ms.
  - `<ToastHost/>` renders the toasts bottom-centre and is mounted once in App.vue (by Task 9).
- Produces `ConfirmDialog.vue`:
  - Props: `{ open: boolean; title: string; message: string; confirmLabel: string; cancelLabel?: string; danger?: boolean; inputLabel?: string; inputRequired?: boolean; busy?: boolean }`.
  - Emits: `confirm(value: string)` and `cancel()`.
  - Esc, a backdrop click and Cancel each emit `cancel`. The dialog keeps `role="dialog"` and `aria-modal="true"`. When `inputRequired` is set, confirm is disabled while the trimmed input is empty.
- Produces `PageHeader.vue`:
  - Props: `{ title: string; description?: string; saveVisible?: boolean; dirty?: boolean; saving?: boolean }`.
  - Emits: `save()`.
  - Slot `actions`.
  - When `saveVisible` is set, it renders the black `保存` button, disabled unless `dirty && !saving`, with the amber `有修改未保存` beside it when dirty (spec §5.4).
- Produces `Notice.vue`, with props `{ tone: 'neutral' | 'warn' | 'error' | 'ok' }` and a default slot plus an `action` slot.
- Produces `CopyButton.vue`, with props `{ text: string }`. It copies via `navigator.clipboard.writeText` and shows `已复制` for 1.5 s.
- Produces `AppIcon.vue`. `name` is the union of the keys of the `I` dict in `docs/design/console-v3/build.py`: `inbox, cpu, book, shield, plug, search, refresh, down, right, msg, bulb, wrench, send, layout, ext, term, server, file, eye, x, check`. Add `eye-off`, `copy`, `menu`, `logout`, `sun`, `moon`, `globe` and `left`, drawn in the same line style.
- Produces `useAdminConfig(api: AdminApiClient)`. The store lives at module level and is shared by the shell and the Rules page (spec §5.3). It returns:
  ```ts
  { snapshot: Readonly<Ref<AdminConfigSnapshot | null>>; loadError: Readonly<Ref<string>>;
    load(): Promise<void>;
    save(config: AdminConfig): Promise<AdminConfigSnapshot>;          // expectedRevision = snapshot.revision; replaces snapshot on success; rethrows AdminApiHttpError
    setDesiredState(state: AgentDesiredState): Promise<void> }        // saves {...snapshot.config, desiredState: state}; on 409 calls load() then rethrows
  export function resetAdminConfigStore(): void                       // tests only
  ```
- Produces `useUnsavedGuard(isDirty: () => boolean, message: string): void`. It registers `onBeforeRouteLeave`, which returns `window.confirm(message)` when dirty, and a `beforeunload` listener while the component is mounted.

- [ ] **Step 1: Write failing tests**
  - `format.spec.ts`:
    - `formatListTime` returns `09:42` for today, `昨天` for yesterday and `12-07` for older dates. Use a fixed `now` and a TZ-independent construction via local `Date` parts.
    - `formatDurationShort(1800)` is `'1.8s'` and `formatDurationShort(125000)` is `'2m 5s'`.
    - `formatWait(540, 'zh-CN')` is `'9 分钟'` and `formatWait(59, 'zh-CN')` is `'59 秒'`.
  - `status.spec.ts`:
    - Each row of the spec §5.5 table and the §6.1.3 delivery table maps to its label and tone. `staff_handled` gives `已由人工登记` with tone idle; `confirmed` gives tone ok.
    - An internal draft whose status is `sent` still gives `仅内部备注`.
    - An unknown status keeps its raw text, with tone idle.
  - `useAdminConfig.spec.ts`:
    - (a) `setDesiredState('running')` calls `saveConfig` with `expectedRevision: 'rev-1'`, keeps the other fields, and `snapshot.revision` becomes the returned revision.
    - (b) On a 409 it calls `getConfig` again and rejects.
    - (c) After `setDesiredState`, `save(draft)` uses the new revision.
  - `ConfirmDialog.spec.ts`: Esc emits `cancel`; with `inputRequired`, the confirm button stays disabled until text is typed, then emits `confirm('abc')`.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.** Also delete the Google Fonts links from `index.html` and set `theme-color` to the `--bg` token value. Import the three CSS files in `main.ts` in this order: tokens, base, components.
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Add the console UI kit, split locale files and shared stores`.

### Task 3: Trace detail returns rounds and stops inventing content

**Files:**
- Create: `apps/admin-api/src/casework_admin/trace_steps.py`, `tests/unit/admin/conftest.py`, `tests/unit/admin/test_trace_steps.py`, `tests/unit/admin/test_trace_detail.py`.
- Modify: `apps/admin-api/src/casework_admin/api_v2.py` (`get_ticket_trace`, plus moving `_guess_service` and `_parse_tool_result` into `trace_steps.py`), `tests/unit/admin/test_postgres_reads.py` (use the new fixture).

**Interfaces:**
- Produces, in `tests/unit/admin/conftest.py`, the fixture `admin_db(tmp_path)`. It returns an object with:
  - `.transaction`: the async context manager. Pass it as `create_app(transaction_scope=admin_db.transaction)`. Move it from `test_postgres_reads.py::_Sessions`.
  - `async seed_job(*, ticket_id: int, job_id: str, status: str = "completed", created_at: datetime | None = None, run: dict | None = None, ticket_state: dict | None = None) -> None`. This inserts the event, the job (via `EventRepository` / `JobRepository`, as `test_postgres_reads.py` does), the optional `RunRecordRow` built from `run` (keys `tool_call_records`, `active_question` and `outcome`), and the optional `TicketState` built from `ticket_state`.
  - `async client() -> httpx.AsyncClient`, bound to `create_app(transaction_scope=...)`.
- Produces, in `trace_steps.py`:
  - `parse_rounds(raw: object) -> list[dict[str, Any]] | None`.
    - It returns `None` unless `raw` is a list of dicts, each with an int `round` and a list `toolCalls`.
    - It maps each entry to `{round, duration_ms, tool_call_count, tool_calls: [{call_id, tool_name, status, duration_ms}]}`, reading the camelCase source fields from `round-telemetry.ts`.
  - `normalize_steps(records: object, rounds: list[dict[str, Any]] | None, final_reply: str) -> list[dict[str, Any]]`. The output shape is the `TraceStep` union from Task 1.
    - Round assignment follows spec §7.1.
    - `status` is the round telemetry value first, then the step's own `status`, otherwise `None`.
    - `call_id` is `None` when the step has none.
    - `answer` records become `text` steps, except that the last `answer` is dropped when its stripped text equals the stripped `final_reply`.
    - Records that are neither thinking, tool calls nor answers are skipped, as today.
- Produces, from `get_ticket_trace`, the added keys `rounds` (from `parse_rounds(outcome.get("rounds"))`) and `duration_ms` (finished_at − created_at, or `None` when not finished). The existing keys are unchanged.
  - Removed: the "已分析工单 #N…" fallback and the `context_checkpoint` thinking insertion.
  - The customer-message fallback is `""` instead of `"Zendesk 工单 #N"`. A message fetched from Zendesk is still used.

- [ ] **Step 1: Write failing tests**
  - `test_trace_steps.py`:
    - `test_parse_rounds_rejects_missing_or_malformed`: parametrize over `None`, `"x"`, `[{"round": "1", "toolCalls": []}]` and `[{"round": 1}]`; each gives `None`.
    - `test_parse_rounds_maps_telemetry_fields`: `durationMs` maps to `duration_ms`, `toolName` to `tool_name`, and `toolCallId` to `call_id`.
    - `test_tool_steps_join_the_round_that_lists_their_call_id`.
    - `test_text_and_thinking_join_the_next_tools_round_and_trailing_text_joins_the_last_round`.
    - `test_last_answer_is_dropped_only_when_it_matches_the_reply`: the reply `"Hi"` with a last answer of `" Hi \n"` drops it; a different final answer is kept as `text`.
    - `test_tool_status_prefers_telemetry_then_step_then_none`.
    - `test_missing_call_id_is_none_not_invented`.
    - `test_without_rounds_every_step_round_is_none`.
    - `test_malformed_records_are_skipped_without_raising`: records may be `None`, `"x"` or `[1, "a", {"type": "tool_call"}]`.
  - `test_trace_detail.py`:
    - `test_trace_detail_returns_rounds_steps_and_duration`: seed a run with two rounds and verify the `round`, `duration_ms` and `display_name` of each step.
    - `test_trace_detail_does_not_invent_thinking_or_customer_message`: with no records, an empty question and a non-empty reply, `steps == []` and `customer_message == ""`. Monkeypatch `api_v2._fetch_zendesk_ticket_meta` to return empty values.
    - `test_trace_detail_reports_null_rounds_for_malformed_telemetry`: `outcome.rounds = "bad"` gives `rounds is None` and status 200.
- [ ] **Step 2: Run** `uv run pytest tests/unit/admin/test_trace_steps.py tests/unit/admin/test_trace_detail.py -q`. Expected: FAIL (import error, then assertion failures).
- [ ] **Step 3: Implement** `trace_steps.py`, rewire `get_ticket_trace`, add the fixture, and switch `test_postgres_reads.py` over to the fixture.
- [ ] **Step 4: Run** `uv run pytest tests/unit/admin -q && uv run ruff check apps/admin-api tests/unit/admin`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Return trace steps grouped by round and stop inventing trace content`.

### Task 4: Trace list search, filters, time range; honest live logs

**Files:**
- Modify: `apps/admin-api/src/casework_admin/api_v2.py` (the `TraceListItem` model, `list_traces`, `get_live_logs`).
- Create: `tests/unit/admin/test_trace_list.py`.

**Interfaces:**
- Consumes: the `admin_db` fixture from Task 3.
- Produces `GET /api/traces?query=&status=&days=`:
  - `days: int | None = Query(default=None, ge=1)`.
  - The status, days and search filters run in SQL before `.limit(200)`.
  - `status=running` matches `claimed`, `sandbox_creating`, `running` and `finalizing`. The values `queued`, `completed`, `failed` and `cancelled` match exactly. `all` or an empty value applies no filter.
  - Search uses case-insensitive `ilike` on `cast(CaseJobRow.ticket_id, String)`, `CaseJobRow.job_id`, `RunRecordRow.active_question["customer_message"].as_string()` and `RunRecordRow.active_question["requester_email"].as_string()`. It escapes `%`, `_` and `\` and passes `escape="\\"`.
- Produces two new `TraceListItem` fields:
  - `duration_ms: int | None`.
  - `end_reason: str | None`, taken from `outcome["error"]`, then `job.dead_letter_reason`, otherwise `None`.
- Produces an empty `customer_message` when no message exists. The three invented placeholders (`工单 #N (…)`) are removed.
- Produces `GET /api/logs/live`, which returns `{"lines", "total", "available"}`.
  - The Docker socket path moves to a module constant `_DOCKER_SOCKET = Path("/var/run/docker.sock")`, so tests can monkeypatch it.
  - When no lines can be read, it returns `lines=[]` and `available=False`. The fallback that built log-like lines from the jobs table is removed.

- [ ] **Step 1: Write failing tests** in `test_trace_list.py`:
  - `test_search_matches_partial_ticket_id`: `query="372"` finds job 3726 but not job 4100.
  - `test_search_matches_email_fragment_and_ignores_empty_email`: a job with an empty email does not match `query="zzz"`.
  - `test_search_treats_like_wildcards_literally`: `query="%"` matches only a customer message that contains `%`.
  - `test_running_filter_covers_all_in_progress_states_but_not_queued`.
  - `test_days_excludes_older_runs`: one job created 10 days ago and one created today; `days=7` returns only today's.
  - `test_list_does_not_invent_customer_message`.
  - `test_list_reports_end_reason_and_duration`.
  - `test_live_logs_report_unavailable_when_docker_is_unreachable`: monkeypatch `_DOCKER_SOCKET` to a missing path; the response is `available is False` and `lines == []`.
- [ ] **Step 2: Run** `uv run pytest tests/unit/admin/test_trace_list.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest tests/unit/admin -q && uv run ruff check apps/admin-api tests/unit/admin`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Search and filter traces in SQL and stop faking log lines`.

### Task 5: Make skip and escalate work

**Files:**
- Modify: `apps/admin-api/src/casework_admin/api_v2.py` (`skip_job`, `escalate_job`).
- Create: `tests/unit/admin/test_job_actions.py`.

**Interfaces:**
- Consumes: the `admin_db` fixture from Task 3. Both endpoints use ORM statements only (no raw SQL with `NOW()`), so they run on SQLite in tests.
- Produces `POST /api/traces/{job_id}/skip`, following spec §7.4:
  - A job in `queued` or `failed` becomes `cancelled` with reason `skipped_by_operator`. The lease fields are cleared, and `finished_at` and `updated_at` are set to `datetime.now(UTC)`.
  - It returns `{"ok": True, "job_id": job_id, "message": "Job skipped"}`.
  - Other statuses return 409; an unknown job returns 404. It matches on `job_id` only.
- Produces `POST /api/traces/{job_id}/escalate`, following spec §7.5:
  - All work happens in one transaction. It locks the job, then makes sure a `TicketState` row exists (inserting `TicketState(ticket_id=...)` when missing), then locks that row.
  - When `human_cancelled_at` is already set, it returns `{"ok": True, "ticket_id": id, "message": "Ticket already under human control"}` and writes nothing.
  - Otherwise it sets `human_cancelled_at` and inserts two rows:
    - `EventRecord(event_id=f"handoff:operator:{job_id}", source="admin", customer_origin="internal", event_type="human.handoff_requested_by_operator", payload={"job_id": job_id, "actor": request.state.admin_actor or "local-admin"}, occurred_at=now, received_at=now)`.
    - `HumanHandoffRow(handoff_id=<same id>, ticket_id=..., acknowledge=False, customer_message=None, status="pending", attempts=0, available_at=now)`.
  - A job in `queued` or `failed` becomes `cancelled` with reason `escalated_by_operator`. All other jobs are left unchanged.
  - The direct Feishu card code is deleted. The pi-agent handoff loop (`apps/pi-agent/src/human-handoff.ts`) tags the ticket `human_requested` and sends the alert. That loop suppresses a repeat alert for the same ticket while its cooldown is active.

- [ ] **Step 1: Write failing tests** in `test_job_actions.py`:
  - `test_skip_cancels_a_queued_or_failed_job`: parametrize over `queued` and `failed`. Check `status`, `dead_letter_reason` and that `finished_at` is not null.
  - `test_skip_refuses_other_states`: parametrize over `running`, `completed` and `cancelled`; each gives 409.
  - `test_skip_unknown_job_is_404`.
  - `test_skip_leaves_other_jobs_of_the_ticket_alone`.
  - `test_escalate_records_takeover_event_and_handoff`: `human_cancelled_at` is set; the event row has `customer_origin == "internal"`; the handoff row has `acknowledge is False` and `status == "pending"`.
  - `test_escalate_cancels_a_queued_job_but_not_a_running_one`.
  - `test_escalate_twice_records_one_handoff`.
  - `test_escalate_creates_missing_ticket_state`.
  - `test_escalate_unknown_job_is_404`.
- [ ] **Step 2: Run** `uv run pytest tests/unit/admin/test_job_actions.py -q`. Expected: FAIL. The current code uses `'skipped'` and selects the missing `subject` column.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest tests/unit/admin -q && uv run ruff check apps/admin-api tests/unit/admin`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Make skip and escalate change real job and ticket state`.

### Task 6: Skill edits API

**Files:**
- Create: `apps/admin-api/src/casework_admin/skills_store.py`, `tests/unit/admin/test_skills_store.py`.
- Modify: `apps/admin-api/src/casework_admin/api_v2.py` (the skills routes and the `SkillItem` / `SkillSaveRequest` models), `tests/unit/admin/test_api_v2.py` (`test_modern_skills_route` keeps passing; adjust it only for the new fields).

**Interfaces:**
- Produces the on-disk overlay contract, shared with Task 7:
  - `<edits_dir>/<skill id>/SKILL.md` holds the edited content.
  - `<edits_dir>/<skill id>/base.sha256` holds the hex SHA-256 of the repo `SKILL.md` bytes at edit time.
  - The skill id is the repo directory name under `skills/`.
- Produces `skills_store.py`:
  ```python
  @dataclass(frozen=True)
  class SkillView: id: str; name: str; description: str; content: str; revision: str; edited: bool; repo_changed_since_edit: bool
  class SkillNotFound(LookupError): ...
  class SkillValidationError(ValueError): ...   # str(e) is the Chinese message shown to the user
  class SkillConflict(RuntimeError): ...
  class SkillEditsUnavailable(RuntimeError): ...
  def parse_front_matter(content: str) -> tuple[str | None, str | None]   # first ^name:\s*(.+)$ and ^description:\s*(.+)$ (re.M), stripped — same rule as pi-agent
  class SkillStore:
      def __init__(self, repo_dir: Path, edits_dir: Path) -> None
      def list(self) -> list[SkillView]          # repo dirs that contain SKILL.md, sorted by id
      def get(self, skill_id: str) -> SkillView
      def save(self, skill_id: str, content: str, expected_revision: str) -> SkillView
      def restore(self, skill_id: str) -> SkillView
  ```
  - `revision` is the hex SHA-256 of the effective content (UTF-8).
  - `save` checks, in order:
    1. An unknown id raises `SkillNotFound`.
    2. A revision mismatch raises `SkillConflict`.
    3. Missing `name` or `description` raises `SkillValidationError("技能开头必须保留 name 和 description 两行")`.
    4. A changed name raises `SkillValidationError(f"技能名称 name 不能修改（原来是 {old}）")`.
  - When the content equals the repo version, `save` removes the overlay. Otherwise it writes a temp file in the same directory and `os.replace`s it, for both `SKILL.md` and `base.sha256`.
  - A missing or unwritable edits dir raises `SkillEditsUnavailable` on any write. `restore` with no overlay returns the view and does no I/O.
- Produces the routes:
  - `GET /api/skills` returns `list[SkillView]` as JSON.
  - `PUT /api/skills/{skill_id}` takes the body `{content: str, expected_revision: str}`.
  - `DELETE /api/skills/{skill_id}/edit`.
  - The store is built from `_get_skills_dir()` and `Path(os.environ.get("CASEWORK_SKILL_EDITS_DIR", "/app/skill-edits"))`.
  - Error mapping: not found → 404, validation → 400, conflict → 409, unavailable → 503 with `detail="技能修改目录不可写，请检查部署"`.
  - The old route that created any directory is removed.

- [ ] **Step 1: Write failing tests** in `test_skills_store.py`. Use tmp `repo` and `edits` dirs; route tests use `TestClient` and monkeypatch `_get_skills_dir` and `CASEWORK_SKILL_EDITS_DIR`.
  - `test_list_reports_repo_content_when_not_edited`.
  - `test_save_writes_overlay_and_base_hash_and_list_reports_edited`.
  - `test_save_with_stale_revision_conflicts`.
  - `test_save_rejects_missing_front_matter`: parametrize over no name, no description, and empty content.
  - `test_save_rejects_renamed_skill`.
  - `test_save_identical_to_repo_removes_overlay`.
  - `test_restore_removes_overlay_and_is_idempotent`.
  - `test_repo_change_after_edit_is_reported`.
  - `test_unknown_or_traversal_id_is_not_found`: parametrize over `nope`, `..` and `../etc`.
  - `test_unwritable_edits_dir_is_unavailable`: point the edits dir at a path under a regular file.
  - Route mapping: one test per HTTP code (200, 400, 404, 409, 503).
- [ ] **Step 2: Run** `uv run pytest tests/unit/admin/test_skills_store.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest tests/unit/admin -q && uv run ruff check apps/admin-api tests/unit/admin`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Store skill edits as an overlay the agent can read`.

### Task 7: Agent reads skill overlay; shared volume in deploy files

**Files:**
- Modify: `apps/pi-agent/src/project-skills.ts`, `apps/pi-agent/src/project-skills.test.ts`, `deploy/compose.release.yaml`, `deploy/Dockerfile`, `tests/unit/deploy/test_production_config.py`.

**Interfaces:**
- Consumes: the overlay contract from Task 6.
- Produces `getProjectSkills(cwd = process.cwd(), editsDir = process.env.CASEWORK_SKILL_EDITS_DIR ?? '/app/skill-edits'): Skill[]`.
  - The agent adopts an overlay for a repo skill when `<editsDir>/<entry.name>/SKILL.md` is a regular file (checked with `lstat`, so symlinks are not followed), has both `name:` and `description:`, and its `name` equals the repo skill's name. It then sets `filePath` to the overlay's realpath and leaves `baseDir` as the repo directory.
  - Otherwise it uses the repo file and logs `console.warn('[Skills] Ignoring edited <id>: <reason>')`.
  - A missing `editsDir` behaves exactly as today.
- Produces `createProjectSkillReadTool(skills)`. It allows `.md` files inside any skill's `baseDir`, plus exactly the adopted overlay `filePath`s and nothing else from `editsDir`.
- Produces compose changes:
  - A top-level volume `casework-skill-edits`.
  - `admin` mounts it as `casework-skill-edits:/app/skill-edits`.
  - `pi-agent` mounts it as `casework-skill-edits:/app/skill-edits:ro`.
- Produces Dockerfile changes:
  - The admin stage runs `RUN mkdir -p /app/skill-edits && chown casework:casework /app/skill-edits`. The admin stage runs as root, so ownership only matters if a `USER` is added later.
  - The pi-agent stage runs `RUN mkdir -p /app/skill-edits`.

- [ ] **Step 1: Write failing tests**
  - `project-skills.test.ts`, using tmp dirs. Construct a repo `skills/a/SKILL.md` and `skills/a/references/x.md`, plus an edits dir.
    - `it('uses a valid edited SKILL.md and keeps the repo baseDir')`.
    - `it('falls back to the repo file when the edit lacks a description')`, which also spies on `console.warn`.
    - `it('falls back when the edit renames the skill')`.
    - `it('lets the read tool open the edited file and repo references but not other files in the edits dir')`.
    - `it('behaves as before without an edits dir')`.
  - `test_production_config.py`:
    - `test_skill_edits_volume_is_shared_read_only_with_the_agent`. It follows the file's existing `read_text()` style, asserts the three compose lines, and asserts both Dockerfile `mkdir` lines.
- [ ] **Step 2: Run** `pnpm --dir apps/pi-agent test -- project-skills` and `uv run pytest tests/unit/deploy -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm --dir apps/pi-agent test && pnpm --dir apps/pi-agent build && uv run pytest tests/unit/deploy -q`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Let the agent use skill edits from a shared volume`.

### Task 8: Deploy keeps the operator's rules

**Files:**
- Modify: `deploy/configure_runtime.py`, `tests/unit/deploy/test_production_config.py`.

**Interfaces:**
- Produces `configure(...)` with an unchanged signature. In `rules`:
  - `saas_tag` is kept when it is a non-empty string.
  - `statuses` is kept when it is a non-empty list whose items are all in `{"new","open"}`.
  - `human_aliases` is kept when it is a list of non-empty strings (an empty list is valid).
  - Otherwise each field takes the current default.
  - `saas_assignee`, `reply_enabled` and every other field keep today's behaviour.

- [ ] **Step 1: Write failing tests**
  - `test_configure_runtime_preserves_operator_rules`: existing rules `{"saas_tag":"vip","statuses":["open"],"human_aliases":["agent please"]}` survive.
  - `test_configure_runtime_replaces_invalid_rules`: parametrize over `statuses: []`, `saas_tag: ""` and `human_aliases: "x"`.
  - The existing `test_configure_runtime_sets_rules_models_skills_and_tools` keeps passing; it covers the case with no rules.
- [ ] **Step 2: Run** `uv run pytest tests/unit/deploy/test_production_config.py -q`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `uv run pytest tests/unit/deploy -q && uv run ruff check deploy tests/unit/deploy`. Expected: PASS.
- [ ] **Step 5: Commit** with message `Keep the operator's rules across deploys`.

### Task 9: Shell: resizable sidebar, run/pause, user menu, login

**Files:**
- Create:
  - `src/components/shell/AppSidebar.vue`, `src/components/shell/RunStateControl.vue`, `src/components/shell/UserMenu.vue`, `src/components/shell/PausedBanner.vue`.
  - `src/composables/useSidebarWidth.ts`, `src/composables/useViewport.ts`.
  - `src/composables/useSidebarWidth.spec.ts`, `src/components/shell/RunStateControl.spec.ts`.
- Modify: `src/App.vue`, `src/App.spec.ts`, `src/components/AdminAccess.vue`, `src/i18n/shell.ts`, `src/i18n/auth.ts`.

**Interfaces:**
- Consumes: from Task 2, `useAdminConfig`, `ConfirmDialog`, `useToast`, `ToastHost`, `AppIcon` and `Notice`.
- Produces, in `useSidebarWidth.ts`:
  - Constants: `SIDEBAR_MIN = 180`, `SIDEBAR_MAX = 320`, `SIDEBAR_DEFAULT = 208`, `SIDEBAR_COLLAPSE_AT = 120`, `SIDEBAR_ICON = 56`.
  - `resolveDragWidth(raw: number, lastWidth: number): { width: number; collapsed: boolean }`. A value below `COLLAPSE_AT` gives collapsed; otherwise the value is clamped to [MIN, MAX].
  - `useSidebarWidth(): { width: Ref<number>; collapsed: Ref<boolean>; onPointerDown(e: PointerEvent): void; toggle(): void }`.
    - It persists `zd_sidebar_width`, storing `0` when collapsed and the last width otherwise.
    - It ignores the old key `zd_sidebar_collapsed`.
    - Double-clicking the handle calls `toggle`.
- Produces `useViewport(): { below1280: Ref<boolean>; below1024: Ref<boolean>; below820: Ref<boolean> }`, using `matchMedia` and guarding for its absence in jsdom.
- Produces the layout from spec §5.2 and the run/pause behaviour from spec §5.3, including every message, confirmation and failure case.
  - `<RunStateControl/>` reads `useAdminConfig(api).snapshot`.
  - `<PausedBanner/>` shows when `desiredState === 'paused'`.
  - `<UserMenu/>` contains language, appearance and sign-out.
  - `AdminAccess.vue` keeps its logic and only gets the new look (spec §6.6).

- [ ] **Step 1: Write failing tests**
  - `useSidebarWidth.spec.ts`:
    - `resolveDragWidth(100, 240)` gives collapsed.
    - `resolveDragWidth(400, 240)` gives `{ width: 320, collapsed: false }`.
    - `resolveDragWidth(150, 240)` gives `{ width: 180, collapsed: false }`.
    - A stored `zd_sidebar_width='250'` is restored.
  - `RunStateControl.spec.ts`, using `fakeApi` and `resetAdminConfigStore` in `beforeEach`:
    - Choosing 暂停 opens a confirm dialog with a danger button. Cancelling calls no API.
    - Confirming calls `saveConfig` with `desiredState: 'paused'` and shows the toast `已暂停`.
    - When `saveConfig` rejects with a 500, the label stays `运行中`.
    - When it rejects with a 409, `getConfig` is called again and the 409 message from spec §5.3 is shown.
    - When `getConfig` fails, it shows `状态未知` and never `运行中`.
  - `App.spec.ts`:
    - With the config paused, the banner text appears, and its `恢复运行` link opens the confirm dialog.
    - The five nav items render.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Build the console shell with resizable sidebar and real run/pause`.

### Task 10: Ticket step tree and detail panes

**Files:**
- Create:
  - Helpers: `src/lib/step-tree.ts`, `src/lib/log-filter.ts`, `src/lib/result-table.ts`.
  - Components: `src/pages/tickets/StepTree.vue`, `src/pages/tickets/StepDetail.vue`, and in `src/pages/tickets/detail/`: `OverviewPane.vue`, `TextPane.vue`, `ToolPane.vue`, `ReplyBlock.vue`, `RawLogsPane.vue`.
  - Tests: `src/lib/step-tree.spec.ts`, `src/lib/log-filter.spec.ts`, `src/lib/result-table.spec.ts`, `src/pages/tickets/StepDetail.spec.ts`.
- Modify: `src/i18n/tickets.ts`.

**Interfaces:**
- Consumes:
  - Task 1: `TraceDetail`, `TraceStep` and `fakeApi`.
  - Task 2: `status.ts`, `format.ts`, `CopyButton`, `Notice`, `ConfirmDialog` and `useToast`.
- Produces `src/lib/step-tree.ts`:
  ```ts
  export type StepNode =
    | { key: 'overview'; kind: 'overview' }
    | { key: 'question'; kind: 'question' }
    | { key: string; kind: 'round'; round: number | null; durationMs: number | null; toolCount: number; children: StepNode[] }  // key `round-${n}` or 'round-other'
    | { key: string; kind: 'thinking' | 'text' | 'tool'; stepIndex: number; round: number | null }                           // key `${kind}-${stepIndex}`
    | { key: 'reply'; kind: 'reply' }
    | { key: 'logs'; kind: 'logs' }
  export function buildStepTree(detail: TraceDetail): StepNode[]
  ```
  - The node order follows spec §6.1.3. `question` appears only when `customer_message` is non-empty.
  - In-progress runs (`isInProgress`) get only `overview`, `question` and `logs`.
  - When `rounds` is non-null, there is one group per round in `rounds` order, empty rounds included, and each group's children keep step order. Steps whose `round` is null or not in `rounds` go into a final `round-other` group, which only exists when it would be non-empty.
  - When `rounds` is null, step nodes are placed flat between `question` and `reply`.
  - `reply` appears when `final_reply` is non-empty or `delivery` is non-null.
- Produces `src/lib/log-filter.ts`:
  - `logLineLevel(line: string): 'error' | 'warn' | 'info'`.
  - `matchesTicket(line: string, ticketId: number, jobId: string | null): boolean`. The rule is in spec §6.1.4: case-insensitive `ticket #<id>`, not followed by a digit, or the line contains `jobId`.
  - `filterLogLines(lines: string[], opts: { ticketId: number | null; jobId: string | null; keyword: string; level: 'all' | 'warn' | 'error' }): string[]`.
- Produces `src/lib/result-table.ts`: `tableFromResult(result: unknown): { columns: string[]; rows: Record<string, unknown>[] } | null`. It returns a table only for a non-empty array of plain objects; the columns are the union of keys over the first 10 rows, in first-seen order.
- Produces `<StepTree :nodes :detail :selected-key @select="(key: string) => …"/>`. Round rows toggle collapse and cannot be selected. The collapse state resets when `detail.job_id` changes.
- Produces `<StepDetail :detail :node @changed/>`. It renders the pane for `node.kind` as spec §6.1.4 describes.
  - `ReplyBlock` is used by both overview and reply.
  - `ReplyBlock` owns the 登记结果 flow: a `ConfirmDialog` with a required input, the copy from spec §6.1.6, and a call to `api.resolveDeliveryByStaff`. On success it emits `changed`.
  - `ToolPane` provides the 格式化/原始 toggle. It shows the first 10 table rows, then `展开全部 N 条`.
  - `RawLogsPane` calls `api.getLiveLogs(200)` when mounted and when 刷新 is clicked. It defaults to the ticket filter and shows the `available: false` message.
  - There is no delivery-duration line (no such data exists; spec §6.1.4 makes it conditional).
  - `OverviewPane` translates the end reason with `reasonLabel(code, locale)` from `src/reason-labels.ts`; untranslated codes are shown raw.

- [ ] **Step 1: Write failing tests**
  - `step-tree.spec.ts`:
    - A two-round detail gives the order overview, question, round-1(children), round-2, reply, logs.
    - An empty round is kept, with `toolCount` 0.
    - An orphan tool step goes to `round-other`.
    - With `rounds: null`, the nodes are flat.
    - A running status gives `['overview','question','logs']`.
    - With no reply and no delivery, there is no reply node.
  - `log-filter.spec.ts`:
    - `matchesTicket('… ticket #421 …', 42, null)` is false; `matchesTicket('… Ticket #42: …', 42, null)` is true.
    - A `jobId` match works.
    - The `warn` level keeps both warning and error lines.
  - `result-table.spec.ts`: an array of objects gives a table; `[1,2]`, `'text'` and `[]` give `null`; 5,000 rows give a table without throwing.
  - `StepDetail.spec.ts`:
    - A tool node with a 25-row result shows 10 rows and `展开全部 25 条`.
    - A tool with `status: null` shows `未知`.
    - A tool whose result is the string `'plain text'`, the number `42`, or `[{type:'image'}]` renders without throwing.
    - The overview of an internal draft shows `仅内部备注，没有发给客户`.
    - For an `uncertain` delivery with a `delivery_id`, 登记结果 requires input, calls `resolveDeliveryByStaff('d1','m1')`, then emits `changed`.
    - The logs pane, given lines for #42 and #421, shows only the #42 line, and shows the "最近 200 行里没有这张工单的日志" state when none match.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Add the ticket step tree and step detail panes`.

### Task 11: Tickets page: list, header, actions, layout

**Files:**
- Replace: `src/pages/TicketsPage.vue`.
- Create:
  - `src/pages/tickets/TicketList.vue`, `src/pages/tickets/TicketHeader.vue`, `src/lib/ticket-actions.ts`.
  - Tests: `src/lib/ticket-actions.spec.ts`, `src/pages/TicketsPage.spec.ts`.
- Modify: `src/i18n/tickets.ts`.

**Interfaces:**
- Consumes:
  - Task 10: `buildStepTree`, `StepTree` and `StepDetail`.
  - Task 2: `status.ts`, `format.ts`, `ConfirmDialog`, `useToast` and `EmptyState`.
  - Task 1: `getTraces`, `getTrace`, `retryJob`, `skipJob` and `escalateJob`.
- Produces `actionAvailability(item: { status: string; ticket_coverage: TicketCoverage }): Record<'retry' | 'skip' | 'escalate', { enabled: boolean; reasonKey: string | null }>`. It follows the spec §6.1.6 table:
  - retry is enabled for `failed` and `cancelled`.
  - skip is enabled for `queued` and `failed`.
  - escalate is enabled unless `ticket_coverage.human_takeover === true`.
- Produces `<TicketList>`, with:
  - Props: `{ items: TraceListItem[]; selectedJobId: string | null; loading: boolean; error: string; query: string; status: TraceStatusFilter; days: number | null }`.
  - Emits: `update:query`, `update:status`, `update:days`, `select(item)`, `refresh` and `retry`.
  - Rows, lines, third-line rules and time format as in spec §6.1.1.
- Produces `<TicketHeader :detail @changed/>`. It follows spec §6.1.2 and §6.1.6. The escalate confirmation text is: 「转人工后，Agent 不再答复这张工单。工单会加上 `human_requested` 标签，并通过飞书通知值班同事（同一张工单短时间内只通知一次）。客户不会收到自动回复。」 This replaces the spec's sentence, because the handoff loop has a cooldown.
- Produces `TicketsPage.vue`. It orchestrates the page:
  - Searching is debounced by 300 ms.
  - Stale list and detail responses are discarded, using a request counter per stream.
  - The first row is selected automatically.
  - J/↓ and K/↑ move the selection, except when focus is in an input or a dialog is open.
  - The filters persist to `zd_tickets_status` and `zd_tickets_days`, defaulting to `all` and `7`.
  - Selecting a ticket resets the selected key to `overview`.
  - After an action succeeds, the list is refreshed and the current detail reloaded, without moving the selection back.
  - Below 1024 px, it shows either the list or the detail, with `← 返回列表`.
  - Loading and error states follow spec §6.1.5. A failed detail load shows a red notice with 重试 in the tree and detail area, and leaves the list as it was.

- [ ] **Step 1: Write failing tests**
  - `ticket-actions.spec.ts`: a table test over every status in spec §5.5 and `human_takeover` true or false.
  - `TicketsPage.spec.ts`, using fake timers and `fakeApi`:
    - The first row is auto-selected and `getTrace(ticket_id, job_id)` is called.
    - Typing `ab` then `abc` within 300 ms triggers a single `getTraces({ query: 'abc', … })`.
    - **Stale detail:** click row A, then row B, and resolve B before A. The header shows B.
    - **Stale list:** resolve the query `a` after the query `ab`. The list shows the `ab` results.
    - The `days` select persists to localStorage, and a remount reads it back.
    - A skip 409 shows the spec §6.1.6 message, not the backend text.
    - A successful retry calls `getTraces` and `getTrace` again while keeping the selection.
    - The `J` key selects the next row and is ignored while the search input has focus.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Build the four-column tickets page`.

### Task 12: Model page

**Files:**
- Replace: `src/pages/ModelPage.vue`.
- Create: `src/components/SegmentedControl.vue`, `src/pages/ModelPage.spec.ts`.
- Modify: `src/i18n/model.ts`.

**Interfaces:**
- Consumes:
  - Task 2: `PageHeader`, `useUnsavedGuard`, `Notice` and `useToast`.
  - The model-settings client methods.
  - Logic to port from `git show origin/main:apps/admin-web/src/pages/HarnessPage.vue` (model section only) and its spec file.
- Produces `<SegmentedControl :options="{ value: string; label: string }[]" v-model="string | null"/>`.
- Produces the page as spec §6.2 describes, keeping every behaviour listed under "必须保留的现有逻辑".

- [ ] **Step 1: Write failing tests** in `ModelPage.spec.ts`:
  - Changing the model name after a detection hides the effort options and blocks saving, with the reason shown.
  - A successful 测试连接 triggers `detectReasoningLevels` once.
  - Saving sends no `api_key` when the field is empty, and sends `reasoning_effort: null` when no levels were found.
  - After saving, the key field is cleared and `getModelSettings` is called again.
  - The 保存 button is disabled until something changes.
  - The hint-priority order matches the spec. Port the old HarnessPage assertions that cover these.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Rebuild the model page`.

### Task 13: Skills page

**Files:**
- Replace: `src/pages/SkillsPage.vue`.
- Create: `src/pages/SkillsPage.spec.ts`.
- Modify: `src/i18n/skills.ts`.

**Interfaces:**
- Consumes:
  - Task 1: `getSkills`, `saveSkill(id, content, revision)`, `restoreSkill(id)` and `SkillItem`.
  - Task 2: `PageHeader`, `ConfirmDialog`, `Notice`, `useUnsavedGuard` and `useToast`.
- Produces the page as spec §6.3 describes:
  - Drafts are kept per skill id.
  - Saving replaces that item with the returned `SkillItem`.
  - A 400 shows the backend `detail` (already in Chinese) in a red notice. A 409 shows the spec message with 重新加载, which reloads only that skill.
  - The line-number gutter is a plain element synced to the textarea's scroll.

- [ ] **Step 1: Write failing tests** in `SkillsPage.spec.ts`:
  - Switching skills keeps the drafts, and the amber dot shows on the edited one.
  - Saving calls `saveSkill('core-casework', draft, 'rev-a')`.
  - An edited skill shows `已修改` and the restore button. Confirming the restore calls `restoreSkill` and the content updates.
  - `repo_changed_since_edit` shows the amber notice.
  - A 400 shows the detail text, and the draft is kept.
  - A 409 shows the conflict notice, and 重新加载 replaces only that skill's draft.
  - Leaving the page with any draft triggers `window.confirm`.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Rebuild the skills page with edits that take effect`.

### Task 14: Rules page

**Files:**
- Replace: `src/pages/RulesPage.vue`.
- Create: `src/components/KeywordInput.vue`, `src/components/KeywordInput.spec.ts`, `src/pages/RulesPage.spec.ts`.
- Modify: `src/i18n/rules.ts`.

**Interfaces:**
- Consumes:
  - Task 2: `useAdminConfig`, `PageHeader`, `Notice`, `useUnsavedGuard` and `useToast`.
- Produces `<KeywordInput v-model="string[]" :placeholder/>`. Enter adds the trimmed, non-empty, de-duplicated value; × removes it.
- Produces the page as spec §6.4 describes, including the corrected help texts. Saving sends the stored config with only the four fields replaced.

- [ ] **Step 1: Write failing tests**
  - `KeywordInput.spec.ts`: adding `' 人工 '` twice gives `['人工']`; × removes it.
  - `RulesPage.spec.ts`:
    - Saving sends a config whose `replyEnabled`, `footers`, `footerLocale`, `desiredState`, `rootModel` and the other non-rule fields equal the loaded ones.
    - Unchecking both statuses disables saving and shows the reason.
    - A 409 shows the notice and 重新加载 restores the server values.
    - **Shared revision:** edit a field (the page becomes dirty), call `useAdminConfig(api).setDesiredState('running')` from the test, then save. `saveConfig` receives the revision returned by the run/pause call, the draft value, and `desiredState: 'running'`.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Rebuild the rules page on the shared config`.

### Task 15: Tools page

**Files:**
- Replace: `src/pages/ToolsPage.vue`.
- Create: `src/lib/schema-params.ts`, `src/lib/schema-params.spec.ts`, `src/pages/ToolsPage.spec.ts`.
- Modify: `src/i18n/tools.ts`.

**Interfaces:**
- Consumes:
  - Task 1: `getMcpMesh` and `McpService`.
  - Task 2: `PageHeader` (actions slot), `CopyButton` and `Notice`.
- Produces `paramsFromSchema(schema: McpTool['inputSchema']): Array<{ name: string; type: string; required: boolean; description: string }>`. A missing type gives `''`.
- Produces the page as spec §6.5 describes. The tree reuses the `.tn` classes.

- [ ] **Step 1: Write failing tests**
  - `schema-params.spec.ts`: covers required versus optional parameters, a missing schema, and a missing type.
  - `ToolsPage.spec.ts`:
    - The first tool is selected by default.
    - The header reads `2 个服务全部在线`, or `1 个服务离线` when one is offline.
    - Selecting a service shows its type label and error notice.
    - When the fetch fails, the tree is cleared and 重试 calls `getMcpMesh` again.
- [ ] **Step 2: Run** `pnpm --filter @casework/admin-web test`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** test and build. Expected: PASS.
- [ ] **Step 5: Commit** with message `Rebuild the tools page as tree and detail`.

### Task 16: Preview data, docs, full verification

**Files:**
- Modify: `apps/admin-web/src/preview-api.ts`, `apps/admin-web/README.md`.

**Interfaces:**
- Consumes everything above.
- Produces preview data containing one run for each case in spec §8:
  - queued; running; failed with `error`; cancelled with `human_request`; human takeover with a pending coverage (`pending_age_seconds: 540`); `rounds: null`; with thinking; internal draft; `uncertain` delivery with a `delivery_id`.
- The preview `saveConfig` toggles `desiredState` and bumps the revision.
- The preview log lines include `ticket #<id>` lines for two tickets plus an ERROR and a WARN line.
- Preview skills include one `edited` skill and one with `repo_changed_since_edit`.

- [ ] **Step 1: Update** the preview data and the README page list.
- [ ] **Step 2: Run the full suite:**
  ```bash
  pnpm --filter @casework/admin-web test && pnpm --filter @casework/admin-web build
  pnpm --dir apps/pi-agent test && pnpm --dir apps/pi-agent build
  uv run pytest tests/unit -q && uv run ruff check apps/admin-api deploy tests
  ```
  Expected: all PASS.
- [ ] **Step 3: Visual check.**
  - Run `pnpm --filter @casework/admin-web dev` and open `http://localhost:5173/?preview`.
  - Screenshot each page with headless Chrome at 1440×900, light and dark, and compare against `docs/design/console-v3/shots/`.
  - Drag the sidebar once.
  - Check widths 1200, 1000 and 800.
  - Check that a 300-character unbroken customer message wraps inside its column.
  - Stop the dev server afterwards.
- [ ] **Step 4: Check for leftovers.**
  - `grep -rn "getControlMode\|getSafetySettings\|testFeishuWebhook" apps/admin-web/src --include=*.vue` returns nothing (the client methods stay, per spec §8).
  - `grep -rn "zd_sidebar_collapsed\|fonts.googleapis" apps/admin-web` returns nothing.
- [ ] **Step 5: Commit** with message `Fill the console preview data and update the admin-web README`.
