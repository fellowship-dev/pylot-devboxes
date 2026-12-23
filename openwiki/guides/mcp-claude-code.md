---
type: guide
title: "Pylot MCP in Claude Code"
---
# Pylot MCP in Claude Code

Back to the [MCP guide](mcp.md). The server drives the provider in this machine's CLI config and has no Cloudflare provider: see [which route it drives](mcp.md).

```sh
pylot mcp install claude-code --dry-run
pylot mcp install claude-code
```

This adds a stdio `pylot` entry under `mcpServers` in `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`), with the absolute Node executable and `pylot` entry that ran the install. That is **user scope**: every project on this machine. It is the same entry `claude mcp add --scope user pylot -- ...` writes. Claude Code's own default scope, if you add the server by hand, is `local` (this project only), so pass `--scope user` explicitly when you do:

```sh
claude mcp add --scope user pylot -- pylot mcp
```

No region is written unless you pass `--region <profile>`. When the `node` on your `PATH` is the same binary as the one running the install (Homebrew's `/usr/local/bin/node`, for example), that stable path is written rather than the versioned `Cellar/node/<version>` one.

After upgrading `pylot-cli` or moving Node, update the entry in place (plain `install` refuses a different one):

```sh
pylot mcp install claude-code --update --dry-run   # lists the fields that change
pylot mcp install claude-code --update
```

`--update` sets `type`, `command` and `args`, keeps the entry's `env` and any other keys, keeps a `--region` already in `args` unless you pass `--region` again, and backs the file up first like `install`. It updates only the user-scope entry: a local-scope `pylot` entry (under `projects` in `.claude.json`) or a project `.mcp.json` entry still wins in its project. `pylot mcp doctor claude-code` counts local-scope entries in a `shadowing` warning; it cannot see `.mcp.json` files.

Restart Claude Code, then confirm with `claude mcp list` or `/mcp` in a session, and run `pylot mcp doctor claude-code`. Doctor reads only the user-scope entry; a `local` or `project` (`.mcp.json`) entry named `pylot` can shadow it, which doctor does not see.

## Permissions

`install` does not edit permission settings. Annotations on the tools are hints, so set approvals yourself, for example in `~/.claude/settings.json` (reads, `prompt` and `abort` run without asking; boot, exec, rerun, teardown, secret writes and recipe sync ask). `install` writes no allow rules, so nothing from Pylot approves any tool, `abort` included: your Claude Code permission settings decide what runs without asking. The example allows `abort` because stopping work is low risk: besides the running agent turn, it stops a queued turn, an operator exec or an auth-renew turn given by id.

```json
{
  "permissions": {
    "allow": [
      "mcp__pylot__status", "mcp__pylot__ls", "mcp__pylot__turns", "mcp__pylot__turn", "mcp__pylot__logs", "mcp__pylot__wait", "mcp__pylot__wake_check", "mcp__pylot__secrets_list",
      "mcp__pylot__prompt", "mcp__pylot__abort", "mcp__pylot__suspend", "mcp__pylot__resume", "mcp__pylot__persist"
    ],
    "ask": ["mcp__pylot__up", "mcp__pylot__exec", "mcp__pylot__rerun", "mcp__pylot__down", "mcp__pylot__secrets_set", "mcp__pylot__recipe_sync"]
  }
}
```

## Waking on a turn's end (optional)

- In an interactive terminal session, a `wait` moves to the background after 120 s and wakes the agent when it returns. Under `claude -p`, the SDK, an IDE server or a subagent, `wait` blocks the call until the turn ends or the 1500 s cap, then returns `running`: call it again.
- Pushes of turn ends arrive only if Claude Code was started with `--dangerously-load-development-channels server:pylot` (and you confirm its dialog). `install` never sets this up. Without it nothing is pushed and nothing fails, so an agent should call `wait` instead of ending its turn expecting a push. Run `wake_check` to test both paths without a devbox.

## Notes

- The harness inside the devbox is independent: a Claude Code session can boot a Codex devbox. Its login is a separate topic: [where the model login lives](../reference/credential-support.md#can-the-guest-use-the-model-login).
- Registering the server does not install the `pylot-cli` skill. See [Agent skills](../handbook/overview.md#agent-skills).
