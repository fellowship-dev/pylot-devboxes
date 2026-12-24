---
type: guide
title: Cloudflare guest turns and Codex custody
description: Submit and reattach to a runtime turn with the source companion.
sources:
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://packages/providers/cloudflare/cli.mjs
  - resource: repo://packages/providers/cloudflare/submission.test.mjs
  - resource: repo://packages/providers/cloudflare/recipes.test.mjs
  - resource: repo://packages/runtime/src/native-auth.ts
---
# Cloudflare guest turns and Codex custody

The source companion can submit a turn to a running Claude or Codex
runtime. Start a [Cloudflare devbox](cloudflare.md) first. Replace the
example prompt with a task for its checkout.

```sh
turn=$(pylot-cloudflare devbox submit "$id" "Run the existing tests")
pylot-cloudflare devbox turns "$id"
pylot-cloudflare devbox wait "$id" "$turn"
```

After submission the operator can disconnect. Reconnect before the
lease ends and use the same box ID. Check the turn list if an acknowledgement
was lost. Repeating a submission without a request ID starts another turn. Follow-up prompts share the
running guest's conversation. Teardown ends this session and its turn list.

## Retry a submission or cancel a turn

With the matching source companion and Worker, generate a UUID v4 **once**
before sending a task. Keep the ID with the box ID and the original task.

```sh
request=$(node -p 'crypto.randomUUID()')
turn=$(pylot-cloudflare devbox submit-once "$id" "$request" "Run the existing tests")
```

If the reply is lost, repeat just the second command with the same values.
The Worker returns the saved turn ID during the active lease. Changing
the prompt conflicts. If the runtime reply itself is missing, the Worker
leaves the request unconfirmed. Inspect `turns` before taking further
action. Older companions reject the new command. An older Worker rejects the dedicated submission endpoint.
The companion never retries it as a plain prompt.

To stop work, run `pylot-cloudflare devbox cancel "$id" "$turn"` and
inspect the final status with `turns`. Cancellation leaves the box running.

## Experimental Codex profile

Codex requires an operator-supplied custody service. This repository ships
the Worker client only. The default deployment has no Codex recipe. Never
use a desktop login, a workload variable or a baked image to seed it.

A runtime recipe with profile `codex` requires a pinned native-auth runtime
(`PYLOT_RUNTIME_SHA256`), durable usage (`PYLOT_USAGE_ACCOUNT`) and a private
`CODEX_CUSTODY` RPC binding. Its service must authorize the account, recipe,
repo, pinned ref and devbox ID for each call. The Worker supplies these as
`account`, `recipe`, `repo`, `ref` and `devboxId`. After allocation it adds
the lease deadline as `expiresAt`.

- `ready(scope)` returns true only when a dedicated login and private
  storage are available. A refusal prevents allocation.
- `takeSeed(scope)` exclusively assigns one renewable stream and returns
  `devboxId`, `codexAuthStreamId` and `codexAuthJson` once. Reject replay and
  simultaneous claims. Never reissue the original seed after teardown.
- `signAuthPut(scope)` returns `devboxId`, an HTTPS `url` for a single
  private auth upload and an ISO `expiresAt` within the lease. Restrict
  uploads to that stream's current owner and enforce ordering. The runtime
  invalidates the prior snapshot before each turn and persists the latest
  login after it. Keep the stream locked if recovery is uncertain.

The Worker denies successor reads and custody transfer. A real login,
renewal, disconnect and recovery still need operator qualification.
