---
type: reference
title: "counts-receiver"
sources:
  - resource: repo://packages/counts-receiver/worker.mjs
  - resource: repo://packages/counts-receiver/store.mjs
  - resource: repo://packages/counts-receiver/payload.mjs
  - resource: repo://packages/counts-receiver/gate.mjs
  - resource: repo://packages/counts-receiver/schema.sql
  - resource: repo://packages/counts-receiver/migrate.sql
---
# counts-receiver

The Cloudflare Worker that receives Pylot's opt-in daily counts. A person turns the counts on in the CLI; nothing is sent before that. This page describes what happens to a report after it arrives. The source is here so that anyone can check it. It is not part of the `pylot-cli` package, and your own devboxes never need it.

The maintainers run it at `https://pylot-counts.fellowshipdev.workers.dev`. They test changes on a separate copy with its own database, tokens and limits.

## What it accepts

`POST /v1/day` takes the state of one UTC day for one random identifier. The body must be JSON of at most 1,024 bytes with exactly the keys and values listed in [`payload.mjs`](../../../packages/counts-receiver/payload.mjs), sent as `application/json` with no query string, cookie or login. `day` must be the receiver's current or previous UTC day.

The values must also agree with each other. Pylot always sends the whole day, and every day it sends keeps these two rules, so only a report made by hand can break them:

- A report with `useful_command`, `useful_turn` or `artifact` also has `ready`, including when the devbox was started on an earlier day or resumed.
- A report with a `ttfu` other than `none` also has `useful_command`, `useful_turn` or `artifact`.

| Answer | Meaning |
|---|---|
| `204` | Stored, or already stored |
| `400` | Not exactly that body, or its values contradict each other. Nothing was stored |
| `410` | This identifier was deleted |
| `429` | A limit was reached; nothing was stored |
| `503` | Not done: storage did not answer, or the maintainers have closed the [gate](#restoring-the-database) |

A later report for the same day only adds to it. Booleans stay true once true, `mcp_ops` and `ttfu` keep the larger value, two different routes become `mixed`, two surfaces become `both`, and `start` and `install` keep the first value. `fail_stage` takes the last one. `start` and `install` describe the identifier, so all its rows carry what its earliest day said.

`POST /v1/delete` takes `{"secret":"<64 hex>"}`. The identifier is the first 32 hex characters of the SHA-256 of `pylot-counts-id:` followed by the secret as text. The receiver removes that identifier's rows and refuses it for 40 days. It answers `204` whether or not rows existed, and only after both copies of the deletion record are stored.

Every other path answers `404`, and another method on these paths `405`. Errors are fixed text and repeat nothing from the request.

## What it stores

| Data | Where | Kept |
|---|---|---|
| One row per identifier and day, with the accepted values and the identifier's first useful day | D1 `days` | Until 35 days after the day |
| Deleted identifiers, so they stay deleted | KV, and D1 `deleted` | 40 days, to the second, in both |
| Identifiers the operator marked `internal` or `synthetic` | KV, and D1 `labels` | 100 days |
| Totals per day for the limits below, the days the schedule ran, and a mark that a restore is about to run. No identifiers | D1 `counters` | 35 days |
| Whether the gate is open, how often it was changed, and whether a restore or a migration holds it, since when, whether a restore was sent and whether its work is confirmed. No identifiers | A Durable Object | While the Worker exists |
| Only while a restore holds the gate: a copy of the deletion records, with the same identifiers and expiries | The same object | Until the gate opens. Each record until its own expiry: it is not given out from that second, and the object's own alarm, set for that second, removes it |

[`schema.sql`](../../../packages/counts-receiver/schema.sql) is the whole database. No total of what installs did is stored, so nothing about an install outlasts its rows. Its first useful day is a date written on each of its rows. It can therefore stay after that day's own row has expired, until the last row goes. There is no column for an IP address, a header, a time of day or free text. The Worker reads four headers: `content-type`, `content-length`, `authorization` and `cookie` (to refuse it). It writes no log, and [`wrangler.json`](../../../packages/counts-receiver/wrangler.json) turns Cloudflare's logs, traces, issue detection and Logpush off by name, with no tail consumer. Cloudflare itself handles the connection, so it sees the IP address, as it does for any site it serves.

[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) keeps 30 days of recoverable history on the Workers Paid plan and cannot be turned off. A day row may therefore be recoverable for up to 65 days, and the D1 copy of a deletion record for up to 70. [Durable Objects keep the same 30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api), so the copy that a restore makes may also be recoverable for 30 days after it was removed. While there is a copy, the object removes each record by itself when it expires, whether or not KV and D1 answer, and the daily schedule does it too. No request can put that off. The maintainers' command writes no identifier to their computer. KV is outside that history, and every readout and the daily schedule first reapply the deletions in KV and remove expired rows. If KV does not answer, there is no readout.

### Restoring the database

During those 30 days the maintainers could restore the database to before a deletion, which brings deleted rows back. A gate keeps them from being used. It is a [Durable Object](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), so a restore does not touch it and every request sees a change at once. KV alone would not be enough, because [its list can be a minute or more behind](https://developers.cloudflare.com/kv/concepts/how-kv-works/).

While the gate is closed, `/v1/day`, `/v1/delete` and the readout answer `503` and do nothing. A deletion and the readout look at the gate again before they answer, so what was under way when it closed is not reported as done. A lost report is not sent again, and a deletion can be repeated. The answer is never `410`, which would tell a client that its identifier was deleted.

A restore holds the gate for itself. The object closes the gate and gives the restore a number, its generation, in one step that nothing can interrupt. Until that restore is finished, another restore is refused, and so is every attempt to open or close the gate without that number. The number opens the gate only after the restore has been confirmed.

The maintainers take the gate, and the Worker copies the deletion records from D1 and KV into the gate's object. They wait a minute for writes that had started, and the Worker copies again, to add what those writes changed. Only this second copy is complete. The object accepts it as such only if the Worker began to look at least 60 seconds after the gate was taken, by the object's own clock. The records arrive in parts, and it stores the word "complete" only after every one of them. They leave a mark in the database, and the object records that a restore is about to be sent. Without a complete copy it refuses, and that restore's gate can never open. They restore, and the restore is confirmed when the mark is gone. They put back the records from the copy and from KV, and check that no deleted identifier has rows. Only then do they open the gate, which deletes the copy.

The daily limits allow about 116,000 deletion records at once, and the object keeps a copy of up to 250,000. If there were more, the copy would be refused and no restore sent. A hold that never had a complete copy can be let go, because no restore was ever sent under it and none can be afterwards. The gate then stays closed until the deletions are verified as in any restore.

If that operator's computer stops halfway, the gate stays closed. Another operator can take the restore over by naming its generation, at the earliest ten minutes after it began. That gives a new generation, so the first one can send no restore and opens nothing any more. The time alone is not enough. The gate stays closed until three things are established:

- The complete copy of the deletion records from before the restore exists. It is in the object, so neither the restore nor the loss of a computer takes it away. If the first operator stopped before the copy was complete, no restore was sent, and the next one waits a minute and completes it before anything else.
- The first command is no longer running. Only a person can check that.
- No restore is still in progress. Cloudflare has no status for this. If a restore was sent, the mark must be gone from the database, which shows that it took effect. If the mark is still there, a person has to find out from Cloudflare's audit log or support what became of it.

The last two rest on what a person says. If that is wrong, a late restore can land after the gate has opened. Rows of a deleted install are then back, and counted in the totals, until the next time the deletions are reapplied.

Then comes the same check as in any restore. The gate cannot see or stop a restore made without the maintainers' command.

### Changing the tables

[`schema.sql`](../../../packages/counts-receiver/schema.sql) makes the tables of an empty database. Running it over existing tables changes nothing, even when they are different. A deploy therefore compares the live tables with that file first, and stops before uploading any code if anything differs.

Rows of earlier tables are moved by a migration, which holds the gate in the same way as a restore. It puts the earlier tables aside, makes the new ones and fills them with [`migrate.sql`](../../../packages/counts-receiver/migrate.sql), all in one transaction. It then compares every day row, label and daily total with the earlier tables, and checks that each deletion record ends at the second KV has for it. A record that only the database has never ends earlier than before. Only after that are the earlier tables removed, the new code uploaded and the gate opened.

## Private operations

Each needs a bearer token held as a Worker secret. The readout token gives totals only. The admin token can read the gate and, while a restore holds it, the copy of the deletion records. No operator computer stores them. It can read nothing else.

| Request | Token | Effect |
|---|---|---|
| `GET /v1/readout?cohort=unlabelled\|internal\|synthetic\|all` | `READOUT_TOKEN` | Totals for the last 30 UTC days, after removing what is due |
| `POST /v1/admin/label` `{"id","label"}` | `ADMIN_TOKEN` | Marks an identifier `internal` or `synthetic`, also before its first report; `unlabelled` clears it |
| `POST /v1/admin/purge` `{"label"}` | `ADMIN_TOKEN` | Removes that label's rows, and keeps the labels |
| `POST /v1/admin/reapply-deletions` | `ADMIN_TOKEN` | Does the daily schedule's work now: deletions, labels, expiry. Also while the gate is closed |
| `POST /v1/admin/gate` `{}` | `ADMIN_TOKEN` | Reads the gate. `changes` goes up with every change |
| `POST /v1/admin/gate` `{"open"}` | `ADMIN_TOKEN` | Opens or closes the gate with `true` or `false`, while nothing holds it. With `generation`, opens it only if `changes` still has that value |
| `POST /v1/admin/gate` `{"hold"}` | `ADMIN_TOKEN` | Closes the gate for one `restore` or `migration`. `changes` in the answer is its generation. With the `generation` of a hold that is confirmed or ten minutes old, takes that one over |
| `POST /v1/admin/gate` `{"copy":true,"generation"}` | `ADMIN_TOKEN` | Copies the deletion records from D1 and KV into the gate's object. Repeating it only adds. The answer has their number. `413` when there are more than 250,000 |
| `POST /v1/admin/gate` `{"copy":"complete","generation"}` | `ADMIN_TOKEN` | The same, and marks the copy complete: `copy_complete` in the gate's state, which a take-over keeps. Refused in the first 60 seconds of a hold, and after a restore was sent |
| `POST /v1/admin/gate/copy` `{"generation"}` | `ADMIN_TOKEN` | The copied records, identifier and expiry, only for the generation that holds the gate. Up to 10,000 at a time; `after` in the answer, sent back with the request, gives the next ones |
| `POST /v1/admin/gate` `{"release":true,"generation"}` | `ADMIN_TOKEN` | Ends the hold of a restore that never had a complete copy, and removes what was copied. The gate stays closed |
| `POST /v1/admin/gate` `{"sending":true,"generation"}` | `ADMIN_TOKEN` | Records that a restore is about to be sent. Refused without the complete copy. It stays on record, also after a take-over, until the work is confirmed |
| `POST /v1/admin/gate` `{"ready":true,"generation"}` | `ADMIN_TOKEN` | Says that the work in the database is confirmed. Refused for a restore without the complete copy, and for a migration in which a restore was begun without one. After this, `{"open":true,"generation"}` opens the gate |

The gate answers `409` to a change it refuses, and stays as it was.

How the readout counts:

- An install is one identifier. Identifiers change after at most 30 days and on reset.
- `observed` and `by_start` count every identifier in the window. `continuations` gives those that began with a reset or a rotation, and how many had a useful day.
- Everything else counts only identifiers that began with `enrollment`. `by_install`, `fail_stage`, `ttfu`, `ops_buckets`, `route` and `surface` list every value and each add up to `by_start.enrollment`. The `funnel` counts installs that reached a step on any day.
- `labels` is about the whole window, not the cohort that was asked for: how many identifiers have each label. It is the same in every cohort.
- A useful day has `useful_command`, `useful_turn` or `artifact`.
- `coverage_gaps` says what the numbers cannot show: lost sends, observations dropped because another Pylot process held the local lock or the send took too long, failures before enrollment, failures recovered the same day, enrolling again after disabling, and any day on which a limit refused reports.

The window is today and the 29 UTC days before it. Rows last 35 days, so every day of the window is complete and no figure depends on a row that is about to expire. This is what the window means for each figure:

| Figure | What it uses |
|---|---|
| `observed`, `labels` | Identifiers with at least one report in the window |
| `by_start`, `by_install` | How the identifier began, from its earliest day, even if that was before the window |
| `continuations.with_useful`, `funnel`, `route`, `surface` | What the install did on its days in the window |
| `ops_buckets` | The largest value of its days in the window |
| `ttfu` | The largest value of its useful days in the window |
| `fail_stage` | Its last day in the window: the failure it had not got past |
| `return` | Its first useful day of all, which must be in the window |

- An install that began before the window counts only with what it did inside it. It can be in `cleanup` without `ready`, and its `ttfu` is `none` once its first useful day has left the window.
- `mature_with_useful` counts installs whose first useful day is in the window and at least 14 days ago. It is the sample size for `second_useful_day_within_14d`. `not_yet_mature` counts those whose first useful day is more recent. An install whose first useful day was before the window is in none of the three. That day stays known after its own row expires, so a later useful day is never mistaken for the first.

Whatever rows are stored, these hold in every cohort:

- `funnel.artifact` ≤ `funnel.useful` ≤ `funnel.ready` ≤ `by_start.enrollment`.
- The installs with a `ttfu` other than `none` are at most `funnel.useful`.
- `second_useful_day_within_14d` ≤ `mature_with_useful`, and `mature_with_useful` plus `not_yet_mature` ≤ `funnel.useful`.
- `continuations.reset.ids` and `continuations.rotation.ids` equal their counts in `by_start`, and each `with_useful` is at most its `ids`.

The readout makes these true itself and does not rely on the rules for one report, because a stored row can be older than a rule. Such a row stays as it is, and is counted like this:

- A day with a useful result counts as `ready`, and a `ttfu` counts only on such a day.
- A first useful day counts in `return` only if the install has a useful day in the window.
- An `install` or `fail_stage` value that is not in the list counts as `unknown`. An identifier with a `start` that is not in the list counts as a `rotation`, so it is never taken for a first enrollment. One with a label that is not in the list counts as `internal`, so it is never taken for an outsider.

SQLite also keeps a value of another type than its column's, such as 0.5 or a word in a column of whole numbers. The receiver writes none, and the readout is defined for all of them. It replaces each value by what it counts as before anything else uses it, so a value that is not known never hides one that is:

- `mcp_ops` and `ttfu`: a whole number below or above the list counts as its first or last value, and anything else as the first, `0` or `none`.
- A yes or no: exactly 1 is yes, and anything else is no.
- `route` and `surface`: only their known parts count. What is then not a single value counts as `mixed` or `both`.
- A day: a row whose `day` is not a date is in no window, and a first useful day that is not a date counts as none. The earliest real one of the install's rows is the day that every figure in `return` is counted from.

No other step depends on an earlier one: an install can have `ready` or `cleanup` without `create_attempted`.

[`readout.fixture.json`](../../../packages/counts-receiver/readout.fixture.json) has 15 example installs and the readout worked out from them by hand. [`expiry.fixture.json`](../../../packages/counts-receiver/expiry.fixture.json) follows four installs day by day until their last row expires. The tests compare both with the real readout. Another test sends random reports in eight runs of 80 days and checks the relations above on every day's readout. Two more do the same for 400 sets each of random rows written straight into the database, one of them with every kind of value that SQLite can hold.

Anyone can send a valid report, so these numbers describe self-enrolled reports of unknown origin.

## Limits and cost

| Limit | Value |
|---|---|
| Requests per route, per Cloudflare location | 600 a minute |
| Reports per identifier, per Cloudflare location | 30 a minute |
| New identifiers, worldwide | 1,000 a UTC day |
| Stored reports, worldwide | 20,000 a UTC day |
| Deletions, worldwide | 1,000 a UTC day |

The first two use Cloudflare's [rate limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), keyed by route and identifier and never by address. They are approximate. The daily limits are exact, because D1 counts them in the same transaction as the decision. A deletion for an identifier that has rows is never refused by the daily limit, also after the 1,000th deletion of the day: it is done and answers `204`. The same goes for an identifier that only has a label. One that is deleted already answers `204` and stores nothing more. Only a deletion for an identifier about which the receiver has nothing is refused with `429` after the 1,000th. The limit per minute can refuse any deletion, so repeat one that was refused.

At the daily limits for a whole month, storage writes stay under 6 million D1 rows and 70,000 KV keys, and stored data under 1 GB. The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/) includes 50 million rows, 1 million keys, 5 GB of D1 and 1 GB of KV. Without any included usage left, that is about $7 a month at list prices. A Worker cannot limit how often it is called: refused requests still cost $0.30 per million beyond the 10 million included, plus CPU time. A valid report also asks the gate, and a valid deletion asks it twice, at [$0.15 per million](https://developers.cloudflare.com/durable-objects/platform/pricing/) beyond the first million.

## Run the tests

`node --test packages/counts-receiver/*.test.mjs` needs Node 22 and no install. The tests run the real Worker and SQL over SQLite.
