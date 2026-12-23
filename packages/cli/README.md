# pylot-cli

Give your coding agent a separate computer to work on while you keep
working in your own checkout.

## Try a fix without a cloud account

With Node.js 22 or newer, run this from any directory.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz try
```

This local replay checks a real OpenSEO patch. Look for `SEO url api`
changing to `SEO URL API`. No new model turn runs or devbox starts.

npm serves 2.9.0 today, so the shorter
`npx --yes pylot-cli@2.10.0 try` fails until npm carries 2.10.0. Use the
download above.

## Start working with your own agent

Check the prerequisites on this machine.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz doctor
```

For a live task, choose [AWS](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/aws-quickstart.md)
or the [Cloudflare preview](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/cloudflare.md).
You need your own provider account and model access. Running a devbox can incur charges.

[Full CLI reference](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/reference/packages/cli.md).

Run `pylot --help` or `pylot devbox --help` for the installed version.

<a name="commands"></a>
<a name="workload-secrets"></a>
<a name="tiers-and-cost"></a>
<a name="turn-files"></a>
<a name="mcp-server"></a>
<a name="wake-ups"></a>
<a name="register-and-check"></a>
<a name="claude-code"></a>
<a name="codex"></a>
<a name="agent-skills"></a>
<a name="configuration"></a>
<a name="region-profiles"></a>
<a name="memory-quota"></a>
<a name="environment"></a>
<a name="telemetry"></a>
<a name="recipes"></a>
<a name="setup-and-readiness-failures"></a>
<a name="baked-images"></a>
<a name="environment-and-ports"></a>
<a name="forwarding"></a>
<a name="issue-to-pr-step-by-step"></a>
<a name="architecture"></a>
