# Repository guidance

- Keep a single TypeScript project using npm. Prefer the stack and boundaries in [ARCHITECTURE.md](ARCHITECTURE.md). Reuse application services across REST, CLI and MCP.
- Validate external inputs with Zod. Treat content, imported data and JSONB metadata as untrusted. Keep tool inputs narrow, apply scopes per operation and return minimal data.
- Use parameterised SQL and versioned migrations. Preserve existing data and enforce key invariants through constraints, indexes and transaction tests. Keep applied migration files immutable. Run database integration tests only against a dedicated disposable database with synthetic data. Use the explicit direct migration URL and keep it separate from pooled runtime credentials.
- Keep production sends behind explicit human approval and bind approval to immutable content and audience. Preserve consent checks, durable batch state and the hold on ambiguous sends.
- Use synthetic fixtures and mocked SES in routine tests. Keep the core app and unit tests runnable without a database. Never put credentials, recipient lists, tokens or subscriber metadata in source control, logs or CI artifacts.
- Update OpenAPI, examples and operational docs when behaviour changes. Use the npm checks described in [CONTRIBUTING.md](CONTRIBUTING.md).
- Enforce authentication and explicit permissions on the server. Treat API and future MCP callers as untrusted. Return plaintext tokens only in successful issuance responses and keep raw credentials, token hashes and request bodies out of logs and audits.
- Keep subscription state changes on explicit POST actions. Preserve suppression, per-address cooldowns and atomic consent transitions. Keep token-bearing links and subscriber data out of logs, and never configure mock mail in production.
