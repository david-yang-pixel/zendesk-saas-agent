# Runtime Failure and Recovery Investigation

Read when the ticket reports a failing or slow request, workflow, dataset, plugin/model provider, intermittent 429/5xx, queue delay, regression, or an alleged fix. Start with the affected customer's execution path rather than broad searches.

## Standard route: one affected object

1. Establish the latest symptom, exact action and expected result, error text, UTC window, workspace, app/workflow/dataset, run/request/trace ID, installed plugin/provider version, and preview versus published path where relevant. Use the Worker-prepared conversation and attachments; read older Zendesk pages only when needed.
2. Reconstruct the entry-to-failure chain:
   - **`dify-signoz` precision log queries**:
     - Convert the customer's reported local incident timestamp to UTC.
     - Supply explicit `start` and `end` offsets around the reported incident. Use a relative window only for a recent event without an absolute time.
     - Combine user/workspace identifiers with status codes (`403`, `429`, `500`) or specific paths (`/api/v1/auth`, `/api/v1/workflows`) to isolate gateway or application errors.
   - **Cloudflare / Edge / Cloud Browser challenges**:
     - Inspect the available reads on `cloudflare_mcp / dify` for the affected zone. Use `docs` for general behavior. Apply the company-account and read-only restrictions in the OpenConnector routing Skill.
     - Correlate the request, time and edge result before attributing a challenge to a customer’s IP or browser.
     - If edge evidence is unavailable, check matching gateway telemetry, record what it covers and request the smallest missing identifier.
   - **`dify-db`**: Check persisted state (run records, tenant configurations, credentials).
3. Keep an internal evidence ledger for each material claim: causal role (`symptom`, `failing boundary`, `trigger`, `root cause`, `contributor`, `recovery event`, or `current state`), confidence, object/path/version, time window, source, exact observation, and alternative explanation. A confirmed failing boundary is not automatically a confirmed root cause.

## Deep route: intermittent, slow, shared, or changing symptom

- Anchor one matching customer failure first. Then compare the same signal across nearby runs, deployments, and tenants with a comparable baseline before saying “platform-wide.” Counts and correlation establish scope, not cause.
- For latency and timeouts, trace the slow hop first; then check the matching service's logs and capacity/dependency metrics. For asynchronous paths, connect producer and consumer with a message/task/trace identifier and timestamps.
- For a plugin/provider issue, verify the workspace-installed version, relevant daemon/connector logs, downstream provider boundary, and aligned source. Do not generalize one installed plugin's behavior to all Dify users.
- Use Cloudflare reads only when edge/CDN/WAF/Worker evidence is implicated. Use GitHub, Linear, or Feishu engineering discussion only to investigate a plausible fix; distinguish proposal, merged PR, release, relevant deployment, and customer-path recovery.
- Sanitized Notion experience can suggest a next check after an independent live pass; it cannot prove this ticket's current cause or recovery.
- An empty search is not proof of absence until service/deployment, identifier, UTC conversion, field, signal freshness, and retention are checked. Narrow first; widen only to resolve a material uncertainty.

## Plugin process logs, cluster state and deployed source

Use these routes only when the Worker exposes the relevant read tool and the ticket needs that evidence.

- **Plugin Lambda failures.** Anchor a failing node execution or trace to the workspace, plugin version and absolute incident time. On `dify-db`, use `plugin_lambda_logs` with `tenant_id` and `plugin_id` for a current installation. After an upgrade or reinstall, resolve the incident version and checksum in the `plugin` database and pass its full `function_name`. Supply an offset-bearing `start_time` and `end_time` and a small `limit`. Check the returned window. Functions are shared across workspaces. Match the RequestId or independently anchored invocation before attributing an error to the customer. A Lambda REPORT line gives resource usage only. For an absence claim, continue `next_token` using the returned absolute window until `complete: true`. Keep raw log lines in the trace only.
- **Current Pod or Deployment state.** On `dify-db`, use `kube_read` with `cluster: "prod"` and read-only `args` in the `dify-plugin` namespace. Discover the Deployment name, then inspect its image, replicas and relevant Pods. Timestamp the snapshot. For recent logs scope by Pod and bound `--since` and `--tail`. Deployment logs may cover just one replica. Use SigNoz for historical or cross-Pod evidence. Record denied, truncated or timed-out reads as coverage gaps.
- **Version-specific source.** Identify the service that executed the failing hop, using `list_runtime_deployments` if needed. Call `dify-source`’s `source_runtime_ref` with the repo and that deployment, then use the resolved ref/commit for the source read. Verify the returned deployment and any warning. Workers and API replicas can run different builds. Label `signoz` as observed and `gitops` as declared. If the incident-time version cannot be established, record the gap and continue with matching traces or records. A default branch or current image cannot establish the historical execution path.

## Recovery and stop gate

For each feasible customer-safe action, identify prerequisites, the failing mechanism it might address, expected result, validation path, observed result, and reversibility/data risk. Classify the evidence as `code-derived`, `isolated reproduction`, `matching customer-path`, or `current recovery confirmed`. Do not recommend destructive changes, credential rotation, downgrade, or data deletion from a hypothesis alone.

Stop when the material causal and current-state claims are supported, or when the exact remaining unavailable/owner-only hop is identified with object, UTC window, known facts, and a precise request for that evidence. Do not keep calling unrelated tools to fill time; do not claim recovery from an HTTP 200, a merged PR, a deployment, or another tenant's success.
