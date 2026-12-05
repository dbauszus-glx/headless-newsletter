# Repository guidance

- Keep a single TypeScript project using npm. Prefer the stack and boundaries in [ARCHITECTURE.md](ARCHITECTURE.md). Reuse application services across REST, CLI and MCP.
- Validate external inputs with Zod. Treat content, imported data and JSONB metadata as untrusted. Keep tool inputs narrow, apply scopes per operation and return minimal data.
- Use parameterised SQL and versioned migrations. Preserve existing data and enforce key invariants through constraints, indexes and transaction tests.
- Keep production sends behind explicit human approval and bind approval to immutable content and audience. Preserve consent checks, durable batch state and the hold on ambiguous sends.
- Use synthetic fixtures and mocked SES in routine tests. Never put credentials, recipient lists, tokens or subscriber metadata in source control, logs or CI artifacts.
- Update OpenAPI, examples and operational docs when behaviour changes. Use the npm checks described in [CONTRIBUTING.md](CONTRIBUTING.md) once the scaffold exists.
