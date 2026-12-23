# Install Pylot with a coding agent

Fetch the [agent setup page in OpenWiki](https://raw.githubusercontent.com/fellowship-dev/pylot-devboxes/main/openwiki/handbook/agent-install.md) and follow it from the top. It is written for an agent starting with no account, no clone and no maintainer to ask.

The first two commands need Node.js 22 or newer and no login. They create nothing and install nothing permanent.

```sh
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz try
npx --yes https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.10.0/pylot-cli-2.10.0.tgz doctor
```

Use this GitHub release download. The npm release of `pylot-cli@2.9.0` lacks the Cloudflare companion.

The page then lists what to ask the operator before creating cloud resources, storing a model login or spending, and links one page for the operator's selected provider.
