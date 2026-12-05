# headless-newsletter

headless-newsletter is an open-source, agent-first newsletter distribution service for teams that already have a website, content repository and editorial workflow. A team publishes approved HTML and plain text from its own Git workflow, then uses REST, CLI or MCP tools to manage subscribers and distribute campaigns. The first target deployment is an OSGeo Mailchimp replacement for about 7,200 active subscribers. The service design is independent of OSGeo.

## Project status

This repository currently defines the project foundation. Follow the [roadmap](ROADMAP.md) for implementation and deployment milestones.

The planned stack is Node.js and TypeScript, Hono on Vercel, Neon PostgreSQL with `@neondatabase/serverless`, Zod, OpenAPI, Amazon SES v2 via AWS SDK v3, the MCP TypeScript SDK, Vitest, GitHub Actions and npm. The service will use one deployable application, with serverless infrastructure and no separate message queue.

The MVP covers consent, subscriber and campaign management, distribution, delivery events, agent tooling and Mailchimp migration. Editorial tools, a graphical admin dashboard, marketing automation, advertising, behavioural profiling, multi-tenancy, paid subscriptions, Kubernetes and Docker-based production deployment are outside scope.

- [Architecture and dependency review](ARCHITECTURE.md)
- [Security and privacy](SECURITY.md)
- [Contribution guide](CONTRIBUTING.md)
- [MIT license](LICENSE)
