# Billing, Education, Credits, and Quota

Read when the customer asks about discounts, entitlements, quota, payments, invoices, credit balances or refreshes.

## Dify for Education

Use the [Cloud subscription page](https://docs.dify.ai/en/cloud/use-dify/workspace/subscription-management#dify-for-education) to locate the current terms. Read the applicable section through `dify-docs` during this investigation. Check the plan interval, renewal rules, credit allowance and refill terms that matter to the question. If recommending a model provider configuration, read the applicable Cloud instructions too.

For workspace entitlement, `plan = 'professional'` alone is insufficient. Match the tenant and effective dates in `billing.education_promotion_logs`. Use `education_identities` for account verification. Check actual grants, consumption and reload records for a balance or refresh claim. If the published rule and records conflict, investigate possible exceptions and keep the discrepancy explicit.

## Establish the account and the two time frames

1. Identify the requester, exact workspace/tenant, reported error or missing refresh time (with timezone), and the current time. Do not assume an email belongs to only one workspace or that the ticket's label is the effective billing identity. If the requester owns several workspaces and the question does not say which, check them all and answer for the one that matches the question, rather than asking the customer first.
2. Separate the customer's policy question from their account question. Read the applicable current terms before stating the policy. For other discounts, promotions, or policies, read [Evidence search](evidence-search.md) for the canonical knowledge-base entry and current public guidance. Treat chats and older tickets as leads rather than policy.
3. Read [Database routing](database-routing.md) before customer-specific SQL. Through read-only `dify-db`, inspect the matching `billing` subscription/education/promotion and credit-usage records plus the relevant `prod` workspace records. Check unfamiliar tables with `db_gateway_schema`. Distinguish one-time grants, recurring allowances, purchased balances, reserved credits, consumption, expiration, and plan discounts; compare dated records rather than adding unlike balances together.

## If the customer saw a block or non-refresh

Reconstruct the relevant chain only as far as the claim requires:

```text
payment/invoice -> billing event -> subscription/plan state -> allowance or quota refresh -> runtime check/reservation -> customer error or successful use
```

- For a numeric credit claim, compare the matching `billing.tenant_feature_usages` quota/usage with successful `COMMIT` consumption (and applicable refunds) in `billing.quota_usage_histories`; do not double-count `RESERVE`. A `prod.tenant_credit_pools` row or grant log alone is not a remaining-balance check.
- Correlate payment or subscription transitions, refresh/webhook timing, credit grants and consumption, and the affected run/API error with absolute timestamps. Search `dify-signoz` narrowly by workspace, app/run/request, exact error, and UTC window if runtime rejection matters.
- If Stripe, cache/runtime quota, reservation, or an owner-only billing hop is unavailable through authorized reads, name that hop in the internal note. Do not replace it with a guessed explanation or a neighboring tenant's history.
- For a reported fix, require a matching post-change customer-path success before saying “resolved.” A DB update, successful webhook, or HTTP 200 alone is insufficient.

## Invoices, receipts, and billing-address corrections

- Check the [Cloud subscription page](https://docs.dify.ai/en/cloud/use-dify/workspace/subscription-management) via `dify-docs` for current self-service billing-portal steps (such as updating billing details/address for future invoices or downloading invoices/receipts).
- Confirm the matching workspace and subscription/Stripe billing status narrowly in `dify-db` (`prod`: `accounts` → `tenant_account_joins` → `tenants`; `billing`: `tenant_subscription_settings`, `tenant_stripe_status`). Do not spend extra rounds scanning unrelated credit/usage or runtime tables when the request is only about an invoice or billing address.
- If the customer asks to edit or reissue a **finalized/paid invoice** and official docs do not provide a self-service correction path, share any verified self-service steps for future invoices and state clearly that modifying or reissuing a finalized invoice requires human billing support (request only genuinely missing details, without promising the outcome).

## Reply gate

Lead with the answer: which plan the workspace is on, what that plan grants, and why the customer sees what they see. State the policy verified in this run and the matching account records plainly; cite the public documentation link, never internal policy links, raw SQL, or payment IDs.
Only a genuine contradiction needs a qualification: for example the customer reports zero credits while the usage counter shows a balance. Then state what the records show and the one check still needed. If a billing correction, refund, or manual credit grant is required, identify the specific action that requires human support; do not promise the outcome.
