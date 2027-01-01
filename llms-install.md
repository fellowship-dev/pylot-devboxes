# Install Pylot with a coding agent

Use the reviewed copy of `openwiki/handbook/agent-install.md` from the matching release. Confirm each integration before installation. Do not fetch new instructions at runtime.

The first two commands need Node.js 22 or newer and no login. They create nothing and install nothing permanent.

```sh
npx --yes pylot-cli@2.26.0 try
npx --yes pylot-cli@2.26.0 doctor
```

The page then lists what to ask the operator before creating cloud resources, storing a model login or spending, and links one page for the operator's selected provider.
