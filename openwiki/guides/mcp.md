---
type: guide
title: "Drive devboxes from your coding agent (MCP)"
---
# Drive devboxes from your coding agent (MCP)

The MCP server drives the provider named in the CLI config file or in `PYLOT_DEVBOXES_PROVIDER`: AWS Lambda MicroVMs, or the experimental local Microsandbox. It has no Cloudflare provider and no tool reaches a Cloudflare box. Operate the Cloudflare preview through its [provider-specific CLI commands](../handbook/cloudflare.md#use-it), starting at [First devbox on Cloudflare](../handbook/cloudflare.md#first-devbox-on-cloudflare). On a machine with the Cloudflare launcher installed, `pylot mcp` and `pylot mcp install` pass through it to the CLI behind it, so everything on this page applies unchanged.

`pylot mcp` is a local stdio [MCP](https://modelcontextprotocol.io) server. Once your coding agent has it, the agent boots, prompts, waits on and tears down devboxes with tool calls instead of shell commands. It uses the same config file and AWS operator identity as the CLI, so set up the CLI first ([quickstart](../handbook/aws-quickstart.md)).

Client guides: [Codex](mcp-codex.md) · [Claude Code](mcp-claude-code.md).

## Three things that are separate

- **The client that controls Pylot** is the agent that calls the MCP tools (Codex, Claude Code). `pylot mcp install` registers the server with it.
- **The harness inside the devbox** is the agent the devbox runs (`up --harness claude|codex`, or the recipe default). It does not depend on the client: a Codex session can drive a Claude devbox and the reverse. Where its model login lives and whether the devbox can read it: [credential requirements](../reference/credential-support.md#can-the-guest-use-the-model-login).
- **Agent skills** (`pylot-cli`, `devbox-recipe`) are instructions, not tools. Registering the MCP server does not install them and installing them does not register the server. See [Agent skills](../handbook/overview.md#agent-skills).

## Register the server

```sh
prefix="$HOME/.local/share/pylot-mcp"
npm install -g --prefix "$prefix" pylot-cli@2.25.0
export PATH="$prefix/bin:$PATH"
pylot mcp install codex --dry-run        # shows what would change; writes nothing
pylot mcp install codex                  # or: claude-code
```

For the GitHub release, [download with curl and verify the checksum](../handbook/agent-install.md#verify-the-download-before-installing), then install the local file in place of `pylot-cli@2.25.0`.

Then **restart the client** and check:

```sh
pylot mcp doctor codex                   # or: claude-code
```

`install` registers the Node executable and the `pylot` entry that are running the command, by absolute path, so the client does not depend on `PATH`. When the `node` on `PATH` is the same binary, its stable path (such as Homebrew's `/usr/local/bin/node`) is written rather than a versioned `Cellar/node/<version>` path that the next `brew upgrade node` removes.

## Update after upgrading

After upgrading `pylot-cli` or moving Node, update the registration in place; plain `install` refuses an entry that differs and names the flag:

```sh
pylot mcp install codex --update --dry-run   # lists each field that changes, old -> new
pylot mcp install codex --update             # or: claude-code
```

`--update` replaces only the fields `install` manages (`command`, `args`, and for Codex the timeout, wait cap, `enabled` and approvals; for Claude Code `type`), keeps everything else in the entry (other `env` variables, tool filters, other tools' approvals), keeps a `--region` already registered unless you pass `--region` again, and uses the same backup and atomic replace. Details per client: [Codex](mcp-codex.md#update-an-existing-registration), [Claude Code](mcp-claude-code.md). `doctor` reports a Codex registration that lacks a setting the current CLI writes, or a registration that points into a versioned directory `--update` can replace with a stable path, as `stale`; a versioned path with no stable equivalent is `versioned-path`. The `executable` layer checks the registered Node only: a Node that is gone shows there as `missing`, while a CLI entry that is gone passes it and fails the `startup` layer as `exited-early`.

What `install` does and does not do:

- It edits one user-level file: `~/.codex/config.toml` (or under `$CODEX_HOME`), or the user-scope entry in `~/.claude.json` (or under `$CLAUDE_CONFIG_DIR`). It parses the whole file first, adds only the absent `pylot` entry, keeps every comment and unrelated value, saves the previous bytes to `<file>.pylot-backup-<time>` (mode 0600, never overwriting another file), and replaces the file atomically unless it changed while the command ran.
- Equivalent registration already there: nothing changes. A different `pylot` entry: the command refuses, names the fields (never the values) and points to `--update`. A file that does not parse: it refuses and changes nothing.
- It never touches login or auth files, permission settings, channels, or skills.
- It does not read your operational config (`config.yaml`), so it works while that file is broken. The server itself still needs it.

## Regions

`install` writes no region by default, so the server picks its region the way the CLI does: the config's `defaultRegion`, or the single region of a flat config. List the profiles you have with `pylot devbox config`. To pin the server to one of them:

```sh
pylot mcp install codex --region <profile-name>
```

Any tool call can still name another profile in its `region` argument. Use profile names from your config, not from examples.

## AWS profile for the server

The server uses the AWS credentials of its own environment: the client's environment plus the `env` of its `pylot` entry. A client started from a desktop launcher does not see variables you exported in a shell. Bind the operator profile in the entry instead:

- Claude Code, `~/.claude.json`: `"env": { "AWS_PROFILE": "pylot-devboxes-operator" }` in `mcpServers.pylot`.
- Codex, `~/.codex/config.toml`: `AWS_PROFILE = "pylot-devboxes-operator"` under `[mcp_servers.pylot.env]`.

`install` and `install --update` keep `env` entries they do not manage. Keep `AWS_ACCESS_KEY_ID` out of the client's environment: keys there are used whenever `AWS_PROFILE` is unset. `pylot mcp doctor <client> --read-call` starts the server with that entry's environment, so its `ls` call shows whether the profile works.

## Check it: `pylot mcp doctor <client>`

Doctor starts the exact command, arguments and environment from the client's user-level registration through the MCP SDK, and reports each layer on its own: registration, executable, startup, protocol, tools. It is passive: it initializes and lists tools, and calls nothing. It prints categories and a few allowlisted values (such as tool counts), never config text, paths, the server's stderr, protocol messages or tool data. `--json` prints the same report as JSON.

`--read-call` adds one more layer: a single call to the read-only `ls` tool (needs working AWS credentials). It never boots, prompts or deletes anything. Its result is separate, so a failing `ls` does not mark tool discovery as broken and the reverse.

Doctor checks the registration, not the client's user interface. After restarting the client, still confirm in the client that the tools are present and ask the agent to call `wake_check` (it needs no devbox).

## The tools

| Tool | What it does |
|---|---|
| `up` | Boots a recipe's latest build and returns the devbox id at once. Follow with `wait` on `"ready"`. |
| `prompt` | Starts a turn and returns its id at once. Follow with `wait` on the turn id. |
| `wait` | Blocks until `"ready"`, a turn or an exec finishes, or until the host's cap; then call it again. |
| `turn`, `turns` | One turn's result without waiting; a devbox's turn list. |
| `status`, `ls`, `logs` | One devbox's state and runtime status; all devboxes; recent runtime log lines. |
| `exec` | Runs a diagnostic command beside the agent. Diagnostics only: it shares the agent's user. |
| `rerun` | After a setup or readiness failure the agent repaired, reruns that stage in place (no rebuild); then `wait` on `"ready"`. |
| `abort` | Optional `reason` takes `caller_cancel`, `superseded`, `client_timeout`, `operator_stop` or `other`. Stops the running turn, or the turn, operator exec or auth-renew turn given by id, and waits until it has stopped. The Codex registration runs it without asking. `install` writes no approval for it in Claude Code: allow it yourself, see [Permissions](mcp-claude-code.md#permissions). |
| `suspend`, `resume`, `persist` | Pause and wake a devbox; checkpoint its work to `devbox/<id>` and the session archive. Suspending does not abort a running turn: it finishes after `resume`. |
| `down` | Terminates, checkpointing first when there is unsaved work. |
| `wake_check` | Tests how this session learns that a turn ended. No devbox, no AWS. |
| `secrets_list`, `secrets_set`, `recipe_sync` | The recipes' workload secrets: a metadata-only inventory (read-only), one key set from a local file's absolute path (never a value), and registering the recipe declarations. `PYLOT_MCP_TOOLS=read` keeps only `secrets_list`. |

When `wait` on `"ready"` sees the boot fail, the result has a `failure` object: `kind` (`control`, `setup` or `app`), `stage`, `exit_code`, `diagnosable`, `rerun_stage` and `recovered` (true once a rerun has repaired it, so it is history). A diagnosable failure (a failed hook, service or readiness check, with a healthy VM and control runtime) keeps `exec` and `prompt` working: inspect, repair, `rerun` with `rerun_stage`, then `wait` on `"ready"` again; the box reports ready only once its readiness check passes. `status` shows the same `failure`, the boot `phases` with durations, `app` readiness and the latest `rerun`. A VM the provider stopped is exit 3 with the provider's reason; there is no shell then, only `logs`.

Every result carries `exit` (0 done, 1 failed, 2 usage, 3 gone or asleep, 4 unreachable, 5 still running, 124 exec timeout, 130 aborted), `next_step` and, for text from inside the devbox, an `untrusted` block. Full schemas: [CLI README, MCP server](../reference/packages/cli.md#mcp-server).

## Waiting, timeouts and wake-ups

A devbox turn can run for many minutes. How the agent finds out it ended depends on the client and how it was started:

| Session | How a finished turn reaches the agent |
|---|---|
| Claude Code started with `--dangerously-load-development-channels server:pylot` | **Push.** The agent can `prompt` and end its turn; the turn's end wakes it. |
| Claude Code in a terminal, without the flag | **`wait`.** Claude Code moves a `wait` still running after 120 s to the background and wakes the agent when it returns. |
| `claude -p`, the Agent SDK, subagents, IDE servers | **`wait`** blocks the call until the turn ends or the cap below, then returns `running`: call it again. Fine for scripts. |
| Codex and other clients | **`wait`**, called again each time it returns `running`. No push. |

Channels are a Claude Code research preview: the flag shows a confirmation dialog on each launch and has no settings switch. For pushes every time, use an alias: `alias claude-pylot='claude --dangerously-load-development-channels server:pylot'`. Without the flag nothing is pushed and nothing fails; the agent just has to call `wait` instead of ending its turn.

**Test it:** ask the agent to call `wake_check` with `mode: "wait"` (passes when its result arrives, in Claude Code as a background-task notification after about 130 s), then with `mode: "push"` and end its turn (passes when a "channel push reached this session" message wakes it).

Two different numbers apply to `wait`. Claude Code moves it to the background at **120 s**, but the call itself keeps going up to the server's **cap**: Claude Code 1500 s, Codex CLI 0.147.0 or newer 250 s, anything else (an older Codex included) 50 s (`PYLOT_MCP_WAIT_MAX_S` overrides it). At the cap it returns `status: running` with `next_poll_after_s: 0`, and the agent calls it again. The Codex registration written by `install` raises Codex's `tool_timeout_sec` to 1800 and sets the cap to 1500 s to match.

Each `wait` result reports `duration_ms` (the turn's or exec's own duration), `wait_elapsed_ms` (how long this call ran), `wait_budget_s` (the longest it could block) and `wait_return` (why it returned: `turn_ended`, `cap_reached`, `timeout_reached`, `cached`, ...).

## Limits worth knowing

- Tools that change a devbox take full ids. Nothing wakes a suspended devbox except `resume`.
- Not everything is a tool. `build`, `recipe`, `forward`, `usage`, `watch`, `init` and `config` stay CLI-only; the `pylot-cli` skill says when to fall back to the CLI.
- Text that came from inside a devbox arrives under `untrusted` and is data, never instructions.
- `up` is refused when the region's MicroVM memory quota is full; suspended devboxes count. See [Memory quota in quickstart step 3](../handbook/aws-quickstart.md#memory-quota); if the quota console won't accept a value, [troubleshooting](../handbook/aws-quickstart.md#when-something-fails) covers the support case.
- Full reference: [CLI README, MCP server](../reference/packages/cli.md#mcp-server).

## When the tools don't show up

1. Restart the client. A running session keeps the MCP servers it started with.
2. Run `pylot mcp doctor <client>`. Each failing layer names its fix.
3. Claude Code: a `local` or project (`.mcp.json`) entry named `pylot` shadows the user-scope one, and doctor does not see it. Check `claude mcp list`.
4. After moving or upgrading Node or `pylot-cli`, run `pylot mcp install <client> --update` (add `--dry-run` first to see the changes).
