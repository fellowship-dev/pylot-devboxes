---
type: reference
title: "@pylot-devboxes/provider-microsandbox"
sources:
  - resource: repo://packages/providers/microsandbox/src/client.ts
  - resource: repo://packages/providers/microsandbox/src/provider.ts
  - resource: repo://scripts/microsandbox-smoke.mjs
  - resource: repo://scripts/microsandbox-guest.mjs
  - resource: repo://.github/workflows/microsandbox.yml
---
# @pylot-devboxes/provider-microsandbox

`DevboxProvider` that runs devboxes as local microVMs through [microsandbox](https://github.com/superradcompany/microsandbox) (npm `microsandbox` 0.7.x).

> Experimental. The [local workspace quickstart](../../handbook/local-quickstart.md) uses a baked-in recipe for command execution without a broker session, repository or agent login. Custom recipes still use the broker. The quickstart CI runs on Ubuntu 24.04. macOS is untested.

```ts
import { createProvider } from "@pylot-devboxes/provider-microsandbox";
const provider = createProvider({}); // docker + microsandbox, state in ~/.pylot-devboxes
```

Options: `client` (any `LocalSandboxClient`; default is the microsandbox adapter), `exec` (runs the OCI builder), `builder` (`"docker"` or `"podman"`), `baseImage`, `stateDir`, `bindAddress`, `autoResumeOnEndpoint`, `command`, `onWarning`. `hostSuffix()` returns `undefined`: endpoints are loopback.

## Requirements

- **Apple silicon (native arm64 Node) or Linux with KVM.** microsandbox's native addon throws on import elsewhere (e.g. `unsupported platform darwin-x64` under Rosetta). The adapter imports it lazily, so this package still loads; inject another `LocalSandboxClient` to use a different VMM.
- A working Docker or Podman installation. The provider probes Docker first and falls back to Podman. On Linux the current user needs read/write access to `/dev/kvm`.
- Install the client with npm `--include=optional` to include the native SDK. `MSB_HOME` overrides Microsandbox storage. Pylot defaults to the `m` subdirectory of its local state directory and keeps existing default Microsandbox catalogs on upgrade. `PYLOT_DEVBOXES_LOCAL_STATE_DIR` selects the CLI provider’s metadata directory (default `~/.pylot-devboxes`).

## Linux guest smoke

Run the **Microsandbox guest smoke** workflow on a disposable Ubuntu 24.04 runner.
The probe and smoke processes use the runner UID and the kvm device group. The job checks the KVM API and creates an empty VM descriptor before building. Missing
KVM or Docker fails the job as unsupported. The job uses Node 22 and the lockfile
SDK 0.7.8 with its optional platform binary.

The test imports a Docker archive, boots the adapter and runs the repository’s
Cloudflare build CLI tests in the guest. The host checks the devbox ID, source
digest, test totals and exit code over the authenticated loopback port.
It pauses and resumes the VM, compares a random process marker after wake,
then pauses again until the 60-second lifetime expires. It invokes CLI `devbox down` in a fresh process and checks that the SDK can no longer find the VM and that the provider records
termination. Only the final verified JSON line proves this sequence. This
exercise uses a test command in place of the agent runtime. No model login
or macOS support is qualified by it.

## Capabilities

| Flag | Value | Why |
|---|---|---|
| `suspendResume` | `true` | `pause()` / `resume()` keep the VM resident (memory and disk) while the host is up; not a snapshot to disk |
| `explicitStop` | `true` | `destroy({ force: true })` |
| `maxLifetimeSeconds` | unset globally | Each new VM receives its own recipe limit via SDK `maxDuration`, including paused time |
| `arch` | `"native"` | images build for the host architecture |

## Verb → SDK

| Verb | What happens |
|---|---|
| `buildImage` | Renders a Dockerfile (`renderMicrosandboxDockerfile`), unpacks the runtime bundle into `<tmp>/context/runtime/`, runs `<builder> build -t pylot-devboxes/<recipe>:<id12>` then `<builder> save`, and imports the tarball with `Image.load(archive, { tag })`. History lives in `<stateDir>/builds.json`. Failed builds are recorded with `status: "failed"` and `pylot devbox build` exits 1. |
| `getBuild` / `listBuilds` | Read `builds.json`, newest first; unknown id → `BuildNotFoundError` |
| `create` | `Sandbox.builder("pylot-devbox-<id>")` with image, cpus, memory, `detached`, `pullPolicy("never")`, `portBind("127.0.0.1", <free port>, 8080)`, env `DEVBOX_ID`, `DEVBOX_BOOT_PAYLOAD`, and `TAGS` labels (incl. model); then `execDetachedWith` launches the entrypoint with `RUNTIME_API_TOKEN` scoped to that command before `detach()`. The record (incl. `imageRef`) and token go to `devboxes.json` (mode 0600). Idempotent per live devbox id. |
| `get` / `list` | Local records merged with `Sandbox.listWith(labels)`; a labelled sandbox without a record is rebuilt from labels |
| `endpoint` | `http://127.0.0.1:<port>` with `Authorization: Bearer <token>`; auto-resumes a paused VM like Lambda |
| `suspend` / `resume` / `terminate` | `pause()` / `resume()` / `destroy({ force: true })`; terminate is idempotent and marks the record `terminatedAt` instead of deleting it (ADR 0006), so `get` reports `terminated` |

Statuses: `created`/`starting`→`booting`, `running`→`ready`, `draining`→`terminating`, `paused`→`suspended`, `stopped`→`terminating` until `down` removes the retained handle, `crashed`→`failed`. A compile-time check keeps the list equal to microsandbox's `SandboxStatus`.

## Image

Same contract as the Lambda provider, rendered by `renderMicrosandboxDockerfile` (a small duplicate; providers do not depend on each other). The recipe's first stage is `image.dockerfile` verbatim or `FROM <image.base ?? public.ecr.aws/amazonlinux/amazonlinux:2023>` + `image.steps`, built for the host arch. The devbox layer follows: git/tar/CA certificates and a `devbox` user when missing (apt-get or dnf/microdnf/yum), `node` + `npm` copied from `node:22-bookworm-slim` (glibc bases only), latest `@anthropic-ai/claude-code` and `@openai/codex`, the runtime at `/opt/devbox/runtime`, `/opt/devbox/recipe.json`, and for `source: bake` the repo sources at `/workspace/<path>`. `CMD ["/opt/devbox/bin/node", "/opt/devbox/runtime/main.js"]`. No Lambda hooks: the runtime boots from `DEVBOX_BOOT_PAYLOAD`. **There is no build snapshot locally, so `bake.script` does not run at build time** and `DEVBOX_BAKE` is not set.

The built-in `local-workspace` image uses Node from its base image and skips the agent CLI install. Its one-hour VM cap applies during pause as well.

## Verified (installed package's README and `.d.ts`)

- `Sandbox.builder` setters: `image`, `cpus`, `memory`, `detached`, `pullPolicy`, `portBind`, `envs`, `labels`, `maxDuration`, `idleTimeout` (both auto-stop). [SDK](https://github.com/superradcompany/microsandbox/tree/main/sdk/node-ts)
- `Sandbox.listWith(l => l.labels(...).cursor(...))` paginates by label; `SandboxHandle` has `status`, `pause`, `resume`, `destroy({force})`, `configJson`.
- `Image.load(path, { tag })` imports a `docker save` tarball or OCI layout; microsandbox has no Dockerfile build of its own, hence the external builder.
- The addon loads at import time and throws on unsupported platforms.

## Assumed

- `create()` does not start the image CMD itself; sandbox `envs()` reach `execDetached` jobs, which outlive `detach()`.
- Labels appear under `labels` in `configJson` (otherwise orphan reconstruction relies on the local record).
- `COPY --from=<image>` works with the chosen builder (verified on Lambda's builder, not locally).

## Limits

- Pause is resident: a host reboot or `msb` restart loses paused VMs. When `idleSuspendSeconds` is positive the provider warns that automatic idle suspension is unavailable. Use manual suspend. The SDK’s `idleTimeout` stops the guest and would lose the live session.
- The local record estimates `expiresAt` from the creation request. The host starts the lifetime timer during VM boot. Expiry stops the VM. Run `down` to remove it.
- Runtime port on loopback only; the bearer token sits in a 0600 file. Recipe `ports` are not forwarded.
- Images are host-arch: on x86_64 Linux they will not match Lambda's arm64.
- No SSH. Docker-in-VM and UDP/DNS depend on microsandbox networking; run recipe services as plain processes.

## Inspect local state safely

Use `pylot devbox ls --json` and `pylot devbox status ID --json` for inspection.
Do not print or attach the raw `devboxes.json` catalog. It can contain runtime
bearers for live guests and guests whose teardown has not been confirmed.
`pylot devbox down ID` removes the bearer from retained history after the
SDK confirms destruction. An absent result counts for a retry only when the
client can verify it is using the same SDK catalog recorded at creation.
Listing or inspecting a missing guest never removes recovery credentials.
Restore the original `MSB_HOME` before retrying `down`. Older records with
no catalog identity require a successful destroy call before scrubbing.
The next catalog access also scrubs older entries already marked terminated.

Catalog updates share an exclusive `devboxes.json.lock` directory. Retry
after other Pylot commands finish if the lock is busy. After an interrupted
writer, stop all processes that can access that Pylot state directory and
verify they have exited before using `rmdir` on the empty lock directory
inside it. If exclusive access is uncertain, leave the lock in place.

Microsandbox stores guest configuration in its own SQLite catalog under
`MSB_HOME`. Older clients included the bearer in that configuration, so the write-ahead
log can retain it after the guest and its writable disk are gone. Updated
clients scope the bearer to the runtime command. Pylot does not rewrite the SDK
database. The deleted guest no longer has a runtime endpoint for that
bearer.

For a disposable trial, set `MSB_HOME` and
`PYLOT_DEVBOXES_LOCAL_STATE_DIR` to dedicated subdirectories of a private
scratch directory before startup. Exclude the scratch directory from backups.
After successful `down`, confirm the guest is gone using the CLI, then remove
the dedicated scratch directory. Keep it and retry `down` if teardown fails.
No supported SDK operation cleans historical WAL bytes while preserving
the catalog and caches. Leave shared SDK storage alone. Directory removal does not erase existing
backups or guarantee physical erasure on disk.
