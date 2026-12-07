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

Keep connection URLs private and separate by environment. Set the pooled `DATABASE_URL` in the server runtime, the direct `DATABASE_URL_DIRECT` only where migrations run, `DATABASE_URL_MAINTENANCE` only where the maintenance command runs, `DATABASE_URL_ERASURE` only in the authorised operator environment and `TEST_DATABASE_URL` only in an isolated test environment. Use TLS for Neon and other remote databases. Readiness exposes only an availability result. Raw driver errors and SQL parameters may include credentials or personal data and must stay out of logs. Future credential and confirmation flows must hash high-entropy tokens before writing to their tables.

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

Run the explicit [database maintenance command](README.md#database-maintenance) to delete tokens expired beyond the configured grace period, seven days by default. It keeps active unsubscribe links usable and writes one count-only audit event per batch. Use a separate least-privileged database role through `DATABASE_URL_MAINTENANCE` and keep that direct URL out of deployment variables and workflow logs. The command does not fall back to the migration URL. The pending report is read-only and returns only a bounded count. Pending records are eligible for pseudonymisation 30 days after the last signup request or creation, once the confirmation window and any live confirmation token have expired. The separate operator erasure command covers confirmed and suppressed records and has no HTTP entry point. It requires an approved data-subject request, an explicitly verified subscriber ID and a dedicated database role. Normal subscriber scopes can neither perform erasure nor restore an erased record. The 30-day threshold determines eligibility. An operator must run erasure until a scheduler is configured.


Signup performs validation and shared abuse-budget checks before returning an accepted response. Address lookup, reservation and provider latency stay off the response path. Background failures log only an event name and request ID. A worker interrupted after reservation leaves the attempt held in PostgreSQL.

### Erasure privileges and evidence

Use a dedicated, non-owner erasure role with schema usage, subscriber read and update access, token read and delete access, and insert access to subscription and audit events. For individual suppression erasure, grant select and insert on the suppression tables. Deny update and delete on the suppression and event tables, and deny schema creation and truncation. The runtime signup role needs read-only access to the suppression tables and execution of `subscription_identity_allowed(jsonb)`. Use read committed isolation and a trusted migration search path. Configure and verify role grants before reopening signup as part of the [migration 0008 cutover](README.md#migration-0008-controlled-cutover).

The erased subscriber record retains its UUID, lifecycle timestamps, and the recognised consent timestamps and version. Personal JSONB fields and its tokens are removed. Preserve earlier append-only subscription events and foreign-key references. Do not include personal identifiers in source labels or audit inputs. Review backups and restores separately because database copies can predate erasure. Reconcile erasure and suppression before sending from a restored database.

### Suppression key lifecycle

Bounced and complained addresses retain an HMAC-SHA-256 fingerprint of the canonical email after erasure. Retain fingerprints indefinitely under the agreed policy, subject to the outstanding review and erasure exceptions. Store secret key bytes in a secret manager outside PostgreSQL, using a separate keyring per environment. PostgreSQL stores key IDs, domain-separated key verifiers, and fingerprints. Use new cryptographically random 32-byte keys and unique IDs. Never put keys, fingerprints or raw addresses in issue reports, logs or command arguments.

Set `SUPPRESSION_HMAC_KEYS` to a JSON map of IDs to 64-character lowercase hexadecimal keys. Set `SUPPRESSION_HMAC_ACTIVE_KEY` to the current write key's ID. Deploy a keyring containing both old and new keys to all signup runtimes before selecting the new active key in the erasure environment. Keep all historical keys required by retained fingerprints. Signup fails closed if a registered key is missing or a verifier differs. Never reuse a registered ID for different key material. Keep encrypted key backups separate from database backups and test recovery in isolation.

Fingerprints cannot be rekeyed without the canonical address. After erasure, recovering a lost key requires the original key backup. Do not remove registry rows or fingerprints merely to resume signup. If a key is lost or compromised, suspend affected signup and seek a documented suppression review decision. Release of a fingerprint requires an authorised policy exception. The lawful basis and long-term retention period for append-only audit events remain open. This change schedules no audit deletion.

## Hosting checks before public deployment

Application request logs contain the event name, generated request ID, HTTP status and duration. They omit URLs, query strings, authorization, request bodies, subscriber addresses and exception details. Confirmation and unsubscribe GETs put the capability only in the hidden field of a same-origin POST form. Invalid links, one-click replies and error responses omit it. The application sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on these routes and issues no redirects. The credential CLI intentionally returns new credentials to operator stdout once. Keep that output out of logs.

HTTP headers and application redaction cannot redact hosting telemetry. Vercel Runtime Logs documents **Search Params** and plan-dependent retention. Log Drain `proxy.path` can include query strings. RFC 8058 requires a URL with enough information to withdraw the subscription, so the one-click capability remains in the URL. Treat it as sensitive even though it cannot confirm a subscription. [Vercel Runtime Logs](https://vercel.com/docs/logs/runtime) · [Log Drain fields](https://vercel.com/docs/drains/reference/logs) · [RFC 8058](https://www.rfc-editor.org/rfc/rfc8058.html)

### Reproduce the probes

Use an existing, authorised Vercel preview of the commit under test. Verify that it connects to an isolated non-production database and has no live mail provider. The one-click POST can increment the preview's unmatched-token budget. Use the canonical HTTPS origin. If the preview uses Deployment Protection, use an existing approved access mechanism. The example optionally accepts an already configured automation bypass secret through the environment. Keep the script output in a private terminal. It includes synthetic markers for searching telemetry.

```sh
PREVIEW_ORIGIN=https://your-existing-preview.vercel.app node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto';

const origin = new URL(process.env.PREVIEW_ORIGIN);
if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) {
  throw new Error('Use the canonical HTTPS preview origin only.');
}

for (const [method, path] of [
  ['GET', '/api/v1/confirm'],
  ['GET', '/api/v1/unsubscribe'],
  ['POST', '/api/v1/unsubscribe/one-click'],
]) {
  const marker = `hns_${randomBytes(32).toString('base64url')}`;
  const url = new URL(path, origin);
  url.searchParams.set('token', marker);
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  const response = await fetch(url, {
    method,
    redirect: 'manual',
    headers: bypass ? { 'x-vercel-protection-bypass': bypass } : {},
    body: method === 'POST'
      ? new URLSearchParams({ 'List-Unsubscribe': 'One-Click' })
      : undefined,
  });
  console.log({
    method, path, marker,
    requestId: response.headers.get('x-request-id'),
    status: response.status,
    cacheControl: response.headers.get('cache-control'),
    referrerPolicy: response.headers.get('referrer-policy'),
    hasLocation: response.headers.has('location'),
  });
  await response.body?.cancel();
}
JS
```

Expect `200`, `no-store`, `no-referrer` and no `Location` on all three responses. These tokens are unissued. A GET can render a form for a well-formed token without recognising it, and an unmatched one-click token gets the generic response within its budget. If the ingress layer blocks or redirects a probe or the budget is exhausted, record the outcome and repeat on the authorised preview with an available budget. Avoid following redirects that might carry query strings.

### Operator checks and evidence

- [ ] **Runtime Logs and retention.** Correlate the probes by time, method and request ID. Inspect request details, including Search Params, and record whether raw markers appear. Record access controls, effective retention for the project plan, and deletion or expiry procedures.
- [ ] **Firewall, Observability and ingress.** Inspect events, traces and any exported request metadata for the markers. Verify per-client limits on signup and confirmation so one client cannot exhaust their shared application budgets. Check both unsubscribe POST paths for volumetric protection without a shared lockout for valid capabilities. Verify HTTPS and canonical routing without redirects that forward token queries.
- [ ] **Log Drains and downstream integrations.** Check each configured drain, edge or CDN proxy, APM and error-reporting destination. Inspect query, header, form-body and referrer capture settings, including any copies retained after redaction. Record destinations by category, who has access and how long they retain data.
- [ ] **Mitigate and repeat.** Verify exclusions or redaction where available, minimise retention and disable unnecessary capture. Repeat probes after changes. If raw capabilities remain visible or a layer cannot be checked, record the residual risk and keep the public deployment gate open.
- [ ] **Record only sanitised evidence.** In the issue, record commit or deployment ID, environment, date, route templates, status and header outcomes, affected telemetry layers, effective retention, controls verified, and open risks with owners. Omit markers, query strings, full probe URLs, response bodies, credential values and raw log excerpts or screenshots.

Track operator verification and the public deployment gate in [issue #10](https://github.com/dbauszus-glx/headless-newsletter/issues/10).
