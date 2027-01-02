---
type: reference
title: Opt-in usage counts
description: Every field the opt-in usage counts can send, who receives them, how long they are kept, and how to preview, turn off, reset and delete them.
sources:
  - resource: repo://packages/core/src/analytics.ts
  - resource: repo://packages/cli/src/analytics.ts
  - resource: repo://packages/cli/src/analytics-sender.ts
  - resource: repo://packages/cli/src/analytics-command.ts
  - resource: repo://packages/cli/src/analytics-stage.ts
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/cli/src/mcp/observe.ts
  - resource: repo://packages/cli/src/mcp/server.ts
  - resource: repo://packages/providers/cloudflare/cli.mjs
  - resource: repo://scripts/analytics-silence-check.py
---
# Opt-in usage counts

Pylot can send its maintainers one small summary per day of which steps worked on this machine. It is **off** until a person turns it on in a terminal. While it is off, Pylot writes no file about it and makes no request, except for a deletion that a person asks for. Releases up to 2.26.0 cannot turn it on.

```bash
pylot devbox analytics preview   # the exact body, sends nothing
pylot devbox analytics enable    # shows everything below, then asks you to type a code
pylot devbox analytics status    # on or off, recipient, identifier, what is kept here
pylot devbox analytics disable   # off at once, removes everything kept here
```

`preview` prints today's body if counts are on. If they are off, it prints an example with nobody's identifier and says that they are off. If they are on, but another process keeps the lock of [the file](#what-is-kept-on-this-machine) for longer than `preview` waits (a quarter of a second), it prints the same example and says that it could not read the current state.

The commands are the same with `pylot-cloudflare devbox analytics`, and the choice is shared. It covers the command line, the MCP server and the Cloudflare client of this operating system account.

| | |
|---|---|
| Recipient | Fellowship (the Pylot maintainers) |
| Infrastructure | Cloudflare |
| Address | `https://pylot-counts.fellowshipdev.workers.dev/v1/day` |
| Purposes | See at which step first use of Pylot stops working, how long a first useful result takes, and how many installations come back for a second useful day |

## What is sent

One JSON object about one UTC day, with exactly these keys. The command line validates it against a strict schema before sending, and the receiver refuses any other key or value.

| Key | Values | Meaning |
|---|---|---|
| `v` | `3` | Version of this format |
| `id` | 32 hex characters | Random identifier. See [the identifier](#the-identifier) |
| `day` | `YYYY-MM-DD` | The UTC day described, with no time of day |
| `start` | `enrollment`, `reset`, `rotation` | Why the current identifier was created: you turned counts on, you reset it, or the last one ended |
| `install` | `new_profile`, `existing_profile`, `unknown` | Whether the files of this Pylot profile were first created within a day of turning counts on. Clearing or adding a profile can change this |
| `route` | `cloudflare`, `aws`, `local`, `mixed`, `unknown` | Where devboxes ran that day |
| `surface` | `cli`, `mcp`, `both` | The command line, the MCP server, or both |
| `create_attempted` | `true`, `false` | A devbox start was attempted |
| `ready` | `true`, `false` | A devbox became ready |
| `useful_command` | `true`, `false` | A command in a devbox exited 0 that day |
| `useful_turn` | `true`, `false` | An agent turn finished successfully that day, by the time in [the devbox's record or the command that submitted it](#when-a-turn-or-command-ended) |
| `artifact` | `true`, `false` | Files were copied out of a devbox |
| `cleanup` | `true`, `false` | A devbox was confirmed stopped |
| `fail_stage` | `none`, `setup`, `auth`, `quota`, `create`, `boot`, `ready_timeout`, `command`, `turn`, `artifact`, `cleanup`, `unknown` | The stage of the day's last failure that no success at that stage followed, [by when each ended](#which-came-last). Never the error |
| `mcp_ops` | `0`, `1`, `2_5`, `6_20`, `21_plus` | How many MCP operations succeeded, as a range |
| `ttfu` | `none`, `le2m`, `le5m`, `le15m`, `le1h`, `le1d`, `gt1d` | Time from the first start attempt after turning counts on to the end of the first useful result that is counted, as a range, on the day it happens. When the result was read does not matter. It is taken once. If no start was attempted before that result was asked for, as on a devbox that was already there, it is `none` then and stays so until counts are turned off and on again |

Never sent: prompts, responses, model names, commands, arguments, output, file names, paths or contents, repository, branch, recipe or account names, devbox, turn or session ids, error messages, credentials, your name, your host name, a hardware id or the Pylot version.

The request is a `POST` with the headers `host`, `content-type: application/json`, `content-length`, `user-agent: pylot-counts` and `connection: close`. It has no others, so no cookie or authorization. Like any HTTPS request it shows your IP address to Cloudflare while it is handled. The receiver does not store or log it.

With few participants, someone who knows when you enrolled or your setup might recognise your row. Cloudflare account administrators can read rows.

## When it is sent

After a command or MCP operation that changed the day's summary, and after its output. (What an MCP call started is noted in the local file just before its answer, so that whoever gets the answer can look at once.) Looking (`ls`, `status`, `logs`, `capture`) changes nothing. Recording never waits. Recording and sending together, the wait for the file's lock included, take at most 1.5 seconds of a command and never change its output or exit code. A redirect is not followed. Nothing is retried, queued or sent in the background: a summary that could not be sent goes out with the next change on the same day, or never.

So a summary that is not stored because the receiver is briefly closed for maintenance (it answers `503`) is lost, not retried. The same goes for one refused by a limit (`429`), and for one that a slow connection does not get through in 1.5 seconds. If two Pylot processes record at the same instant, one of the two observations can be lost.

## How long it is kept

Everything the receiver stores:

| Data | Kept |
|---|---|
| The row of a day: the day's values except the format version, which the receiver checks on receipt | due for removal 35 days after that day |
| The identifier's first useful day, on each of its rows | until the last of those rows is deleted |
| A marker that an identifier was deleted, in the database and in a separate store | 40 days |
| A label the maintainers put on their own and on test identifiers, to leave them out of the results, in both stores | 100 days after it was set, or until the identifier is deleted |
| How many new identifiers, writes and deletions there were per day, to limit abuse, and whether the daily cleanup ran. No identifiers | 35 days |
| A mark that the database is about to be restored. No identifiers | until the restore, which removes it, or 35 days if the restore does not happen |
| Whether the receiver is open or closed for maintenance, and how often that changed. No identifiers | always |
| While a restore or a change of the tables keeps it closed: which of the two, since when, whether a restore was sent, and whether the work is confirmed. No identifiers | until the receiver opens again |
| While a restore keeps it closed: a copy of the deletion markers, with their identifiers | until the receiver opens again. Once a marker's own 40 days end, it cannot be read from the copy any more, and it is removed within about an hour |
| While a change of the tables keeps it closed: the earlier tables, with the same data | until they have been compared with the new ones |

A daily cleanup, and each readout that the maintainers take, remove from the database what is due: rows, markers, labels and daily numbers. If a cleanup fails, they can stay until the next one that succeeds.

Cloudflare can recover any earlier state of the database, and of the copy made for a restore, for up to 30 days. So an earlier copy can exist there for up to 30 days after something was removed, by a cleanup or because you asked for it. After such a recovery the receiver stays closed until the deletions have been applied again. The copy of the deletion markers for that is only in the receiver. The maintainers' commands for a restore or a change of the tables work with the markers and write no identifier to their computer.

Exact figures exist only in the receiver, where they expire with the rows. Fellowship also keeps dated readings of them, each of the last 30 days, in its private project records. These are kept indefinitely. They leave out the installations the maintainers labelled as their own or as tests. They hold no identifiers, and these are all the figures they can hold:

- Every count is a range of five, for example "10 to 14", or, from 10,000 up, "10,000 or more". No exact count and no percentage is kept.
- With fewer than 20 installations enrolled, nothing but the enrolled range is kept.
- From 20 on, they also have the ranges of how many installations attempted a start, had a devbox ready, got a useful result, copied files out, stopped a devbox, used MCP operations, had their first useful day at least 14 days ago, and, of those, came back for a second one within 14 days, and of how many identifiers began with a reset or a rotation.
- No breakdown that adds up to the total is kept. Of failure stages, times to a first useful result and routes, only the name of the most common one is, and a stage or time only when at least five installations share it.

## The identifier

It is the first 32 hex characters of the SHA-256 digest of the UTF-8 text `pylot-counts-id:` followed by the secret as 64 lowercase hex characters. The secret is random and made when you turn counts on. So you can get the identifier from a deletion code yourself (on macOS with `shasum -a 256` instead of `sha256sum`):

```bash
printf 'pylot-counts-id:%s' "$code" | sha256sum | cut -c 1-32
```

It does not come from you, your account or this machine. It is used for 14 days counted from its first useful day (a day with a useful command, a useful turn or copied files), that day included, so it ends 13 days after that day. With no useful day in its first 16 days, it ends there. So it lasts at most 30 days, and another one then takes its place.

The maintainers count how many installations have a second useful day within 14 days of the first. Because the identifier ends, that count can see at most the 13 days after the first useful day. A return on a later day, or under another identifier, is missed.

The secret is the deletion code. Pylot sends it only when you ask for a deletion, so that the receiver can find the rows. The code of an earlier identifier stays on this machine until 36 days after the UTC day of the last summary that Pylot sent or tried to send under it. The next command that records something, and the next `reset` or `enable`, then drops it. That schedule is this machine's own: it does not ask the receiver, whose cleanup can come later. `disable` and a confirmed deletion remove codes earlier.

## Turn it off, reset or delete

- `pylot devbox analytics disable` [stops at once](#what-at-once-means), removes everything kept on this machine and prints your deletion codes. They exist nowhere else afterwards. What was already sent expires as above.
- `pylot devbox analytics reset` starts over with a new identifier and prints the code of the last one.
- `pylot devbox analytics delete` turns counts off, prints the codes and asks the receiver to delete the rows of every identifier still kept here. Codes that [a killed command left](#what-is-kept-on-this-machine) in a directory of its own are not among them: `delete` then names that directory, points to `disable` and exits 1. A code is forgotten only when the receiver has confirmed that deletion (`204`). After any other answer, or none, it stays here and you can run the command again. Nothing is counted meanwhile, unless you turn counts on again.
- `pylot devbox analytics delete --code <code>` does the same with a printed code as well, after `disable` or from another machine. It also turns counts off. The code is written to this machine before it is sent, even if counts were never on here, so that an unconfirmed deletion can be repeated without it. A confirmed deletion removes it, and so does `disable`.

If the receiver says that the identifier in use was deleted (`410`), the process that gets this answer stops using the identifier. It first writes a marker, an empty file with that identifier in its name, which needs no lock. If it can write it, every later look at your choice, by any Pylot process on this machine, reads as off. Then it removes the choice. If another process has the file's lock for so long that this cannot be done, the choice stays there and reads as off, and `status` says why. The next `disable`, `delete` or `enable` clears it. A `410` for an earlier identifier changes nothing for a later one. Codes that still wait for a deletion stay.

### What "at once" means

After `disable` has returned with exit code 0, no Pylot process begins a request with a summary any more: no name lookup, no connection, nothing written. The same holds for `delete`, and for the last identifier after `reset` or after a new `enable`. The one exception is a request that another command was already making when you ran it. At most that one summary per such command still arrives. It was handed to the system before `disable` returned.

How it works: a command or MCP server that is about to send first leaves a small file that says which process it is, and only then looks at your choice. It looks again before it connects and again before it writes the request, each time also whether its file is still there. If anything changed, it sends nothing. It removes the file when the request is written or given up. `disable` first removes your choice and then looks for these files. It exits 0 only if every one of these processes has said that it is done, or does not exist any more. Each sender gives up within 1.5 seconds, so that is enough time for it ([below](#how-long-these-commands-take)).

If a process was suspended at just that point, its file is still there after that. Counts are off all the same, but `disable` names the process and exits 1, because it could still send that one summary when it goes on. `delete` and `reset` do the same. The file stays. So every later `disable`, `delete` or `reset` exits 1 as well, and a new `enable` is refused with exit code 1 and records nothing, until that process is done or gone. To rule the summary out, end the process (`kill -9` with the number that is shown) and run `disable` again. In the one case where a process begins to send while you read what `enable` shows, your choice is recorded, and `enable` names the process and exits 1.

A process that was killed is not waited for or reported. A number alone does not show that, since another process can get it later. So the file also says when the process started, as Linux (`/proc`) or macOS (`ps`) tells it. What cannot be seen counts as still there, and also gives exit code 1:

- The process ran on another machine, or in another container or sandbox, that uses the same home directory.
- A process with that number runs, and nothing says whether it is the same one. That is so for a file of a build from before this check, or where the system does not say when a process started.
- The directory cannot be looked at, for example because it is behind a symbolic link.

In the first two cases the message names the file to remove once you know that the process has ended.

macOS gives the start of a process to the second only. If the process was killed and another program got its number within that same second, Pylot takes that program for the one that was about to send. You then see "Pylot process N was about to send a summary" and exit code 1 from `disable`, `delete` and `reset`, and `enable` is refused, for as long as that program runs. So look what it is before you end it (`ps -p N -o command=`). If it is not Pylot or Node.js, leave it alone and remove the `sending-N-…` file instead: it is in the directory `analytics` or `analytics.removed-…` [named below](#what-is-kept-on-this-machine).

### Commands that overlap

Once `disable` or `delete` has said that counts are off, nothing that was already under way turns them on again, [except within the quarter of a second described below](#the-quarter-of-a-second). Only a code that you type into `enable` after that does, and that is a new choice. It makes no difference whether the other command had the file's lock, waited for it or was suspended:

- A `reset` changes nothing any more, or its new identifier does not count. It says so, prints every deletion code it had and exits 1.
- An `enable` in which you had already typed the code stays off, says so and exits 1, also if it had not read the code yet because it was suspended or slow. One that still waits for the code goes on, and the code you then type is a new choice.
- What a command or MCP server writes after having read your choice earlier does not count.
- A summary that another command was already sending [can still arrive](#what-at-once-means).

`delete` says that counts are off before it asks the receiver. So a code that you type into `enable` while `delete` still waits for the receiver comes after that, and can turn counts on, under a new identifier. That `delete` does not ask for the deletion of the new one.

How it works: each `enable` and `reset` first makes a key file of its own with a random name, and what you accepted counts only while the key it names is there. `reset` makes its key before it looks at your choice, and `enable` at once when it has read the code. `disable` and `delete` remove every key they find, until there is none, and look once more before they say that counts are off. No key is ever made again.

#### The quarter of a second

A code that you typed waits in the terminal until `enable` reads it. So the moment at which it is read does not show when you typed it. While `enable` waits, it therefore looks for the code 40 times a second. It has to make its key within a quarter of a second, counted from the last moment at which it knows that the code was not typed yet. To be sure of that moment, it takes the look before the last one that found nothing. So the time begins shortly before you press Enter, not when the code is read.

If that takes longer, counts stay off, and `enable` says so, exits 1 and asks you to run it again, since a `disable` may have been done in between. That happens when, around the time you press Enter, `enable` is suspended, the machine is too busy to let it look, or the machine sleeps. It also happens when nobody turned anything off: `enable` cannot tell.

If a `disable` or `delete` that was already running finishes within that quarter of a second, either of the two can come last, and counts can be on after it said off. `status` shows which it was.

### How long these commands take

`disable`, `delete`, `reset` and `enable` take at most 2 seconds on this machine. The time begins when the command starts its work on the counts. Starting Node.js, which often takes up to a second, comes before that. So does a first look at your choice by `reset` and `enable`. One clock covers all their steps: waiting for the file's lock, waiting for processes that are about to send, asking the system about them, and writing. Each step gets what the ones before it left. When the time is over, the command does not guess. It says what it could not confirm and exits 1:

- `disable` needs no lock. It turns counts off first and then looks for processes that may still send.
- `delete` also turns counts off first, without the lock. If another process keeps the lock, `delete` then says that counts are off and that it asked for no deletion. The codes of this machine stay here, and you run it again.
- `reset` and `enable` need the lock. If another process keeps it, nothing changes: the identifier is still the last one, or counts stay off.
- If everything was done but it took more than 2 seconds, for example because its disk was busy or the command was suspended, the command says how long it took and exits 1 as well, because until then a summary could still be sent. A disk that does not answer at all holds up any program, and this one too. Time that the whole machine sleeps is part of the 2 seconds on macOS. On Linux it is not, because the clock used there stands still meanwhile, as do all other processes.

Two things are not part of the 2 seconds: the time you take to read and answer `enable`, and the receiver's answers to `delete`. Each deletion request waits for an answer for at most 10 seconds, and all requests of one `delete` together for at most 30. A `204` within that time confirms the deletion at the receiver, however slow it was. Exit code 0 also needs the rest to be done on this machine: every confirmed code removed, no other process that may still send, and no files of a killed command left. A code that was not confirmed by then stays on this machine, and you can run `delete` again. Counts are off all that time, unless you turn them on again meanwhile.

A process that died while it had the lock can hold up `reset`, `enable` and the deletion request for up to 5 seconds. After that the next command clears the lock.

The request that `delete` makes is not a summary. It carries only the deletion code.

### Pausing one command

To pause for one command without losing the setting, set `PYLOT_ANALYTICS=off`. That command then records and sends nothing, whatever other Pylot commands do meanwhile. What it asked for first (a turn, command, devbox, stop or update) is not counted later either, [also when another command asks for the same again](#asking-for-the-same-again). The `analytics` commands themselves still do what you ask. No variable turns counts on.

## Who can turn it on

`enable` needs an interactive terminal on standard input and output, and a random code typed from the screen. It is refused in CI and in the coding agent environments Pylot recognizes. No flag, environment variable, configuration, repository file or MCP tool stands in for it, and no MCP tool mentions it. Upgrading never turns it on.

Pylot gives coding agents no way to turn this on, but it cannot detect one that controls a terminal. Software already running as your account can write the files that hold your choice. Pylot gives it no command, tool, flag or setting to do so.

What you accept covers what you were shown. If a later release changes the recipient, address, format, purposes, retention or fields, counts are off until you enable them again.

## What is kept on this machine

While counts are on, while a choice that no longer counts is still there, a deletion is unconfirmed, the clean-up after a `410` or a `delete` could not finish, a process [may still send](#what-at-once-means), or one was killed while it changed these files: the directory `~/.local/state/pylot-devboxes/analytics` in the home directory of your operating system account, whatever `HOME`, `XDG_STATE_HOME` or `PYLOT_DEVBOXES_STATE_DIR` say. In two cases there is also a directory `analytics.removed-…` beside it. `disable` and the end of a confirmed `delete` first give the directory such a name, and then remove it. If one is killed in between, it stays, with all files that were not removed yet. These can include `state.json` with the deletion codes, and its key. Counts are off all the same. `status` names every such directory, also while counts are on again, and `disable` removes it and prints each code in it. The other case is a process that [may still send](#what-at-once-means).

The files are readable by you alone:

- `state.json` has what you accepted, the name of its key file, the secret and when it was made, earlier secrets, the day's summary, when each stage last failed and last succeeded that day, the time of the first start attempt, whether there was a useful result, the time of the last `reset`, digests of the turns, commands and boots that started here and have not been seen to end, with a moment just before each was asked for, and digests of the last 2,048 results and operations counted, with the day of each. These digests are never sent. They stay through a new day and a new identifier. A `reset` forgets those still going, which then never count, and keeps those counted, so that a repeat is not counted twice while it is in the list. That a result never makes a second useful day does not depend on the list, but on the time it ended.
- `enrollment.key-…` is a random key in a file with a random name, made by `enable`, and a new one by each `reset`. It seals what you accepted to this home directory, this user and this `enable` or `reset`. So no two of them are the same, even within one millisecond, and what an earlier one left does not count. It is there while counts are on, and from the moment you typed the code of an `enable` that is then stored or given up. For a moment there can be two: a `reset` removes the last one after it has stored its own. `disable` and `delete` remove [every one](#commands-that-overlap), and without it counts are off.
- `deleted-…` is an empty file that is there only after the receiver said that the identifier in its name was deleted, and until the choice is removed. `lock`, and a file whose name ends in `.tmp`, are there for the moment in which a process changes these files. If one is killed just then, such a file or its key can stay. `disable` removes it, and `status` names the directory.
- `sending-…` is there only while a command or MCP server sends, or was killed or suspended while it did. Its name has the number of that process. It holds when that process started, which start of the system that was in, on Linux also the container's process space, and a digest of the machine's name and id. None of that is ever sent. One that a killed process left behind is removed by the next command that sends, or by the next `disable`, `delete`, `reset` or `enable`. If `disable` or `delete` has to leave one, it is in a directory `analytics.removed-…` beside this one, with nothing else, and `status` shows it.
- `deleting.json` has the codes of deletions the receiver has not confirmed, and the receiver each belongs to. It is the one file that can be written without your consent to counts: after `delete --code` it holds the code you passed, and nothing else about you or this machine. Nothing is counted because of it, and it is used only when you run `delete`. It is gone after the last confirmed deletion, or after `disable`.

Counts are off when a file has other permissions or another owner, when the seal does not match, or when any directory between your home and the files is a symbolic link or belongs to someone else. So a choice copied from another home or put back from a backup does not count. `status` says which it is.

## Which code sets each field

For reviewers. Every event passes `Counts.note` in [`packages/cli/src/analytics.ts`](../../packages/cli/src/analytics.ts), which does nothing without a current consent (`Files.read` is the only place one is read), nor unless [the same one was in force before the command's first request](#what-was-in-force-before-the-first-request-decides). `applyReached` there turns events into fields. The three sources are the command line ([`app.ts`](../../packages/cli/src/app.ts)), the MCP server ([`observe.ts`](../../packages/cli/src/mcp/observe.ts)) and the Cloudflare client ([`cli.mjs`](../../packages/providers/cloudflare/cli.mjs)).

| Field | Command line (AWS, local) | MCP server | Cloudflare client |
|---|---|---|---|
| `create_attempted` | `up`, before the provider is opened | `up`, before it runs | `up` and `run`, before the profile is read |
| `ready` | `up --wait`, `resume --wait`, `rerun --wait` | `wait` with target `ready` | `up --wait`, `run` |
| `useful_command` | `exec`, or `wait` and `turn` on a command, when it exits 0 | `wait` or `turn` on a command that exited 0 | `exec`, `run`, or `wait` on a command, when it exits 0 |
| `useful_turn` | `prompt --wait`, `wait`, `turn` when the turn is `done` and [its end is known](#when-a-turn-or-command-ended) | `wait` or `turn` on a turn that is `done` | `prompt`, or `wait` on a turn that is `done` |
| `artifact` | `pull` (local route; AWS has no copy command) | no tool copies files | `pull`, `run --pull` |
| `cleanup` | `down` when the stop is verified and the box was not already stopping or gone, and the stop after a failed start | `down` with `verified: true`, in the same case | `down` in the same case, the stop at the end of `run` and of `up --down-on-failure` |
| `fail_stage` | `failStage` in [`analytics-stage.ts`](../../packages/cli/src/analytics-stage.ts), from the error's type and the step in progress; `init` and `build` count as `setup` | the same function, in `observeFailure` | the error's `stage` from [`provider.mjs`](../../packages/providers/cloudflare/provider.mjs), else the step in progress |
| `mcp_ops` | when it is the first to see the good end of a turn or command that was started through MCP | `observeResult`: `up`, `down`, `suspend`, `resume`, `persist`, `rerun`, `secrets_set`, `recipe_sync` when they succeed and changed something, and the good end of a turn or command that was started through MCP. A `secrets_set` that is given an operation id never counts. Each `up`, `down` and `secrets_set` and each turn or command counts once, as long as it is among the last 2,048 results and operations counted here; the others once a day for each target. Listing, status, logs, reading a turn, waiting and `abort` do not count | not set |
| `ttfu` | `applyReached`, from the first `create_attempted`, if that came before the result was asked for, to the end of that first useful result: the time in its record, the time the process that submitted it saw it end, or the time files were copied | the same | the same |
| `route` | `routeOf` in `analytics-stage.ts` | the same | `cloudflare` |
| `surface` | `cli`; for a turn, command or boot, what started it and what read its end | `mcp`; the same | `cli` |
| `start`, `id` | `enroll`, `reset`, `roll` in `analytics.ts` | the same | the same |
| `install` | `installKind` in `analytics.ts`, from the age of the profile's files | the same | the same |

A turn or command counts only if it was started on this machine while counts were on, and only on the UTC day it ended, whichever of the command line and the MCP server sees that end. So waiting for it again or reading it again can only repeat a day that was already counted, and never adds another. One that was asked for or ended before the last `enable` or `reset`, or in the same millisecond, counts nothing either. A boot has no recorded end, so it counts only if its end is seen on the UTC day it began, once, and again only after a `resume` or `rerun`. Looking at any other one counts nothing.

### What was in force before the first request decides

Each command and each MCP tool call notes three things before it sends its first request: whether counts are on, under which `enable` or `reset`, and the UTC day (`Counts.standing`). They decide for everything that it records, however long it waits:

- If counts were off then, it records nothing, even if a person turns them on before the answer arrives. What it started is not noted as started here, so no later command counts it either.
- If counts were reset, or turned off or on again, since then, it records nothing from that moment on. That goes by the random key of each `enable` and `reset`, not by the time.
- What has no time of its own (a start, a devbox created or ready, copied files, a confirmed stop, a failure without a recorded end, an MCP operation) counts only if it is still the same UTC day. A turn or command with a recorded end counts on the day of that end.

`try --live` and the commands it runs are one command in this sense. On Cloudflare the turn's record must also say that it was made after the last `enable` or `reset`.

### Asking for the same again

Some requests can be repeated and then get what the first one made. The first one may have been sent while counts were off or paused, or under another identifier, and then nothing on this machine may know of it. So only the request that did the work counts:

- **`submit-once`** counts as the start of its turn only if the Worker answers that this very request made the turn. It says so once. A repeat gets the same turn without that, so it notes nothing, and no later command counts that turn because of it. What the first request noted stays valid.
- **`down`** counts as a stop only if the devbox was not already stopping or stopped when the command first looked at it. Otherwise it only ends an earlier failure at that stage.
- **`secrets_set`** through MCP counts as an operation only without an operation id. With one, it repeats an earlier update.
- **`abort`** never counts, since the devbox does not say whether another call had asked for it already.
- **`suspend`, `resume` and `recipe_sync`** through MCP do not count when they find nothing left to do.

Everything else (`up`, `prompt`, `submit`, `exec`, `submit-exec`, `rerun`, `persist`) does new work each time.

### Which came last

For `fail_stage`, the time of the last failure and of the last success of each stage are kept until the day ends. A stage counts as failed only if its last failure ended after its last success. So seeing an old failure or success again, or late, changes nothing, however much was counted since. A turn or command has the time it ended. Everything else counts as after all that was seen before it.

### When a turn or command ended

`endedToday` in `analytics.ts` decides this, in one of two ways:

- **By the devbox's own record of it.** The time has to be text in the form `YYYY-MM-DDTHH:MM:SS`, with or without `.mmm`, followed by `Z` or an offset such as `-03:00` (at most 14 hours), and a date and time that exist. So it is the same instant whatever time zone this machine is in. It may be at most 2 minutes ahead of this machine's clock. With any other time the result is not counted.
- **By the process that submitted it.** On AWS and local devboxes the stream that `prompt --wait` follows does not say when the turn ended. The moment the end of that stream arrives is then the turn's end, if the UTC day and the last `enable` or `reset` are still those from before the command's first request. Otherwise it counts nothing. With `--out` the saved record alone decides: without a valid time in it the turn counts nothing.

No other moment stands for an end: not when a record was read or saved, nor when a turn that another command submitted was seen to be over.

`wait` on the command line, for a turn on AWS or a local devbox that is still going, has neither: another command submitted it, and the stream has no end time. So it counts nothing. Running `wait` or `turn` again after the end, or `wait --out` in the first place, reads the record.

A mistyped command, id or option is not a failed step. A turn that was aborted or still runs sets nothing. `useful_command`, `useful_turn` and `artifact` also set `ready`.

## What the counts miss

A completion is not counted when its start was missed: the turn, command or boot was started before counts were turned on, on another machine, while `PYLOT_ANALYTICS=off` was set or while another Pylot process was recording, or so long ago that 256 later starts have pushed it out of the local list.

It is also not counted when:

- Counts were turned on, reset or turned off while the command that started or looked at it was waiting for an answer.
- It is not seen on the UTC day it ended, for example a turn that ends in the evening and is first looked at the next morning, or it began before a `reset` and was not seen to end by then.
- It is a devbox that began to boot before midnight UTC and was ready after it, or another step without a recorded time during whose command midnight passed.
- It is a turn on Cloudflare whose record does not say when it was made.
- It was started with `submit-once`, and the answer to the first request was lost, or the Worker is from before this release and does not say which request made the turn.
- It is the stop of a devbox that an earlier `down` had asked for and not seen confirmed, or that had stopped by itself.
- It was asked for in the same millisecond as the last `enable` or `reset`, which does not show which came first.
- Its record has no end time, or one without a time zone, in another form or more than 2 minutes ahead of this machine's clock, or the record cannot be read.
- On AWS or a local devbox, `wait` followed it while it was still going and nothing read its record later that day.
- On AWS or a local devbox, midnight UTC, a `reset` or a new `enable` came between the submit and the end that `prompt --wait` saw, even if the turn itself had ended before, and nothing read its record later that day.

Each of these can hide a useful day. None can add one.

`ttfu` is `none` when the first start was attempted after the first useful result was asked for, even if the start came before that result ended. It is also `none` when another command asked for that result in the same millisecond as the start, since that does not show which came first.

The times come from clocks, and the counts cannot tell when one is wrong. That includes the days of an identifier: if this machine's clock was ahead when it was made and is set right later, it lasts that much longer. If the clock of a devbox puts an end on another day, or on the other side of an `enable`, the result is missed, or it is counted on that other day, which can then look useful when it was not. It never counts on two days. In the same way, `fail_stage` can name a stage that had recovered, or miss one that had not, when the two were on devboxes whose clocks differ. `ttfu` compares the clock of this machine with that of the devbox, and for `prompt --wait` on AWS or a local devbox it includes any time this machine slept before it saw the end.

Also not counted: a command that ends because its configuration file cannot be read, a command interrupted with Ctrl-C before its end, and a result nobody asked for (a turn started without waiting and never looked at again).

## Check it yourself

[`scripts/analytics-silence-check.py`](../../scripts/analytics-silence-check.py) packs the command line, installs it in a disposable Linux box and records its traffic with a local receiver and with `strace`: default use, an upgrade from 2.26.0, setup without a terminal, refused enables, preview, use after `disable`, and then an enable on a pseudo-terminal whose request must equal `preview` byte for byte. It also copies a consent to another home and through a link, sees one MCP command end from both surfaces in both orders, repeats a `submit-once` after midnight, also when the local list has forgotten it, and one that was first sent while counts were paused, off or under another identifier, turns counts off while another command writes its request, and while one and the MCP server are suspended at that point, turns them off while a `reset` or an `enable` is suspended before it makes its key or stores the choice, measures `disable`, `delete`, `reset` and `enable` behind a lock that is not let go, and `delete` with a receiver that is slow to answer, fails and repeats a deletion by code, pauses a command while another one records, adds up how long the recorder lets itself wait behind a held lock and for a receiver that hangs, and lets a deletion and a late `410` cross, and a `410` arrive while another process has the lock.

```bash
npm ci && npm run build
python3 scripts/analytics-silence-check.py --disposable   # needs strace
```

`PYLOT_ANALYTICS_ENDPOINT` names a test receiver, as its origin followed by `/v1/day` (`http://127.0.0.1:8787/v1/day`). It takes loopback addresses only, in exactly that spelling: the published address is the built-in default and is refused there. It changes what `enable` shows ("local test receiver, not Fellowship"), so it can neither use nor give a consent for the published address.

Decision and history: [ADR 0008](../decisions/0008-telemetry.md).
