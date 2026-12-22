---
type: guide
title: "Contributing"
---
# Contributing

Run `npm ci`, `npm run build` and `npm test` for local validation. Check the installable distribution with `npm run pack:cli`. These checks do not establish live compatibility. `npm run skill-check` keeps the shipped skills in step with the CLI; `npm run skill-install-check` (needs network) installs them with the real skills installer into a temporary home; `npm run test:scripts` runs the script tests. `node scripts/mcp-acceptance.mjs` checks the MCP server over the protocol (connection only by default, `--live` boots and terminates one devbox of its own); it does not exercise a client UI. `node scripts/workload-secrets-acceptance.mjs` qualifies workload secret management and its namespace boundary: by default it makes no AWS call and reports `not_run`; `--live` needs the operator profile, a fixture recipe and three existing sentinels ([procedure](../maintainers/validation/workload-secrets-acceptance.md)).

## Every supported feature needs acceptance evidence

A new provider, harness, credential route or user-visible feature must include:

- An explicit support/capability declaration and observable success and failure behavior.
- Appropriate fast contract/regression tests and real acceptance scenarios for the boundary it adds or changes. Network-free substitutes do not prove cloud, login, model or recovery behavior.
- A non-secret credential inventory update: required credential type, provisioning/renewal method, owner role and relevant scenario coverage. Test credentials must be available before a release is qualified.
- A meaningful broken-behavior control for important invariants, showing that the acceptance scenario detects the defect at its intended assertion.
- Documentation and a reproducible generic fixture. Keep personal/client names, paths, accounts, application data and measurements out of source, examples, fixtures and commit metadata. Preserve genuine third-party license attribution.

Releases target Claude Code with a Claude subscription and Codex with a ChatGPT login. API-key routes are parked in issue 6; OpenCode follows that work in issue 5. Existing parked code must be disabled from first-release selection and packaging before tagging. Every supported route must run; an unavailable key or skipped job cannot produce release eligibility. A feature cannot be advertised while omitted from acceptance coverage. Unsupported capabilities must be explicit.

The planned CI coverage check must reject a registry/capability addition without manifest/scenario/inventory coverage. This enforcement and an automated live runner are tracked in 2; they are not implemented yet. Until then, each release carries a manual live-check receipt in `docs/validation/`.

See [release requirements and procedure](../maintainers/releasing.md) and [credential constraints](../reference/credential-support.md).
