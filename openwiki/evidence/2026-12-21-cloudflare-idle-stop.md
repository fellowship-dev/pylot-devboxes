---
type: evidence
title: "Cloudflare devboxes stop about a minute after the last request"
sources:
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://openwiki/handbook/cloudflare.md
---
# Cloudflare devboxes stop about a minute after the last request

Status: **open**, top priority as of December 21, 2026.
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

## Acceptance for a fix

Boot a box, start a background job that writes a timestamp every 10 s for
10 minutes, then send no requests for 10 minutes. The box must still be
running, the job must have finished, and `down` must still stop it. A box must
still stop at its lifetime cap.
