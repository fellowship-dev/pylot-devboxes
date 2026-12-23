---
type: evidence
title: "Cloudflare devboxes stop about a minute after the last request"
sources:
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://openwiki/handbook/cloudflare.md
---
# Cloudflare devboxes stop about a minute after the last request

Status: **acceptance run passed once, on a 12-minute lease**, as of December 23, 2026.
The Worker source at tag v2.10.0 reapplies the remaining lease when Cloudflare
recreates the Durable Object around a running container (the `PonyDevbox`
constructor in [`worker.mjs`](../../packages/providers/cloudflare/worker.mjs)).
A unit test in
[`lifetime.test.mjs`](../../packages/providers/cloudflare/lifetime.test.mjs)
covers it with a mocked container.

On December 23, 2026 the [acceptance run](#acceptance-for-a-fix) was done on a
Worker that the operator's deployment record says was deployed from this
source (the Cloudflare provider is unchanged since v2.10.0), using the default `runtime-probe` recipe and its 12-minute lease.

- A tracked command wrote a timestamp every 10 s for 10 minutes. No request
  was sent to the box for 613 s. All 60 timestamps were written, the command
  exited 0 after 600.1 s, and the box was still `ready` with 56 s of lease
  left.
- `down` then stopped that box.
- A second box, started in an earlier attempt the same day, received no
  request after its first `status`. The Worker recorded it as stopped 5.5 s
  after its lease expired. That time is written when the lease alarm runs, so
  the run does not show when that container itself stopped.

What this does not show: it is one run; the lease was 12 minutes, not the 35
minutes of the report below; and the run cannot tell whether Cloudflare
recreated the Durable Object in that window, which is the case the
constructor code addresses. An earlier attempt the same day left a box
without requests for about 616 s and found it `ready`, but its writer never
started: the requested limit was longer than the remaining lease and
`submit-exec` refused it. This page does not record which Worker version the
reports below ran on.

Status recorded on December 21, 2026: **open**, top priority.
A ten-minute unattended writer reproduced early termination on a 35-minute
lease. The readback bounds the failure time. The shorter estimates below
come from agent reports.

## What happens

A Cloudflare devbox stops, and loses its uncommitted work, roughly 30 to 60
seconds after the operator's last CLI request. Background jobs running inside
the box (builds, deploys, browser runs) do not keep it alive. Anything that
stops the requests has the same effect: the operator's Mac sleeping, a dropped
connection, or an agent simply waiting on a long job.

The Lambda MicroVM provider behaves differently: it suspends after the
recipe's `idleSuspendSeconds` and keeps memory and disk.

## Observations

- December 20–21: operators reported losing about fifteen containers across
  four website recipes. A rebuild accounted for roughly ten losses. Two
  other jobs lost about five. Frequent short commands kept work alive.
  On a fourth site, every box stopped when the operator laptop slept.

## Leads, not yet verified

- `PonyDevbox.start` calls `box.setInactivityTimeout(expiresAt - now)`, so the
  code intends the container to live until its lifetime cap. The observed
  behaviour contradicts that intent.
- Possible causes to test: the Durable Object being evicted when no request
  arrives and taking its Container with it; `setInactivityTimeout` meaning
  something other than what the code assumes; or the registry lease from
  `claim(..., leaseSeconds)` (the handbook states 12-minute leases) ending the
  box early.
- Added December 23, 2026: the constructor change named in the status
  addresses the first of these causes. Whether that cause produced the
  reports above is not established.

## Acceptance for a fix

Boot a box, start a background job that writes a timestamp every 10 s for
10 minutes, then send no requests for 10 minutes. The box must still be
running, the job must have finished, and `down` must still stop it. A box must
still stop at its lifetime cap.
