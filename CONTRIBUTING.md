# Contributing

Start with the [roadmap](ROADMAP.md). Keep pull requests focused and document changes to public APIs, scopes, migrations or operational behaviour. Include verification steps and call out changes that affect consent or the chance of duplicate delivery.

Use the Node.js LTS major pinned by the repository, install from the npm lockfile with `npm ci` and run the [checks in the README](README.md#checks-and-build). Validate schema changes and concurrency against isolated PostgreSQL with synthetic data. Keep provider calls mocked in routine CI. The PostgreSQL 14 CI service uses a disposable `headless_newsletter_test` database and applies the migrations from an empty schema on each run.

Keep migration SQL sequential and versioned. Add each new file to the runtime readiness manifest in `src/db/schema.ts`; unit tests check that it matches the migration directory. Include a verification and recovery plan for changes that touch existing data. Use separate runtime and migration roles, and apply migrations as a controlled release step.

Use [.env.example](.env.example) to configure the local port. Store actual values in ignored local files or in the deployment environment's secret settings. Preview deployments and pull request jobs must use isolated data and a non-sending configuration. The README covers the current Vercel deployment path.
