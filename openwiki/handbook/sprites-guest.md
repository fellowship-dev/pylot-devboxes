---
type: guide
title: Experimental Claude turns inside a Sprite fork
description: Submit a guest turn and recover its receipt from another operator process.
sources:
  - resource: repo://packages/providers/sprites/cli.mjs
  - resource: repo://packages/providers/sprites/guest.mjs
  - resource: repo://packages/providers/sprites/guest-pair.mjs
  - resource: repo://packages/providers/sprites/cli.test.mjs
  - resource: repo://packages/providers/sprites/guest.test.mjs
---
# Experimental Claude turns inside a Sprite fork

The [Sprites companion](../reference/providers.md#fly-sprites-experiment)
keeps its existing host-side probe command. Guest turns require a new
trial with `guestClaude` set to true before building the template.
The trial policy and the fork reservation record this choice. Only slot
zero may be checkpointed in this mode. Keep the template free of logins.

Use a trusted synthetic checkout at `$HOME/workspace` on the fork.
The guest needs Node 22.15+ with SQLite and Claude Code on PATH.
The operator must separately provision a dedicated subscription login
inside the fork with `CLAUDE_CONFIG_DIR` set to
`$HOME/.pylot-guest/<full-sprite-id>` (guest owner, mode 0700).
Neither directory can be a symlink. Never copy a desktop login.
Keep secrets and private data out of prompts, which travel in exec arguments.

```sh
pylot_sprite guest-submit 1 edit-1 'Trim the name before saving.'
pylot_sprite guest-turn 1 edit-1
pylot_sprite guest-submit 1 review-2 'Explain the edit.'
```

Wait for the first receipt to show `done` before submitting the follow-up.
One process runs at a time. The guest permits file tools only. Run the
fixture checks separately through operator exec. The next successful
turn must use the previous session. Repeat a request with the same ID and
text to read its receipt. A lost acknowledgement or stuck process requires
inspection of that ID before moving on. Never assign another ID to retry
an uncertain turn.

The guest keeps its SQLite receipts until teardown. Save results before
destroying the fork. The host usage ledger covers host probes only.
Guest model usage is unavailable. Detached operation has a simulated
test. Fly idle suspension, disconnect and wake still need live qualification.

## Two guest workers

Use two already provisioned, separately authenticated forks of the same
trusted checkout. Each task runs in its own workspace and conversation.
For two forks with $2 monthly Fly limits each, set a combined ceiling
of 400 US cents. The template and other slots still count against the
profile budget.

```sh
pylot_sprite guest-pair rename 400 1 'Trim the name in app.rb.' 2 'Add a regression test for whitespace.'
pylot_sprite guest-pair rename
```

The launcher verifies both owners, both provider limits and both tasks
before submitting either turn. It never allocates a Sprite. The first
submission detaches before the second starts, so both guests can work
while the launcher is offline. The ceiling checks configured infrastructure
limits. Fly billing can lag. Actual charges remain unknown and guest model
usage is outside this calculation.

Use the second command to reconnect. Repeating the first command also
reads existing requests. Changing the slots, ceiling or prompts under the
same name fails. The profile's adjacent `.pairs.sqlite` keeps request IDs,
task digests and terminal statuses. An `unconfirmed` status means the
launcher could not confirm the outcome. Inspect the named slot and request
with `guest-turn` before deciding whether a new request is safe. A launcher
interruption can leave a worker unstarted. Collect both final statuses and
retrieve each change before teardown. This command does not combine edits.

The launcher test runs two detached processes with simulated Fly and Claude
commands against independent copies of the repository's Rails fixture.
It checks overlapping work, one lost acknowledgement, distinct edits and
receipt recovery after teardown. Live execution remains unverified.

After teardown or a billing month change, use only the pair name to read
saved terminal receipts. New submissions and checks of unfinished work
require the original active trial policy and live fork inventory.
