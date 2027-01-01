---
type: reference
title: "counts-receiver"
sources:
  - resource: repo://packages/counts-receiver/worker.mjs
  - resource: repo://packages/counts-receiver/store.mjs
  - resource: repo://packages/counts-receiver/payload.mjs
  - resource: repo://packages/counts-receiver/schema.sql
---
# counts-receiver

The Cloudflare Worker that receives Pylot's opt-in daily counts. A person turns the counts on in the CLI; nothing is sent before that. This page describes what happens to a report after it arrives. The source is here so that anyone can check it. It is not part of the `pylot-cli` package, and your own devboxes never need it.

The maintainers run it at `https://pylot-counts.fellowshipdev.workers.dev`, and a test copy at `https://pylot-counts-stage.fellowshipdev.workers.dev` with its own database, tokens and limits.

## What it accepts

`POST /v1/day` takes the state of one UTC day for one random identifier. The body must be JSON of at most 1,024 bytes with exactly the keys and values listed in [`payload.mjs`](../../../packages/counts-receiver/payload.mjs), sent as `application/json` with no query string, cookie or login. `day` must be the receiver's current or previous UTC day.

| Answer | Meaning |
|---|---|
| `204` | Stored, or already stored |
| `400` | Not exactly that body |
| `410` | This identifier was deleted |
| `429` | A limit was reached; nothing was stored |
| `503` | Storage did not answer |

A later report for the same day only adds to it. Booleans stay true once true, `mcp_ops` and `ttfu` keep the larger value, two different routes become `mixed`, two surfaces become `both`, and `start` and `install` keep the first value. `cli` and `fail_stage` take the last one.

`POST /v1/delete` takes `{"secret":"<64 hex>"}`. It derives the identifier from the secret, removes that identifier's rows, and refuses it for 40 days. It answers `204` whether or not rows existed.

Every other path answers `404`, and another method on these paths `405`. Errors are fixed text and repeat nothing from the request.

## What it stores

| Data | Where | Kept |
|---|---|---|
| One row per identifier and day, with the accepted values | D1 `days` | 35 days after the day |
| Weekly totals with no identifier | D1 `weekly` | 400 days |
| Deleted identifiers, so they stay deleted | KV, and D1 `deleted` | 40 days |
| Identifiers the operator marked `internal` or `synthetic` | KV, and D1 `labels` | 100 days |
| Totals per day for the limits below | D1 `counters` | 35 days |

[`schema.sql`](../../../packages/counts-receiver/schema.sql) is the whole database. There is no column for an IP address, a header, a time of day or free text. The Worker reads four headers: `content-type`, `content-length`, `authorization` and `cookie` (to refuse it). It writes no log, and its Cloudflare logs, traces, Logpush and tail consumers are off in [`wrangler.json`](../../../packages/counts-receiver/wrangler.json). Cloudflare itself handles the connection, so it sees the IP address, as it does for any site it serves.

A week is added up when its first rows reach 35 days. An identifier deleted before then is not in the week's totals. A deletion after that does not change them.

[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) keeps 30 days of recoverable history on the Workers Paid plan and cannot be turned off. During that time the maintainers could restore a database to before a deletion. KV is outside that history: after a restore, the operator runs `POST /v1/admin/reapply-deletions` before anyone reads the database, and the daily schedule does the same.

## Private operations

Each needs a bearer token held as a Worker secret. The readout token cannot change anything, and the admin token cannot read.

| Request | Token | Effect |
|---|---|---|
| `GET /v1/readout?cohort=unlabelled\|internal\|synthetic\|all` | `READOUT_TOKEN` | Totals for the last 30 UTC days |
| `POST /v1/admin/label` `{"id","label"}` | `ADMIN_TOKEN` | Marks an identifier `internal` or `synthetic`; `unlabelled` clears it |
| `POST /v1/admin/purge` `{"label"}` | `ADMIN_TOKEN` | Removes that label's rows and weekly totals, and keeps the labels |
| `POST /v1/admin/reapply-deletions` | `ADMIN_TOKEN` | Runs the daily schedule now: deletions, labels, weekly totals, expiry |

How the readout counts:

- An install is one identifier. Identifiers change every 30 days and on reset, so `observed` can count one install more than once.
- `by_start` and `by_install` use the install's first day in the window, and `fail_stage` its last day: the failure it had not got past. `ttfu` and `ops_buckets` use its largest value.
- Each of those lists, `route` and `surface` adds up to `observed`. The `funnel` counts installs that reached a step on any day.
- A useful day has `useful_command`, `useful_turn` or `artifact`. `mature_with_useful` counts installs whose first useful day is in the window and at least 14 days ago, and is the sample size for `second_useful_day_within_14d`.
- `coverage_gaps` says what the numbers cannot show, including a day on which a limit refused reports.

Anyone can send a valid report, so these numbers describe self-enrolled reports of unknown origin.

## Limits and cost

| Limit | Value |
|---|---|
| Requests per route, per Cloudflare location | 600 a minute |
| Reports per identifier, per Cloudflare location | 30 a minute |
| New identifiers, worldwide | 500 a UTC day |
| Stored reports, worldwide | 20,000 a UTC day |
| Deletions of identifiers that have no rows, worldwide | 500 a UTC day |

The first two use Cloudflare's [rate limit binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), keyed by route and identifier and never by address. They are approximate. The daily limits are exact, because they are counted in the same database transaction as the report. An identifier that has rows can always be deleted.

At the daily limits for a whole month, storage writes stay near 4 million D1 rows and 31,000 KV keys, and stored data under 1 GB. The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/) includes 50 million rows, 1 million keys, 5 GB of D1 and 1 GB of KV. Without any included usage left, that is about $5 a month at list prices. A Worker cannot limit how often it is called: refused requests still cost $0.30 per million beyond the 10 million included, plus CPU time.

## Run the tests

`node --test packages/counts-receiver/*.test.mjs` needs Node 22 and no install. The tests run the real Worker and SQL over SQLite.
