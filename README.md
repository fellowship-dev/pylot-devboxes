# Pylot devboxes

Give your coding agent a second workspace. It can ask another agent to fix
a bug there while you keep working in your own checkout. Pylot gives you
a box ID and a turn ID so you can come back for the patch.

[See Pylot on Fellowship](https://fellowship.dev/tools/pylot) · [Español](https://fellowship.dev/es/tools/pylot)

## Try a task

With Node.js 22 or newer, run this in any directory.

```sh
npx --yes pylot-cli@2.25.0 try
```

An agent fixed a report title in a disposable [OpenSEO checkout](https://github.com/every-app/open-seo/tree/90ec204eea64ac7ee6347f01ddd50f3c8edbd246).
This command replays its patch in memory and checks the formatter before
and after the change. You get a diff to review. Your files stay untouched.
The replay starts no remote computer and needs no login, global install or model call.

```text
Before: SEO url api (incorrect)
After:  SEO URL API (passed)
```

## Run a live task

The replay ends by printing the command that checks your setup.

```sh
npx --yes pylot-cli@2.25.0 doctor
```

The check runs locally. It cannot verify account access.

## Choose where the work runs

- **[Local workspace](openwiki/handbook/local-quickstart.md)** has no agent yet. Use it to run commands or try unfamiliar code in an experimental Linux microVM separate from your host files. Linux with KVM and Apple silicon use Node.js 22+ and Docker or Podman. The [Intel Mac preview](openwiki/handbook/local-quickstart.md#intel-macs) uses the packed client with Gondolin and QEMU. The quickstart is tested on Ubuntu with Docker. Apple silicon is untested. No cloud account is needed.
- **[Cloudflare preview](openwiki/handbook/cloudflare.md#first-devbox-on-cloudflare)** needs Workers Paid ($5/month [plus usage beyond the included limits](openwiki/handbook/cloudflare.md#usage-and-costs)), a browser sign-in that only a person can complete, Bash, Node.js 22.19+, npm, and Wrangler 4.172.1+. The live OpenSEO edit also needs a Claude login.
- **[AWS quickstart](openwiki/handbook/aws-quickstart.md)** needs an AWS account with Lambda MicroVMs, a temporary admin key and separate admin access, Node.js 22+, AWS CLI v2, a GitHub App or token, and Claude Code or Codex with a login. Budget [a few dollars a month for the stack plus devbox usage](openwiki/handbook/aws-quickstart.md#cost).

On Cloudflare and AWS, the agent signs in with your own Claude or ChatGPT login, and the code and agent inside the devbox can use and read that login. [Where the model login lives](openwiki/reference/credential-support.md) says what you can limit or revoke.

See [provider support](openwiki/reference/providers.md) for the full provider comparison.

## Run the OpenSEO edit remotely

Finish [your first Cloudflare devbox](openwiki/handbook/cloudflare.md#first-devbox-on-cloudflare)
first. The default Worker doesn't include OpenSEO. Add the OpenSEO entries from [the recipe file](recipes/cloudflare-public.json)
to the Worker's `PYLOT_CONFIG` and enable [durable usage accounting](openwiki/handbook/cloudflare.md#export-model-turns-from-a-source-build)
with the [two commands in the handbook](openwiki/handbook/cloudflare.md#set-the-recipe-map-and-usage-account).
The command below needs no clone. It reads the operator profile that setup
wrote on this machine. Authorize one billable task.

```sh
npx --yes pylot-cli@2.25.0 try --live --yes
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
