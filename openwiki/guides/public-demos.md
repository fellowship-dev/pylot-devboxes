---
type: guide
title: "Try Pylot on two public repositories"
sources:
  - resource: repo://recipes/cloudflare-public.json
  - resource: repo://packages/providers/cloudflare/check-recipe.mjs
  - resource: repo://packages/providers/cloudflare/cli.mjs
  - resource: repo://recipes/demos/claude-openseo.txt
  - resource: repo://recipes/demos/claude-pony.txt
  - resource: repo://recipes/demos/pony-followup.txt
---
# Try Pylot on two public repositories

What happens if the laptop loses the reply while a remote coding agent is
working? Give the job a request ID before sending it. Close the client,
reconnect and check how many turns ran. Then try a different repository
with the same commands.

| Recipe | Checkout | Question | Model |
|---|---|---|---|
| `openseo-maintenance` | [OpenSEO](https://github.com/every-app/open-seo/tree/90ec204eea64ac7ee6347f01ddd50f3c8edbd246) | Do the four gateway tests pass? | None |
| `claude-openseo` | Same pin | Can a second client recover an edit? | Claude |
| `claude-pony` | [Prancing Pony](https://github.com/fellowship-dev/prancing-pony/tree/3c64291c840a23b3e6f05877d71bebfd2b46b7a0) | Does the page agree with push notifications? | Claude |
| `pony-browser` | Same pin | Can I see the built page without a public preview URL? | None |

## Before allocating anything

This walkthrough reads its prompts and checker from a clone of this
repository. The installed package does not carry `recipes/demos`. Clone the
release tag and run every block below from the clone's root, in Bash with
Node 24. Inspect the plan offline.
A plan says `verified: false` until a checkout passes its checks.

```bash
git clone --branch v2.10.1 https://github.com/fellowship-dev/pylot-devboxes &&
cd pylot-devboxes &&
node scripts/check-public-recipe.mjs openseo-maintenance
```

For live runs use a [matching Worker and companion](../handbook/cloudflare.md#setup).
The npm 2.9.0 release lacks the companion. Configure the selected entries
from [the recipe file](../../recipes/cloudflare-public.json) in the Worker's
`PYLOT_CONFIG` with [these commands](../handbook/cloudflare.md#set-the-recipe-map-and-usage-account), preserving any existing entries. Use an account approved
for paid Containers. The Claude examples use a dedicated direct login
that [the guest can use and read](../reference/credential-support.md#can-the-guest-use-the-model-login). Review the pinned code first.
OpenSEO's coding recipe requires [durable usage accounting](../handbook/cloudflare.md#export-model-turns-from-a-source-build).
It admits up to three prompts and checks a US$1 reported-cost threshold
between turns. A single turn can overshoot. Infrastructure is separate.

```bash
pylot_box() { pylot devbox --provider cloudflare "$@"; }
pylot_box recipes
```

Use one fresh box per demo. Save the ID printed at startup. If readiness
times out, use the ID printed after `Starting` with `pylot_box status`.
If a check fails, stop there and use that ID for cleanup. Do not run
the recovery block for a task that was never submitted. Finish every demo
with the cleanup step below.

## 1. Run a real suite without a model

```bash
id=$(pylot_box up openseo-maintenance --wait) &&
node scripts/check-public-recipe.mjs openseo-maintenance --box "$id"
```

The checker verifies the recipe, revision, origin, clean tree and Node
version. Expect four passes. Stop this box before the next example.

## 2. Lose the reply on purpose

Run the following in a fresh directory for receipts by setting `run`
as below. Keep the shell in the Pylot checkout.

```bash
umask 077 &&
run=$(mktemp -d) &&
echo "$run" &&
name=claude-openseo &&
pylot_box up "$name" --wait > "$run/box" &&
id=$(cat "$run/box") &&
node scripts/check-public-recipe.mjs "$name" --box "$id" &&
node -p 'crypto.randomUUID()' > "$run/key" &&
cp "recipes/demos/$name.txt" "$run/prompt" &&
pylot_box submit-once "$id" "$(cat "$run/key")" "$(cat "$run/prompt")" >/dev/null
```

The guest is fixing `SEO url api` in report titles. The client discarded
the acknowledgement. In a new shell using the same operator profile, restore `run` to the printed path
and define `pylot_box` again. Keep the prompt and key unchanged.

```bash
id=$(cat "$run/box") &&
turn=$(pylot_box submit-once "$id" "$(cat "$run/key")" "$(cat "$run/prompt")") &&
pylot_box turns "$id" &&
pylot_box wait "$id" "$turn"
```

After the turn completes, collect the OpenSEO result.

```bash
pylot_box exec "$id" -- git status --short &&
pylot_box exec "$id" -- git diff > "$run/change.patch" &&
pylot_box exec "$id" -- cat src/client/features/reports/format.test.mjs > "$run/format.test.mjs" &&
pylot_box exec "$id" -- node --test src/client/features/reports/format.test.mjs scripts/celld/runtime/crawl-gateway.test.mjs
```

Look for one model turn with that ID. The checker also creates command
turns. If Pylot reports an unconfirmed submission, inspect `turns`
before deciding what to do. A new key means a new request. The patch
excludes untracked files, so keep the new test separately. Check that
the result is `SEO URL API` and that a template name still wins.

## 3. Give a reviewer a reason to disagree

Repeat the previous submission and recovery steps with `name=claude-pony`.
Stop after `wait`, before the OpenSEO-specific commands. The first prompt
restricts edits to push notifications and their test. A broadcast such as
`é@all` should be suppressed while `é@bob` should still mention Bob.
The page has its own implementation. Send a second task in the same box.

```bash
node -p 'crypto.randomUUID()' > "$run/review-key" &&
cp recipes/demos/pony-followup.txt "$run/review" &&
review=$(pylot_box submit-once "$id" "$(cat "$run/review-key")" "$(cat "$run/review")") &&
pylot_box wait "$id" "$review" &&
pylot_box exec "$id" -- git status --short &&
pylot_box exec "$id" -- git diff > "$run/pony.patch" &&
pylot_box exec "$id" -- node --import ./test/register.mjs --test \
  test/all-by-tag.test.mjs test/mention-rule.test.mjs test/hostile-lines-push.test.mjs \
  test/push-guard.test.mjs test/room-key-push.test.mjs
```

Review the patch on a clean copy of the pin. Apply the test files first,
then `src/push.ts`, then `web/src/richtext.ts`. Run the same suite at each
step. Our run went from 8/11 to 10/11 to 11/11. The middle run shows which
case the page still gets wrong. A different agent may write more tests.

## 4. Preview the real Pony page

Use a fresh disposable box. These commands install build tools in the guest,
build the static front end and serve only its output directory.

```bash
id=$(pylot_box up pony-browser --wait) &&
node scripts/check-public-recipe.mjs pony-browser --box "$id" &&
build=$(pylot_box submit-exec "$id" 300 -- sh -ec '
  npm install --prefix /tmp/pony-tools --no-audit --no-fund --no-save esbuild@0.28.2 http-server@14.1.1
  ln -s /tmp/pony-tools/node_modules node_modules
  npm run build:page') &&
pylot_box wait "$id" "$build" &&
server=$(pylot_box submit-exec "$id" 600 -- /tmp/pony-tools/node_modules/.bin/http-server site -a 0.0.0.0 -p 3000 -c-1) &&
pylot_box forward "$id" 3000
```

Open the printed loopback URL in a separate browser profile. Expect the
invitation screen. No invitation is needed to see it. The static preview
has no live room service. Stop forwarding with Ctrl-C and run
`pylot_box cancel "$id" "$server"`. See [preview isolation](../handbook/cloudflare.md#private-app-previews-source-build)
before testing authenticated apps.

## Clean up after every example

Keep the files you need first. Each box has a fixed deadline.

```bash
pylot_box down "$id"
pylot_box status "$id" --json
```

Check for `terminated` and zero remaining seconds.
