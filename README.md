# Pylot devboxes

Give your coding agent a second workspace. It can ask another agent to fix
a bug there while you keep working in your own checkout. Pylot gives you
a box ID and a turn ID so you can come back for the patch.

[See Pylot on Fellowship](https://fellowship.dev/tools/pylot) · [Español](https://fellowship.dev/es/tools/pylot)

## One small fix in OpenSEO

> Show `seo-url-api` as **SEO URL API** in reports. Write a failing test
> first. Leave the changes in the box for review.

We sent [this task](recipes/demos/claude-openseo.txt) to Claude in a
Cloudflare devbox. We threw away the first reply and sent the same request
ID again. Pylot returned the original turn. The agent only ran once for
that request.

A second workspace checked the patch against the same [OpenSEO revision](https://github.com/every-app/open-seo/tree/90ec204eea64ac7ee6347f01ddd50f3c8edbd246).
With the new test, **6 of 7 passed**. With the fix, **all 7 passed**.
Nothing was pushed upstream.

## Try a task

Run the four existing gateway tests first. You need Git and Node.js 24.
Run this in Bash from a fresh directory. It downloads Pylot and OpenSEO
and runs the tests locally. No cloud account or model login needed.

```bash
git clone https://github.com/fellowship-dev/pylot-devboxes-public.git &&
cd pylot-devboxes-public &&
git clone https://github.com/every-app/open-seo.git open-seo-demo &&
(
  cd open-seo-demo &&
  git checkout --detach 90ec204eea64ac7ee6347f01ddd50f3c8edbd246 &&
  node ../scripts/check-public-recipe.mjs openseo-maintenance --checkout
)
```

Look for `"verified":true` and `"passed":4`. Those are the baseline tests.
The agent adds the formatter tests in the remote task.

## Choose where the work runs

- **[Cloudflare preview](openwiki/handbook/cloudflare.md#setup)** runs the OpenSEO example. You'll need Workers Paid with Containers and a Claude login for the edit. The guest can use that login. Only run trusted code.
- **[AWS quickstart](openwiki/handbook/aws-quickstart.md)** sets up a workspace for Claude Code or Codex with your own AWS account and GitHub App.

See [provider support](openwiki/reference/providers.md) for the Sprites and local Microsandbox experiments.

## Run the OpenSEO edit remotely

After Cloudflare setup, return to this checkout. The default Worker doesn't
include OpenSEO. Add the OpenSEO entries from [the recipe file](recipes/cloudflare-public.json)
to the Worker's `PYLOT_CONFIG` and enable [durable usage accounting](openwiki/handbook/cloudflare.md#export-model-turns-from-a-source-build).
Then [run the demo](openwiki/guides/public-demos.md#before-allocating-anything)
to send the task, recover the turn and shut down the box.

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
