---
type: reference
title: "Cloudflare inference reservations"
description: Read per-box model allowances and verify a scoped grant across teardown.
sources:
  - resource: repo://packages/providers/cloudflare/inference.mjs
  - resource: repo://packages/providers/cloudflare/inference.test.mjs
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://packages/providers/cloudflare/cli.mjs
---
# Cloudflare inference reservations

Use a matching source companion and Worker with a [scoped Claude recipe](../handbook/cloudflare.md#scoped-claude-inference-source-experiment).
This experiment covers API billing only. Direct OAuth boxes have no receipt.
Drain old scoped boxes before upgrading. Existing boxes without an account-bound
ledger lose model access on upgrade and must be replaced.

Save the full ID printed at startup. Read the receipt before and after a turn,
including when a provider request fails or the controller loses a reply.

```sh
pylot devbox --provider cloudflare inference-receipt "$id"
```

The Worker returns the box ID, usage account alias, model, lease expiry and grant state.
Each admitted call increments `requestsReserved` against `maxRequests`.
Messages reserve their requested maximum output in `outputTokensReserved`
against `maxOutputTokens`. Counting tokens uses one request and no output.
These are durable reservations. They do not measure actual token usage, input
charges, completion or dollar cost. A failed upstream attempt keeps its reservation.

An active grant may already have exhausted its allowance. Requests over
budget return HTTP 429. Missing or inconsistent counters and account changes
prevent new reservations. If the receipt is unavailable, treat usage as unknown.
Use a separate Worker per owner. On the same account, [change `name` in `wrangler.json`](../handbook/cloudflare.md#first-devbox-on-cloudflare) for the second Worker. The account alias identifies the configured
usage scope and does not authenticate individual teammates.

To end model access early, run
`pylot devbox --provider cloudflare revoke-inference "$id"`. Verify the state
becomes `revoked`. An admitted call can still finish. The box remains available
for artifact collection. The deadline changes the state to `expired`, then
cleanup or explicit teardown changes it to `stopped`. Read the final receipt
with the same command after teardown. For a new grant start a new box.
The new ID gets its own allowance and bearer. There is no in-place renewal.
