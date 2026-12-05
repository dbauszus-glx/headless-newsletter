# Contributing

Start with the [roadmap](ROADMAP.md). Keep pull requests focused and document changes to public APIs, scopes, migrations or operational behaviour. Include verification steps and call out changes that affect consent or the chance of duplicate delivery.

Once the scaffold lands, use the Node.js LTS major pinned by the repository, install from the npm lockfile with `npm ci` and run the documented npm scripts for type checking, Vitest and builds. Validate schema changes and concurrency against isolated PostgreSQL with synthetic data. Keep provider calls mocked in routine CI.

Keep migration SQL sequential and versioned. Include a verification and recovery plan for changes that touch existing data. Use separate runtime and migration roles, and apply migrations as a controlled release step.

Use [.env.example](.env.example) to understand the planned configuration. Store actual values in ignored local files or in the deployment environment's secret settings. Preview deployments and pull request jobs must use isolated data and a non-sending configuration. A future deployment guide will cover Vercel, Neon, SES and GitHub Actions setup.
