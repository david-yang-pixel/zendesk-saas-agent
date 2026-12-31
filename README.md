# ZD Agent (Zendesk SaaS Agent)

Event-driven Zendesk AI Agent for Dify Cloud support.
Provides automated ticket analysis, read-only multi-source evidence investigation, and customer reply generation.
See [docs/spec.md](docs/spec.md) for the end-to-end design.

## Architecture & Services

The project is structured as a modern Polyglot Monorepo:

### Applications (`apps/`)
- `apps/ingress`: Zendesk webhook ingestion and deterministic triage / admission rules (FastAPI / Python).
- `apps/pi-agent`: AI casework reasoning engine worker (TypeScript / Node.js).
- `apps/admin-api`: Management & observability API, MCP service mesh probe (FastAPI / Python).
- `apps/admin-web`: Management console UI with live trace player & MCP mesh monitor (Vue 3 / Vite).

### Shared Packages (`packages/`)
- `packages/contracts`: Versioned schemas and JSON message contracts across all services.
- `packages/persistence`: PostgreSQL SQLAlchemy models and repository layer.

### Skills (`skills/`)
- Agent persona definitions, OpenConnector routing, and specialized investigation instructions (`core-casework`, `openconnector-routing`, `dify-saas-support`, `dify-db-investigation`, `app-run-investigation`).

## Development

```bash
# Python services & test suite
uv sync --dev
uv run pytest -q
uv run ruff check .

# Frontend & Node services (pnpm workspace)
corepack enable
pnpm install
pnpm --dir apps/admin-web test
pnpm --dir apps/admin-web build
pnpm --filter pi-agent test
pnpm --dir apps/pi-agent build

# Local stack: export OPENCONNECTOR_RUNTIME_TOKEN first, then set the model on the Admin 模型配置 page.
docker compose -f deploy/compose.yaml up --build
```

### Running the Worker directly

Export all eight required settings or put them in `apps/pi-agent/.env` when running the commands below.

| Service | Required settings |
| --- | --- |
| PostgreSQL | `DATABASE_URL` |
| OpenConnector | `CASEWORK_OPENCONNECTOR_MCP_URL`, `CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME` |
| Browser Relay | `CASEWORK_BROWSER_RELAY_URL`, `CASEWORK_BROWSER_RELAY_API_KEY` |
| Zendesk | `ZENDESK_BASE_URL`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN` |

The Worker fills unset environment variables from the working directory's `.env`, then loads overrides from `/app/credentials.env` if present. Quote any value that contains `#`; unquoted, the rest of the line is read as a comment. Startup lists every missing required setting and exits with status 1.

```bash
pnpm --dir apps/pi-agent build
pnpm --dir apps/pi-agent start
```

### Read-only investigation evaluation

After building Pi Agent, run `pnpm --dir apps/pi-agent eval:investigation education`
(or `product` / `bug`) with the runtime's existing mounted credentials and model
configuration. This uses the real model and allowed read-only OpenConnector tools,
so it consumes API quota. The education scenario only reads the approved test ticket
`#3726`; product and bug scenarios use independent questions. The script does not
load the Worker, enqueue jobs, send replies/notes, or sync evaluation runs.

Output is metadata only: executed actions, reviewed evidence phases, failures,
duration and acceptance. Passing requires an English unsent draft, actual relevant
body reads, and no pending evidence reviews. Explicit unresolved evidence is allowed;
it is not a verified fact. A pass tests retrieval behavior, not the semantic truth of
every conclusion or parity with a human investigator. Use the recorded failures and
latency to decide whether a change is ready for production.

## Production & Deployment (`deploy/`)

- **Release Orchestration**: Production runs via `deploy/compose.release.yaml`, managing PostgreSQL, Ingress, Pi-Agent, and Admin. CI deploys the three application images by digest; Compose refuses to start without them, and every container runs the code baked into its image. `deploy/rollback-production.sh` restores the images recorded in `previous-release.env` only if that file declares `CASEWORK_RELEASE_QUEUE_LAYOUT=operator_mentions` and the target schema heads match the live database.
- **Deploy Tags**: Every successful production deploy tags its commit `deploy-YYYY-MM-DD-<short sha>` (Beijing date), so `git checkout deploy-2026-10-03-7bd1bc4` shows exactly what ran. Tags are not moved or reused.
- **Worker Reasoning**: `apps/pi-agent` operates as the primary concurrency worker, consuming admissions from PostgreSQL, executing tool calls via the MCP Mesh, and delivering replies through the Zendesk Browser Relay.
- **Tool Boundary**: OpenConnector is the sole read-only investigation gateway (including Zendesk, Dify DB, SigNoz, source, docs, GitHub MCP, and approved native providers). Zendesk Browser Relay is the separate and only public-reply write path; Gmail is excluded.
- **Zero-Secret Boundary**: Production credentials are mounted at `/app/credentials.env` in the Worker and `/run/casework-credentials/credentials.env` in Admin and never committed to the repository. The Admin console allows hot-updating model endpoints and tokens without container rebuilds.
- **Configuration**: Deployment settings and secrets live only in the GitHub `production` environment (variables `ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`, `CASEWORK_OPENCONNECTOR_MCP_URL`, `CASEWORK_LOG_SYNC_ENABLED`, `CASEWORK_REUSE_TOOL_CONFIG`, `HC_CLIENT_URL`; secrets `OPENCONNECTOR_RUNTIME_TOKEN`, `ZENDESK_API_TOKEN`, `ZENDESK_MESSAGING_WEBHOOK_SECRET`, `ZENDESK_BROWSER_RELAY_API_KEY`, `ZENDESK_TICKET_EVENTS_WEBHOOK_SECRET`, `FEISHU_WEBHOOK_URL`, `HC_CLIENT_API_KEY`). The model, its endpoint and API key are set only on the Admin 模型配置 page; there is no default model in code. `runtime.env` and `credentials.env` on the server are generated, and a rollback reuses them.
- **Feishu Alerts**: Human-takeover and failure alerts go to the Feishu bot in `FEISHU_WEBHOOK_URL`. Alerts are disabled when it is unset. A failed customer run sends no failure alert while another customer job for the ticket is queued or running, because that job answers the same messages and alerts if it fails too.
- **Webhook Signatures**: Every Ingress webhook verifies the Zendesk HMAC signature. The legacy `/webhook/zendesk` route uses `ZENDESK_CLASSIC_WEBHOOK_SECRET`; while that is unset, the route rejects every request with 401.
- **Human Handoff**: When a customer puts `human`, `人工` or `真人` on the first nonempty line of a reply, Ingress preserves any following details for support, cancels the AI run and records a `human_handoffs` row in the same transaction. When the worker detects a request phrased as a sentence (for example "I want to talk to a human" or 请帮我转人工客服), it locks the ticket and records the row itself; a request found only in older, already-answered messages is alerted and tagged but not acknowledged. The Pi Agent worker then tags the ticket `human_requested` (override with `CASEWORK_HUMAN_HANDOFF_TAG`) through the Zendesk API, sends a Feishu alert, and, for the first request of a takeover only, replies to the customer through Browser Relay in their language: inside support hours (01:00–10:00 UTC, Monday–Friday, which is the New York Sunday–Thursday night shift in the footer) that a human will be with them shortly; outside them that a human will review the issue first thing during support hours. Tagging is retried up to five times. The acknowledgement asks Browser Relay to skip its "reply human" footer (`append_footer: false`; a relay without that option ignores it and still appends the footer). The customer reply is sent at most once and never retried; a failed or interrupted reply raises a Feishu alert with the draft instead. An operator `@agent` mention ends the takeover, so a later `human` is acknowledged again. Asking who is answering ("Are you a human?", 是人工吗) or sending only "support", 客服 or 有人在吗 is not a request: the AI says it is an AI assistant, and its footer explains how to reach a person. Public holidays are not taken into account.

`prepare_runtime.py` stores `OPENCONNECTOR_RUNTIME_TOKEN` as `CASEWORK_CREDENTIAL_OPENCONNECTOR_RUNTIME` and removes legacy per-MCP credentials from the mounted Pi Agent credential file. Configure the OpenConnector token and every granted connection as read-only. Grant the `default` connection for `zendesk_mcp` with read access to `get_ticket` and `get_ticket_conversation_log`. Investigation uses standalone `dify_db`, `dify_docs`, `dify_signoz`, `dify_source` and `github_mcp` actions on their `default` connections. The Worker checks each action's live read classification before execution.
