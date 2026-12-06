# Security and privacy

Report vulnerabilities privately using [GitHub private vulnerability reporting](https://github.com/dbauszus-glx/headless-newsletter/security) if enabled. Otherwise request a private contact from the maintainers before sharing technical details. Keep personal data and secrets out of public reports.

- Generate high-entropy API credentials, store only their hashes, and enforce scope, expiry and revocation for each privileged call. Use separate identities for operators, automation and agents. Audit credential lifecycle, privileged changes and delivery decisions through an append-only event log. The runtime role must have no update or delete access to audit rows.
- Confirm subscriptions with a random, hashed, expiring, single-use token. Redeem it and record consent in one transaction. Use a confirmation page with an explicit POST so link previews cannot grant consent. Return generic signup responses and apply durable rate limits by source and recipient, with a trusted proxy configuration.
- Offer a visible unsubscribe link and RFC 8058 one-click unsubscribe over HTTPS. The one-click POST accepts `List-Unsubscribe=One-Click` without login or additional interaction. DKIM must cover both list headers. Use an opaque, purpose-bound capability with no address in the URL. Repeated requests succeed harmlessly, and a GET alone must never unsubscribe.
- Verify SNS signatures before processing messages. Enforce the expected topic ARN and validate signing certificate URLs before fetching, with HTTPS and a strict AWS SNS host allowlist. Confirm only expected subscriptions through a controlled flow. Deduplicate notifications and suppress hard bounces and complaints immediately.
- Keep production sending disabled by default. Require a privileged human to approve the immutable campaign revision and audience. Restrict test sends to approved addresses. Treat submitted campaign content and stored metadata as untrusted, including when shown to agents.
- Minimise personal data in REST and MCP responses, logs, webhook storage and audit records. Use opaque identifiers and aggregate counts where possible. Redact token-bearing URLs and provider payloads. Disable open and click tracking by default. Define retention and deletion rules for subscriber, suppression, consent and audit records before production.

[Amazon SNS signature verification](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html) · [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058.html)

## Database privileges and recovery

Use distinct roles for migrations and runtime. The migration role owns the schema objects. Give the runtime role only schema usage and the table privileges it currently needs. For readiness, grant the runtime role `SELECT ON TABLE schema_migrations` in the application schema. Keep all writes on that table restricted to the migration role. As features are added, grant event table insertion and any required reads explicitly, and withhold update, delete and truncate. Restrict schema creation and use a trusted search path. The append-only triggers protect normal writes and do not constrain the schema owner.

Keep connection URLs private and separate by environment. Set the pooled `DATABASE_URL` in the server runtime, the direct `DATABASE_URL_DIRECT` only where migrations run, `DATABASE_URL_MAINTENANCE` only where the maintenance command runs and `TEST_DATABASE_URL` only in an isolated test environment. Use TLS for Neon and other remote databases. Readiness exposes only an availability result. Raw driver errors and SQL parameters may include credentials or personal data and must stay out of logs. Future credential and confirmation flows must hash high-entropy tokens before writing to their tables.

Check the provider's backup or point-in-time recovery window before migrations and verify restores in an isolated environment. With self-managed PostgreSQL, schedule encrypted backups and test restores. Restrict recovery access and protect backups like the live database. A production restore can reintroduce stale consent, leases or credential state. Keep sends disabled until those records are reconciled. Use a corrective migration for schema changes or restore from a known point using an approved recovery plan.

## Credential policy

The server treats every agent, REST client, CLI wrapper, future MCP client and automation workflow as untrusted. Scope checks run in the API and permission checks for delegation also run in PostgreSQL. Agent instructions describe the policy but do not enforce it. Use HTTPS away from local development and keep tokens in a secret manager.

- Read-only agents can use `subscribers:stats` or `campaigns:read`. Grant `subscribers:read` separately when individual records are needed.
- Subscriber management agents can use `subscribers:manage`. Import and export require their own scopes. Consent and suppression rules remain independent of metadata management.
- Editorial agents can use `campaigns:create` and, when required, `campaigns:read` or `campaigns:test`.
- GitHub Actions distribution should use its own `campaigns:send` credential. It must not carry `campaigns:approve`.
- Give `credentials:manage` and `audit:read` only to operators who need those capabilities. Reserve `campaigns:approve` for an independent human approval path when that feature is implemented.

Credential authentication updates the last-used timestamp. Revocation blocks subsequent authentications. Requests that already authenticated can finish. Credential creation also rechecks issuer activity, explicit scopes and expiry in the database. Revocation through the API requires the target scopes to be a subset of the caller's. The direct CLI is a trusted operator tool backed by database access.

Authentication failures share a PostgreSQL limit of 20 audit events per database minute. This caps audit growth across instances and does not throttle requests. Apply ingress limits before exposing administrative routes broadly. Audit rows include action, outcome, request ID and relevant credential IDs, with the timestamp supplied by PostgreSQL. They omit tokens, token hashes, headers and bodies.

Grant the runtime role only the credential reads, inserts and updates it needs, insert access on audit events, and select/insert/update on the audit budget table. Keep audit rows append-only. Use `sslmode=verify-full` on Neon URLs for TLS certificate and hostname verification over TCP. The serverless Neon driver uses HTTPS.

## Subscription capabilities and retention

Treat form links as secrets. Confirmation and unsubscribe tokens use separate digests scoped by purpose. GET pages use no database writes, render only the action form and send `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Exclude query strings, request bodies and transactional email content from proxy logs and error reporting. Use HTTPS for live links. One-click POST handlers accept both RFC 8058 form formats and perform no redirects.

A confirmation token expires after 24 hours by default and is usable only for its pending request. Unsubscribe tokens remain usable for five years and can withdraw a subscription even after a later opt-in. Repeated withdrawal is harmless. Neither public nor administrative operations can restore suppressed addresses. Any future suppression override requires separately authorised policy and evidence. Future campaign distribution must check current consent, withdrawal and suppression immediately before each send, including when retrying or resuming. When campaigns add RFC 8058 list headers, DKIM must cover both headers.

Use ingress rate controls for per-client fairness and protection against denial of service. Database budgets bound signup and confirmation requests across instances. For unsubscribe, the database first performs an indexed capability lookup and applies valid withdrawals regardless of the shared unmatched-token budget. Misses can return `429` after that budget is exhausted. Hosting-level controls remain necessary for volumetric abuse because requests still reach the API and database. Log only operational events and request IDs, with no email addresses, consent payloads or tokens. Delivery has no open or click tracking.

Run the explicit [database maintenance command](README.md#database-maintenance) to delete tokens expired beyond the configured grace period, seven days by default. It keeps active unsubscribe links usable and writes one count-only audit event per batch. Use a separate least-privileged database role through `DATABASE_URL_MAINTENANCE` and keep that direct URL out of deployment variables and workflow logs. The command does not fall back to the migration URL. The pending report is read-only and returns only a bounded count. Keep pending records and consent history until the retention and erasure decisions in [#16](https://github.com/dbauszus-glx/headless-newsletter/issues/16) are approved. Keep suppression evidence out of pending cleanup. No cleanup cron is installed.


## Hosting checks before public deployment

The application omits route paths, query strings and form bodies from request logs. Tests verify `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on token-bearing pages. These controls do not change hosting telemetry. Vercel documents a **Search Params** field in Runtime Logs, plan-dependent retention, and a `proxy.path` field that can include query strings in Log Drains. Treat this as a potential exposure until the project has been verified. [Vercel Runtime Logs](https://vercel.com/docs/logs/runtime) · [Log Drain fields](https://vercel.com/docs/drains/reference/logs)

A hosting operator must complete and record these checks for [issue #10](https://github.com/dbauszus-glx/headless-newsletter/issues/10) before public deployment:

1. In an isolated existing preview, use generated, unissued synthetic tokens with the confirm GET, unsubscribe GET and one-click POST. Verify HTTPS and the response headers. Keep the synthetic markers out of shared reports.
2. Look for those markers in Runtime Logs details, Firewall and Observability, any CDN or reverse proxy, Log Drains and third-party APM or error reporting. Check query strings, request bodies, authorization and referrer capture, including redirects and forwarded headers.
3. Configure available exclusion or redaction at each layer, disable unnecessary drains or body collection, restrict access, and record effective retention and deletion procedures for the project plan and all downstream copies. Repeat the probe after changes. If a hosting layer retains raw tokens and cannot be configured to exclude them, keep the public deployment gate open and decide how to mitigate the exposure.
4. Verify ingress protection separately so per-client abuse controls do not reintroduce a shared lockout for valid unsubscribe requests. Record results, the tested deployment and remaining risks without storing test URLs, token values or subscriber data in the issue.

The project’s Vercel settings, retention and downstream telemetry have not been verified in this PR. No hosting changes were made.

Signup performs only validation and shared abuse-budget checks before returning an accepted response. Address lookup, reservation and provider latency stay off the response path. Background failures log only an event name and request ID. A worker interrupted after reservation leaves the attempt held in PostgreSQL.
