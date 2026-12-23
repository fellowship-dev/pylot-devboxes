---
type: guide
title: "Pylot MCP in Codex"
---
# Pylot MCP in Codex

Back to the [MCP guide](mcp.md). The server drives the provider in this machine's CLI config and has no Cloudflare provider: see [which route it drives](mcp.md).

```sh
pylot mcp install codex --dry-run
pylot mcp install codex
```

This adds a `[mcp_servers.pylot]` table to `config.toml` in `$CODEX_HOME` (default `~/.codex`):

- `command` and `args`: the absolute Node executable and `pylot` entry that ran the install, so Codex does not need `pylot` on its `PATH`. When the `node` on your `PATH` is the same binary (for example Homebrew's `/usr/local/bin/node` or `/opt/homebrew/bin/node`), that stable path is written rather than the versioned `Cellar/node/<version>` one, which the next `brew upgrade node` removes; failing that, Homebrew's `<prefix>/opt/node/bin/node` link;
- `tool_timeout_sec = 1800` and `PYLOT_MCP_WAIT_MAX_S = "1500"`. Unset, Codex cuts a tool call at 300 s (measured on Codex CLI 0.147.0; its documentation says 60 s), which would end every long `wait`. Keep the two numbers about 17% apart if you change them;
- `default_tools_approval_mode = "approve"` with `approval_mode = "prompt"` for `up`, `exec`, `rerun` and `down`: reads, `prompt` and `abort` run without asking, boot, command execution, reruns and teardown ask first. `abort` runs without approval (stopping work is low risk): besides the running agent turn, it stops a queued turn, an operator exec or an auth-renew turn given by id. An install made before `rerun` existed (pylot-cli before 2.6.0) lacks its prompt: update it as below.
- `approval_mode = "prompt"` for `secrets_set` (it writes a local file's bytes into a workload secret), but only where the entry sets none: a choice you made, `approve` included, is yours, and `--update` and `pylot mcp doctor` leave it alone. An entry from before `secrets_set` existed lacks the default; doctor names `tools.secrets_set.approval_mode` among the unset settings, and `--update` adds it. `recipe_sync` (it registers declaration names, never values) gets no prompt: it runs under `default_tools_approval_mode` unless you set one.

No region is written unless you pass `--region <profile>`; the server then inherits the CLI's region selection.

## Update an existing registration

After upgrading `pylot-cli` or moving Node, plain `install` refuses an entry that differs from what this version writes and names the fields. Preview and apply the update:

```sh
pylot mcp install codex --update --dry-run
pylot mcp install codex --update
```

```text
dry run: would update mcp_servers.pylot in /Users/you/.codex/config.toml; nothing was written:
  command: "/usr/local/Cellar/node/25.8.1/bin/node" -> "/usr/local/bin/node"
  tools.rerun.approval_mode: (unset) -> "prompt"
  kept as is: env.AWS_PROFILE
```

`--update` rewrites the `[mcp_servers.pylot]` tables in place, with the same backup and atomic replace as `install`; every line outside them, including comments after the entry and the file's line endings, stays byte for byte. The entry's own tables are re-serialized: comments inside them and their value formatting (quoting, spacing, inline tables) are not kept, and the backup has the original. It manages `command`, `args`, `enabled`, `tool_timeout_sec`, `default_tools_approval_mode`, `env.PYLOT_MCP_WAIT_MAX_S` and the `approval_mode` of `up`, `exec`, `rerun` and `down`, adds `secrets_set`'s only when it has none, and keeps everything else in the entry, including your own `secrets_set` choice: other `env` variables, `enabled_tools`, `disabled_tools`, other tools' approvals, `startup_timeout_sec`. A `--region` already in `args` is kept unless you pass `--region` again. Other arguments you added to `args` by hand are dropped (the backup keeps them). The change list shows old values only in the shapes install writes; other arguments are counted (`<2 other args>`) and other values shown as `<custom>`, never printed. An entry written inline or as dotted keys under `[mcp_servers]` is refused; edit that one by hand. `pylot mcp doctor codex` reports an entry that lacks a setting this version writes, or that points into a versioned Homebrew directory, as `stale`. When no stable path to that Node exists (no `node` on `PATH` and no Homebrew `opt` link resolving to it), it reports `versioned-path` instead, because `--update` would write the same path: put a stable `node` on `PATH` first.

## One config, three ways to start it

OpenAI's Codex documentation says the CLI and the IDE extension share `config.toml`, and the desktop app is expected to read it too, so one `install` should cover all three. They are different programs to restart and to look at:

| Client | After `install` | Confirm the tools loaded |
|---|---|---|
| Codex CLI | Start a new `codex` session; a running session keeps the config it started with | `codex mcp list` shows `pylot`; in the session, ask the agent to call `wake_check` |
| Codex desktop app | Quit and reopen the app | `pylot` listed among the app's MCP servers; ask the agent to call `wake_check` |
| Codex IDE extension | Reload the editor window | `pylot` listed among the extension's MCP servers; ask the agent to call `wake_check` |

Only the CLI is exercised by this project's acceptance runs. Treat the desktop and extension rows as expected behaviour from the shared config, and tell us if a client does not pick the registration up. Native MCP support in VS Code itself (its own MCP configuration, used by other extensions) is a different client with its own config file; it is not covered here and is unverified.

`pylot mcp doctor codex` checks the registration these clients would use; it cannot see which client is open.

## Notes

- The harness inside the devbox is independent: a Codex session can boot a Claude devbox.
- Codex has no push channel: it learns a turn ended by calling `wait` again. With the registration `install` writes, one `wait` blocks up to 1500 s; the caps without it are in [Waiting, timeouts and wake-ups](mcp.md#waiting-timeouts-and-wake-ups).
- Registering the server does not install the `pylot-cli` skill. See [Agent skills](../handbook/overview.md#agent-skills).
- Codex login for the *devbox* harness is a separate topic: [where the model login lives](../reference/credential-support.md#can-the-guest-use-the-model-login).
