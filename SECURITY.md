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

Use distinct roles for migrations and runtime. The migration role owns the schema objects. Give the runtime role only schema usage and the table privileges it currently needs. Readiness needs only to connect and execute `SELECT 1`. As features are added, grant event table insertion and any required reads explicitly, and withhold update, delete and truncate. Restrict schema creation and use a trusted search path. The append-only triggers protect normal writes and do not constrain the schema owner.

Keep connection URLs private and separate by environment. Set the pooled `DATABASE_URL` in the server runtime, the direct `DATABASE_URL_DIRECT` only where migrations run and `TEST_DATABASE_URL` only in an isolated test environment. Use TLS for Neon and other remote databases. Readiness exposes only an availability result. Raw driver errors and SQL parameters may include credentials or personal data and must stay out of logs. Future credential and confirmation flows must hash high-entropy tokens before writing to their tables.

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
