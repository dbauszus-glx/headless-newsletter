# Roadmap

Each milestone should be reviewable and verifiable before the next depends on it.

<!-- prettier-ignore -->
| Milestone | Status or completion criteria |
| --- | --- |
| 1. Foundation and Vercel | Implemented. Node.js 24, TypeScript, Hono, public API endpoints, tests, CI and a Vercel entry point are in place. Live deployment verification is pending. |
| 2. PostgreSQL JSONB foundation | Implemented. Includes Neon HTTP, standard PostgreSQL, readiness, versioned migrations and the internal subscriber repository. Database integration tests verified on a dedicated Neon testing branch. |
| 3. Authentication and authorisation | Implemented. Scoped bearer authentication, credential CLI and API, and append-only credential audits. |
| 4. Subscriber lifecycle | Implemented. Double opt-in, withdrawal, scoped subscriber administration and audit history. Confirmation email uses a development mock pending a real provider. |
| 5. Campaigns and SES | Content and audience are immutable at approval. Idempotent creation and allowlisted test sends are verified with a fake SES transport. |
| 6. Distribution and events | Concurrent workers, batch deadlines, crashes, ambiguous sends and verified bounce/complaint replay pass tests. Operators can pause, inspect and resume from durable state. |
| 7. Agent and automation tools | Scoped CLI and MCP operations use the same rules as REST. GitHub Actions orchestrates batches over the API and production sends require independent human approval. |
| 8. Migration and rollout | The Mailchimp CSV utility supports dry runs, preserves consent evidence and suppressions, and quarantines uncertain records for review. Deployment and recovery instructions are tested with synthetic data before production onboarding. |

## Decisions for maintainers

- Choose the Vercel plan, region and effective runtime limits before distribution. Set a rollout time target and batch budget against measured latency.
- Choose the SES region, sender domain, production quota targets and who can resolve ambiguous attempts.
- Decide who can approve production campaigns, which GitHub environment protections to use and where to keep the approval record.
- Validate the current trim-and-lowercase email policy against migration data. Agree on acceptable Mailchimp consent evidence. Pending signups are pseudonymised after 30 days and an ended confirmation window. Suppression fingerprints survive erasure. The review and erasure exceptions for those fingerprints, and the lawful basis and retention period for append-only audit events, remain open.
- Confirm local stdio MCP for the first release and which remote clients and OAuth issuer, if any, the project should support.
