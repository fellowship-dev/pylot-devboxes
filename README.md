# Pylot devboxes

Give your coding agent a second workspace. It can ask another agent to fix
a bug there while you keep working in your own checkout. Pylot gives you
a box ID and a turn ID so you can come back for the patch.

[See Pylot on Fellowship](https://fellowship.dev/tools/pylot) · [Español](https://fellowship.dev/es/tools/pylot)

## Try a task

With Node.js 22 or newer, run this in any directory.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz try
```

An agent fixed a report title in a disposable [OpenSEO checkout](https://github.com/every-app/open-seo/tree/90ec204eea64ac7ee6347f01ddd50f3c8edbd246).
This command replays its patch in memory and checks the formatter before
and after the change. You get a diff to review. Your files stay untouched.
There’s no login, global install or model call.

```text
Before: SEO url api (incorrect)
After:  SEO URL API (passed)
```

## Run a live task

Use the same GitHub download to check your setup. The short command printed by the replay fails: npm serves 2.9.0, not 2.10.0.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz doctor
```

The check runs locally. It cannot verify account access.

## Choose where the work runs

- **[Cloudflare preview](openwiki/handbook/cloudflare.md#first-devbox-on-cloudflare)** runs the OpenSEO example. You'll need Workers Paid with Containers and a Claude login for the edit. The guest can use that login. Only run trusted code. The linked page lists the tools, limits and cost before the first deploy, then starts and stops one box.
- **[AWS quickstart](openwiki/handbook/aws-quickstart.md)** sets up a workspace for Claude Code or Codex with your own AWS account and GitHub App.

See [provider support](openwiki/reference/providers.md) for the Sprites and local Microsandbox experiments.

## Run the OpenSEO edit remotely

Finish [your first Cloudflare devbox](openwiki/handbook/cloudflare.md#first-devbox-on-cloudflare)
first. The default Worker doesn't include OpenSEO. Add the OpenSEO entries from [the recipe file](recipes/cloudflare-public.json)
to the Worker's `PYLOT_CONFIG` and enable [durable usage accounting](openwiki/handbook/cloudflare.md#export-model-turns-from-a-source-build)
with the [two commands in the handbook](openwiki/handbook/cloudflare.md#set-the-recipe-map-and-usage-account).
The command below needs no clone. It reads the operator profile that setup
wrote on this machine. Authorize one billable task.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz try --live --yes
```

This starts a fresh box, asks Claude to fix the report title, checks the
patch and tests, and stops the box. See [the manual walkthrough](openwiki/guides/public-demos.md#before-allocating-anything)
to follow individual turns and practice recovery.

## Documentation

<a name="install-with-your-agent"></a>
[Install with a coding agent](openwiki/handbook/agent-install.md).

<a name="install-by-hand"></a>
<a name="how-it-works"></a>
<a name="drive-it-from-your-coding-agent-mcp"></a>
<a name="agent-skills"></a>
<a name="cost"></a>
<a name="status-and-credentials"></a>
<a name="documentation"></a>
[How Pylot works](openwiki/handbook/overview.md) · [MCP setup](openwiki/guides/mcp.md) · [Agent skills and CLI reference](openwiki/reference/packages/cli.md)

<a name="development"></a>
[Development and checks](openwiki/handbook/contributing.md).

<a name="license"></a>
[Apache License 2.0](LICENSE).
