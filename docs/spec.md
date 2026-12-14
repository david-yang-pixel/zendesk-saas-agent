# Spec: Zendesk SaaS Agent (ZD Agent)

This document describes the system as it runs in production. The original
Greenfield design (a Python Harness that launched one Docker sandbox per run)
was replaced by `apps/pi-agent` and has been removed from the repository; see
Git history before this revision for that design.

## Objective

Answer Dify Cloud (SaaS) Zendesk tickets automatically and safely:

1. Ingress receives signed Zendesk webhooks and applies deterministic admission
   rules. A matching event queues only the `ticket_id`.
2. Pi Agent claims the job, rereads the ticket, investigates through read-only
   OpenConnector tools guided by on-demand Skills, and drafts a reply.
3. Deterministic guards decide whether the draft may be delivered. A customer
   job is answered publicly through the Zendesk Browser Relay; an operator
   mention produces an internal-note draft that is never sent to the customer.
4. Every run is recorded for the Admin console and optional log export.

## Architecture

```text
Zendesk webhooks
  │ /webhook/zendesk, /webhook/zendesk-messaging, /webhook/zendesk-ticket-events
  ▼
ingress (FastAPI) ── admission rules ──► PostgreSQL: events, case_jobs, ticket_states
                                              │ lease + heartbeat
                                              ▼
                                         pi-agent (Node/TypeScript worker)
                                           ├─ tools: OpenConnector MCP (read-only)
                                           ├─ skills: skills/*/SKILL.md (on demand)
                                           ├─ public reply  ─► Zendesk Browser Relay
                                           ├─ mention draft ─► Zendesk internal note
                                           └─ alerts        ─► Feishu bot (optional)
                                              │
                                              ▼
                                         run_records ◄── admin-api (FastAPI) + admin-web (Vue 3)
                                              └────────► log-sync (optional export)
```

| Component | Source | Image | Role |
| --- | --- | --- | --- |
| Ingress | `apps/ingress` | `casework-ingress` | Webhook verification, normalization, admission, `human` cancellation |
| Pi Agent | `apps/pi-agent` | `casework-pi-agent` | Queue consumer, investigation, guards, delivery, alerts |
| Admin | `apps/admin-api`, `apps/admin-web` | `casework-admin` | Console, model settings, run traces, migrations job, log-sync job |
| Shared Python | `packages/contracts`, `packages/persistence` | (in Python images) | Pydantic contracts, SQLAlchemy models and repositories |
| Skills | `skills/` | (copied into Pi Agent) | Investigation procedures and provider routing |
| Migrations | `migrations/` | (run from Admin image) | Alembic schema history |

## Ingress admission

- `/webhook/zendesk` and `/webhook/zendesk-messaging` accept customer events,
  verified with the Zendesk webhook signature and
  `ZENDESK_MESSAGING_WEBHOOK_SECRET`.
- `/webhook/zendesk-ticket-events` accepts `ticket.comment_added` events signed
  with its own `ZENDESK_TICKET_EVENTS_WEBHOOK_SECRET`. Only a private staff
  comment that mentions the operator trigger (for example `@agent`) is
  admitted, as a mention job. Comments that start with the Agent's internal
  draft marker are ignored. See `deploy/TICKET_EVENTS_WEBHOOK.md`.
- Processing rules (`processing_rules.py`) are pure: the configured SaaS tag
  and assignee, `new`/`open` status, and a public customer-origin message are
  required. A standalone handoff command (`human`, `人工`, or `真人`) on the
  first nonempty line records a takeover in `ticket_states` and cancels active
  work. Subsequent lines stay with the request for the support engineer.
- Admission deduplicates webhook events in PostgreSQL and makes accepted messages
  immediately available to the worker. Pi reads the customer's submitted form
  fields along with the public conversation. It investigates an identifiable
  request or invites the customer to describe the issue. There is one queued customer job per
  ticket. Operator mentions retain their own instructions and queue entries.
  A paused runtime rejects new work with `agent_paused`.

## Job processing (Pi Agent)

The worker polls `case_jobs` with `CASEWORK_WORKER_CONCURRENCY` slots
(default 2). A claim takes a 180-second lease renewed every 60 seconds. Expired
running jobs are reclaimed for up to 3 attempts.

Per job:

1. **Pre-run guards** (customer jobs only; mention jobs bypass them): skip if
   the ticket was already handed to a human, if the latest message has already
   been answered, or if the conversation contains a request for a human. A
   takeover is persisted and announced to the Feishu bot. A ticket assigned to
   an individual (other than an automation account) or no longer `new`/`open`
   is cancelled without a reply. Every admitted unanswered message must be
   visible in history before it is answered; a later visible message is not
   enough. The worker keeps the job queued until history catches up. If the
   assignee or status is unavailable at the final check, it retries that read
   before public delivery.
   A verified private staff mention establishes a new handoff boundary. The
   worker compares requests with the time and cursor of that note on each read.
   Zendesk roles identify customers and staff. `CASEWORK_AUTOMATION_AUTHOR_IDS`
   optionally lists comma-separated account IDs dedicated to automation.
2. **Context**: read the full ticket conversation and attachments through
   OpenConnector's Zendesk connection. The prompt shows the first two and the
   latest 23 public messages within 36k characters; corrections, error codes,
   attempted steps and attachment references from the messages left out are
   kept verbatim, with author and time, in a bounded key-facts block. Attachments are passed to the model as
   native image/file inputs. For a mention job the operator's note is injected
   as the instruction and the draft must be in English.
3. **Model**: the model, base URL and API key come only from
   `system_settings.model_config`, saved on the Admin 模型配置 page. There is
   no built-in default: if any of them is missing the job fails with an alert
   instead of running a different model.
   The page's interface type sets the protocol: an OpenAI-compatible endpoint
   through the Responses API (the default, and what any other saved
   `provider` value means), or Anthropic through the Messages API. Reasoning
   levels are detected per model: on the Responses API by probing each
   `reasoning.effort`, on Anthropic from the Models API capabilities. Anthropic
   requests use adaptive thinking with the chosen effort, drop thinking blocks
   that context compaction invalidated instead of failing, and, when the model
   publishes fallback models, retry a policy decline on Anthropic's
   recommended one. Anthropic receives PDF and text attachments as documents;
   it cannot read Word, PowerPoint or Excel files natively, so the tool result
   reports them as an evidence gap. A saved API key is reused only for the
   interface type and host it was saved for.
   A model HTTP 402, or Anthropic's low-credit 400, pauses claims for the active endpoint for five minutes. The
   worker retains pending work and issues one alert per cooldown window. Each
   resumed job reloads its conversation and checks for a human response.
   Alerts include consecutive quota windows and the age of the oldest queued
   unanswered ticket. A successful model request resets its window count.
   Each model turn has a 60-second stream idle limit and a 180-second total
   limit. Tool execution is timed separately. On the first attempt a timeout
   releases the lease for immediate retry with fresh history and the last
   completed checkpoint. A repeated timeout uses the job failure alert.
4. **Investigation**: the agent loop (`@earendil-works/pi-coding-agent`) uses
   only tools discovered live from OpenConnector whose operation type is
   `read`. Gmail and every mutation are excluded. The `dify-saas-support`
   Skill, read on every run, is part of the system prompt; its references and
   the other Skills are loaded on demand through a read tool. The worker keeps
   the full read-only tool directory warm (loaded concurrently at startup,
   refreshed every 4 minutes, last good copy kept on failure) and puts a
   bounded summary of it in the system prompt, so the model can skip
   connection and catalog discovery; a cold directory is simply omitted.
   `investigation_check` records the material questions, sources and
   observation IDs; the plan may share a turn with the first reads. The
   runtime allows at most two continuation reviews before returning qualified
   partial findings.
   Within one investigation, successful discovery calls with identical inputs
   reuse their results. Business reads and execution permission checks stay live.
   **Checkpoints**: after each complete turn (all tool results in; never an
   aborted or half turn) a public job stores a bounded digest of its evidence
   checks, observed reads and short sanitized excerpts in
   `investigation_checkpoints`, one row per ticket generation. Only the
   current lease holder of a non-mention job writes, and a later attempt or
   turn replaces an earlier one. The next public job on that generation (after
   a restart, a lease reclaim or a new customer message) reads the latest
   Zendesk history as usual and continues from the digest: when it resumes the
   same messages, account and runtime records return to pending for a fresh
   read; for new messages only reviewed documents stay citable and the rest
   are leads. The digest holds no model thinking, drafts, attachment bytes or
   credentials, and is not used after a takeover, a resume note, a generation
   change or seven days. Operator mentions neither read nor write it.
   **Compaction**: Pi compacts a session only near its context budget
   (by default a 128k window, 16k reserve and 20k recent tokens retained). The summary
   comes from run state through the `session_before_compact` hook, without a
   model request: customer input of the run verbatim, history key facts,
   error codes, attachments, evidence checks with sources and excerpts, and
   open gaps. If it cannot be built, Pi's own compaction (one summary
   request) is the fallback; a failed compaction keeps the full context.
5. **Reply review gate**: the model must return `=== INTERNAL NOTE ===` and
   `=== CUSTOMER REPLY ===` with a JSON review decision.
   `validateReplyReview` blocks delivery when the review fails, or when a
   `verified` claim has no successful business evidence. The internal note
   stays in run telemetry and is never written to Zendesk.
6. **Footer**: the worker adds the customer footer in English, Spanish,
   Japanese or Chinese and uses the same language for a handoff acknowledgement.
7. **In-flight monitor**. Every 5 seconds a customer job checks for human
   takeover, then loads message coverage. With no unseen messages, it checks
   ticket metadata for assignment, eligibility and changes since the last read.
   Unseen messages or a changed ticket timestamp trigger a full conversation
   read. Takeover, a human request, assignment to a person or an ineligible
   status aborts the run. If a check is still running, the next tick is skipped.
   A new readable customer message is steered into the same Pi
   session (`session.steer`), keeping the investigation; it reaches the model
   after the current tool calls. A message counts as read only when it entered
   the model context, and a draft records exactly the messages it saw. Reply
   language follows the latest consumed message. If shutdown interrupts the
   investigation before the monitor records a stop reason, the worker uses
   existing message coverage to check for a successor without rereading Zendesk.
   It then records the run as `cancelled` with reason `processing_interrupted`.
   After restart, the successor runs the usual preflight checks, including the
   check for a human request received during shutdown.
8. **Final check** (inside the live session, before a draft may leave it):
   check for takeover and reread the ticket if automation is still active.
   The agent returns the final decision with its result. Only `deliver` carries
   the message cursors and coverage sequence used to request a delivery permit.
   A `revise` decision feeds unread messages into the session for another draft
   and review, up to three revisions. A `stop` decision gives the worker the
   reason to withhold the reply. A monitor stop after review and before dispatch
   uses the same stop handling. A human request triggers handoff, and assignment
   or ineligible status preserves the available draft in the run record.
   When revisions run out, the worker records newly observed messages with
   known identifiers.
   Before ending an interrupted or already-answered job, or one that exhausted
   its revisions, the worker calls `ensureSuccessor` to check for unanswered
   messages under the ticket lock for the current claim. If any remain, it
   delays an existing queued customer job until at least 10 seconds from now,
   or queues a job for 10 seconds from now if no other customer job is active.
   A takeover or lost
   lease stops this work. A queue error fails the job and sends the standard
   failure alert.
9. **Delivery**:
   - For a customer job, the worker locks the ticket, checks takeover, lease,
     message coverage and existing deliveries, and writes a `pending` permit
     in one transaction. The permit stores the reply and cursors under a stable
     delivery ID, including when the job reuses an old `reserved` permit.
     After commit, the worker abandons the permit if the job has been aborted.
     Otherwise it calls Browser Relay `/send`. A permit superseded by an abort
     ends like any other abort: by the monitor's stop reason, or as
     `processing_interrupted` with a successor check after a shutdown.
     The ticket remains available for ingress and takeover during the network call.
     The permit is refused while any known unanswered message is missing from
     the draft. If the conversation or its coverage changed, the worker records
     the identified messages it observed and checks for a successor before
     ending the job. A matching receipt commits coverage for the exact messages
     read and applies the same successor rules under the same ticket lock, even
     if the sending worker's lease has ended. To reconcile an interrupted public send,
     the worker checks Zendesk for the opaque marker on a public
     staff message. Newer customer messages retain their pending state.
     An uncertain outcome pauses automated public replies for that ticket
     and alerts support. Reconciliation reads history without resending.
   - Mention job: an idempotent internal note through the Zendesk API, marked
     `[DIFY_AI_AGENT_DRAFT:<job_id>]` and recorded in
     `internal_draft_deliveries`.
10. **Outcome**. Every job the worker ends writes a row in `run_records` with
    its terminal status and any available trace, rounds, tokens, tool calls
    and delivery result. This write is best-effort: if it fails, the error is
    logged and the job still ends with its own status. For a confirmed or uncertain public send, the delivery
    transaction stores the outcome and the worker adds the trace afterward.
    Jobs that exhaust their lease attempts or are cancelled during a model
    quota pause get a minimal record with the status
    and reason in the same transaction. A deferred job gets its record when it ends.
    The worker records `human_takeover` for an existing handoff and `human_request`
    when it detects a customer's request for a person. Feishu handoff alerts
    explain the reason in Chinese. When an exception fails a job, the worker
    records the exception message.

`FEISHU_WEBHOOK_URL` is optional. When it is unset, alerts are disabled and
the worker logs a warning at startup.
After 15 minutes waiting for conversation history, assignment or ticket status, the worker logs the
ticket and notifies Feishu when configured. Successful reminders are spaced
an hour apart. An unsuccessful notification becomes eligible after two minutes.

## Persistence

PostgreSQL is the queue and the source of truth. Alembic owns these tables:
`events`, `ticket_states`, `config_revisions`, `config_head`, `case_jobs`,
`outbox_messages`, `run_records`, `run_events`, `run_log_exports`,
`internal_draft_deliveries`, `human_handoffs`, `model_endpoint_cooldowns`,
`public_deliveries` and `investigation_checkpoints`.

`system_settings` (model, mode and safety settings written by Admin) is read
and written by `admin-api` and `pi-agent`, but no migration creates it.

The retired `run_events` and `outbox_messages` tables are scheduled for removal in a later migration. Historical delivery traces still read the outbox. The retired `run_records` fields `todo_*`, `subagents`, `subagent_tasks`, `evidence_*`, `context_checkpoint`, `sandbox_lifecycle` and `telemetry_version` are also scheduled for removal. Ingress continues writing the required `case_jobs` fields `model_digest`, `skill_digest`, `tool_digest`, `root_model_config_id` and `child_model_config_ids` until their planned removal.

## Admin console

`admin-api` serves the built `admin-web` from its own image together with
the `/api` routes for run traces (`/api/traces`, with retry, skip and escalate
controls), model settings and connection tests, operating mode, safety settings
and Feishu tests, the live MCP tool catalog, Skills, and live logs. Authentication uses the mounted admin
auth file and an internal token used by deployment scripts.
Run details show known reason codes in the console's selected language
(Chinese or English), display unknown reasons verbatim and omit empty reasons.
For historical runs with only outbox delivery data, the trace shows the
recorded delivery status without a duration.
`GET /api/deliveries/{delivery_id}` returns the current public delivery status.
For an uncertain send, open its Zendesk conversation and handle the customer
messages there. In the run detail, record the public message ID under **Record
staff resolution**. This keeps the ticket under human control, records the
operator's attestation and leaves the original AI send unconfirmed.

## Deployment

- CI (`.github/workflows/docker-image.yml`) runs Ruff, Pyright, pytest, and the
  Admin and Pi Agent test/build. On `main` it pushes the `ingress`, `admin` and
  `pi-agent` images and deploys them by digest.
- `deploy/deploy-production.sh` pulls the digest-pinned bundle before stopping
  services. For an existing Greenfield release it fences new PostgreSQL job
  and handoff claims, stops ingress and Admin writes, and waits for active
  jobs and handoffs to finish before signaling the worker. It runs migrations
  with the old worker stopped, starts the new bundle, checks readiness, and
  records `release.env` and `previous-release.env`.
- `deploy/rollback-production.sh` uses the same drain and restores the images
  recorded in `previous-release.env` against the applied schema. Before
  stopping services, it compares the pinned images' required schema heads
  with the live Alembic revision. A mismatch requires a compatible bundle.
  Rollback requires `CASEWORK_RELEASE_QUEUE_LAYOUT=operator_mentions` in the
  previous release file. A missing or unsupported layout stops rollback before
  services stop. Unresolved public deliveries and an unverifiable journal
  also block rollback. Forward deployment restores queued mention classification
  and drops the compatibility index if an earlier rollback left it behind.
- The drain defaults to 300 seconds. Set `CASEWORK_DEPLOY_DRAIN_TIMEOUT` on
  the host to a value from 1 to 600 seconds for a manual run. A drain timeout
  or failed rollback check resumes the previously running containers and
  releases the fence installed by that attempt. An interrupted release change
  can leave the database fence in place. Rerun deployment or the guarded
  rollback after correcting the failure. Investigate stale active rows using
  the worker logs and delivery evidence before attempting recovery.
- After a successful deploy, CI tags the deployed commit
  `deploy-YYYY-MM-DD-<short sha>` (Beijing date). The tag job is the only
  job with repository write access.
- `deploy/compose.release.yaml` requires digest-pinned images. Production
  migrations run explicitly through the deployment entrypoint. Every container
  runs the code baked into its image.
- Secrets are never committed. Settings have exactly two homes:
  - **GitHub `production` environment**: every deployment setting and secret
    (OpenConnector token, Zendesk account and webhook secrets, Browser Relay
    key, Feishu URL, log export). The workflow exports them to
    `prepare_runtime.py`. A rollback runs without GitHub and reuses the values
    the previous deployment saved in `runtime.env` / `credentials.env`.
  - **Admin console**: everything changed at run time, including the model,
    its endpoint and API key, operating mode and safety rules.
  `runtime.env` and `credentials.env` are generated; never edit them by hand.

## Boundaries

### Always

- Keep investigation read-only through OpenConnector. Recheck each tool's
  live `read` classification before calling it.
- Keep `human` detection, guards, footers and delivery in code, not in prompts.
- Refresh the ticket before any public reply. Drop stale drafts.
- Deploy only digest-pinned images.

### Ask first

- Add a new write path to Zendesk or any other system.
- Add a durable dependency (Redis, Kubernetes, another database).
- Change admission rules, delivery guards or the production deployment flow.

### Never

- Send a public reply from an operator mention.
- Write the internal investigation note to a Zendesk comment.
- Commit credentials, webhook URLs or tokens.
- Persist hidden model reasoning.

## Testing

- Python: `uv run pytest -q` covers ingress rules and webhooks, persistence
  (integration tests need Docker for Testcontainers), admin API, contracts and
  deployment scripts. `uv run ruff check .` and `uv run pyright` must pass.
- Pi Agent: `pnpm --filter pi-agent test` (Vitest) and `pnpm --filter pi-agent build`.
- Admin web: `pnpm --dir apps/admin-web test` and `build`.
- Read-only investigation evaluation: `pnpm --dir apps/pi-agent eval:investigation`
  (uses the real model and OpenConnector and consumes quota; see README).
