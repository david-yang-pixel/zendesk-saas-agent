---
name: dify-db-investigation
description: Use the read-only Dify database route to verify customer-specific workspace, run, plugin, billing, and credit state without turning remembered schema or policy into current fact.
---

# Dify Database Investigation

## Database boundaries

- Use the live read-only schema and query tools through OpenConnector `custom_mcp/dify-db`. Choose `prod`, `billing`, `plugin` or `knowledgefs` per call.
- Inspect unfamiliar tables with `db_gateway_schema` (`database`, `tables`). For large tables inspect indexes and use `explain: true` before execution. Keep SQL tenant-scoped. Pass `limit` and `offset` as tool arguments and follow `next_offset` with stable ordering. Omit `ticket_id`. See [Database routing](../dify-saas-support/references/database-routing.md) for query scope and KnowledgeFS data handling.
- Preserve the database name, identifiers, UTC time window, query purpose, and returned evidence in the internal trace. Do not expose SQL or private values to the customer.

## Common schema anchors

1. **prod database**:
   - Accounts: `accounts` (`id`, `email`, `name`)
   - Tenants: `tenants` (`id`, `name`)
   - Joins: `tenant_account_joins` (`account_id`, `tenant_id`, `role`)
   - Look up workspace/tenant by email:
     `SELECT a.id, a.email, taj.tenant_id, t.name FROM accounts a JOIN tenant_account_joins taj ON a.id = taj.account_id JOIN tenants t ON taj.tenant_id = t.id WHERE a.email = '...';`

2. **plugin database**:
   - Installed plugins: `plugin_installations` (`tenant_id`, `plugin_id`, `plugin_unique_identifier`, `runtime_type`, `source`, `created_at`, `updated_at`)
   - Query plugins installed in a workspace (ordered by recent updates):
     `SELECT plugin_id, plugin_unique_identifier, runtime_type, source, created_at, updated_at FROM plugin_installations WHERE tenant_id = '<tenant_id>' ORDER BY updated_at DESC, plugin_id` with gateway argument `limit: 10`.
   - Pay close attention to `updated_at`—if a plugin was updated right around the time the user started experiencing errors, inspect that plugin version.

3. **billing database**:
   - Subscriptions, payment records, and education promotions.
   - **Subscription settings**: `tenant_subscription_settings` (`tenant_id`, `plan`, `interval`, `expiration_date`, `stripe_subscription_id`)
     * Note: `plan = 'professional'` is identical for both regular paying subscribers and education discount users. You CANNOT distinguish an education discount workspace from a regular paid workspace using `tenant_subscription_settings` alone.
   - **Education Promotion Logs (Canonical Source of Truth)**: `education_promotion_logs` (`id`, `tenant_id`, `account_id`, `valid_starts_at`, `valid_ends_at`, `stripe_promo_id`, `role`)
     * Verifies whether an education promotion is actually applied to a specific workspace and its validity period:
       ```sql
       SELECT tenant_id, account_id, valid_starts_at, valid_ends_at, stripe_promo_id
       FROM education_promotion_logs
       WHERE tenant_id = '<tenant_id>'
         AND NOW() BETWEEN valid_starts_at AND valid_ends_at;
       ```
   - **Education Identities**: `education_identities` (`account_id`, `institution`, `school_role`, `discount_claimed`, `expired_at`)
     * Proves whether a user account passed education certification and claimed the discount.
     * Note: `education_identities` alone does NOT prove that a specific workspace is currently using the education discount; always cross-reference `education_promotion_logs` by `tenant_id`.
   - For education or other promotions, build the account/workspace entitlement and usage timeline from current records. Do not infer promotion application from the plan name alone.
   - Treat `COMMIT` as consumed usage evidence and `RESERVE` as provisional; do not double-count them.
   - Verify current policy through the relevant internal knowledge route before stating replenishment, refund, exception, or approval rules.
