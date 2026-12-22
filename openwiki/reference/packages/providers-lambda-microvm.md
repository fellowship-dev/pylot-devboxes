---
type: reference
title: "@pylot-devboxes/provider-lambda-microvm"
---
# @pylot-devboxes/provider-lambda-microvm

`DevboxProvider` for [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html): arm64 devboxes that live up to 8 hours, with native suspend and resume.

> Status: unit-tested with mocked clients and **live-smoked end to end in us-east-1** (build → create → list → endpoint → suspend/resume → terminate).

```ts
import { createProvider } from "@pylot-devboxes/provider-lambda-microvm";

const provider = createProvider({
  region: "us-east-1",
  bucket: "<infra BucketName output>",          // build artifacts go under builds/
  stateBucket: "<optional; defaults to bucket>", // devbox metadata goes under devboxes/
  executionRoleArn: "<infra ExecutionRoleArn>",
  buildRoleArn: "<infra BuildRoleArn>",         // defaults to executionRoleArn
  namespace: "pylot-devboxes",                  // images are <namespace>-<recipe>
});
```

Other options: `client` / `s3`, `dockerfile` (`baseImage`, `nodeImage`, harness CLI pins), `hooks`, `logging`, network connectors, `authTokenMinutes`, `listConcurrency`, `onWarning`. Extras beyond `DevboxProvider`: `hostSuffix()` and `endpointForPort(devboxId, port)`.

## Capabilities

| Flag | Value | Why |
|---|---|---|
| `suspendResume` | `true` | `SuspendMicrovm` / `ResumeMicrovm` keep memory and disk |
| `explicitStop` | `true` | `TerminateMicrovm` |
| `maxLifetimeSeconds` | `28800` | `maximumDurationInSeconds` is 1–28,800 and **includes suspended time** |
| `arch` | `"arm64"` | the SDK `Architecture` enum has only `ARM_64` |

## Verb → SDK

| Verb | SDK calls | Notes |
|---|---|---|
| `buildImage` | S3 `PutObject` → `ListMicrovmImages` → `CreateMicrovmImage` / `UpdateMicrovmImage` | One image per recipe; each build is a new **version**. Repo SHAs go in the version `description`. |
| `getBuild` / `listBuilds` | `GetMicrovmImageVersion`, `ListMicrovmImages` + `ListMicrovmImageVersions` | `buildId` = `<recipe>@<imageVersion>` (versions look like `1.0`) |
| `create` | `RunMicrovm` → S3 `PutObject devboxes/<devboxId>.json` | `clientToken = devboxId`. If the metadata write fails the VM is terminated. Retrying a created id returns the same devbox. |
| `get` / `list` | S3 `GetObject` / `ListObjectsV2`, `GetMicrovm` / `ListMicrovms` | Metadata joined with live state. Accepts a devbox id or a `microvm-…` id. |
| `endpoint` / `endpointForPort` | `GetMicrovm` + `CreateMicrovmAuthToken` | Token scoped to one port; `X-aws-proxy-port` set to it |
| `suspend` / `resume` / `terminate` | `SuspendMicrovm` / `ResumeMicrovm` / `TerminateMicrovm` | terminate is idempotent and sets `terminatedAt` in the metadata |

States: `PENDING`→`booting`, `RUNNING`→`ready`, the rest map 1:1, anything else → `failed` with a warning.

## State (ADR 0006)

Running MicroVMs cannot be tagged, so `create` writes `devboxes/<devboxId>.json`: `{devboxId, providerId, recipe, harness, model, restoreFrom, createdAt, expiresAt, imageArn, imageVersion, endpointHost, tags}`. `terminate` adds `terminatedAt` and keeps the object. A running VM from one of our images (`<namespace>-*`) with no metadata is listed as **unmanaged**: its devbox id is its MicroVM id, the recipe comes from the image name, and `tags` holds `pylot-devboxes:unmanaged=true`. `terminate(<microvm id>)` removes it. VMs from other images are ignored.

The operator needs `s3:GetObject`, `s3:PutObject` and `s3:ListBucket` on `devboxes/*`. `list()` reads every metadata object and returns terminated ones too (state `terminated`), so `ls --all` shows history; callers filter with `isLiveDevbox`.

**Logs.** `logSource(devboxId)` and `buildLogSource(buildId)` return where CloudWatch has them (the CLI reads; the provider only knows the naming, observed live): one group per image, `/aws/lambda-microvms/<namespace>-<recipe>` (or the configured `logging.cloudWatch.logGroup`); build streams `<imageVersion>/<uuid>`; runtime streams `<date>/[<imageVersion>]<microvmId>`, matched by MicroVM id.

## Image (ADR 0007)

The build context zip holds `Dockerfile`, `runtime/` (the bundle), `devbox/recipe.json` (the parsed recipe: secret *names* only) and, for `source: bake`, `sources/<path>/`. `renderDockerfile` emits:

1. **First stage, owned by the recipe:** `recipe.image.dockerfile` verbatim (the caller passes its contents as `spec.dockerfile`), else `FROM --platform=linux/arm64 <image.base ?? al2023-minimal>` plus `image.steps`.
2. **Devbox layer, owned by the provider:** `USER root`; git, tar, CA certificates and a `devbox` user when missing (apt-get, or dnf/microdnf/yum with shadow-utils; `useradd`, then `adduser`); `node` and `npm` copied from `node:22-bookworm-slim` into `/opt/devbox`; pinned Claude Code and Codex CLIs; the runtime at `/opt/devbox/runtime`; the agent's PR helper `/opt/devbox/bin/devbox-pr` (a `sh` wrapper over the runtime's `dist/bin/devbox-pr.js`, linked into `/usr/local/bin`); `/opt/devbox/recipe.json`; `ENV PATH=/opt/devbox/bin:$PATH`; `EXPOSE 8080`; `CMD ["/opt/devbox/bin/tini", "-s", "--", "/opt/devbox/bin/node", "/opt/devbox/runtime/main.js"]`. PID 1 is a static arm64 `tini` (`TINI_VERSION`), downloaded from its upstream release with `ADD` and checked with `sha256sum -c` against `TINI_SHA256` before it is made executable, so it works on bases whose repos do not package tini. It reaps orphaned processes, which a node PID 1 leaves as zombies, and forwards signals to the runtime only (no `-g`), so the runtime's SIGTERM checkpoint path is unchanged. The build therefore needs to reach `github.com` once per uncached build.
3. **Bake only:** `COPY --chown=devbox:devbox sources/<path>/ /workspace/<path>/` and `ENV DEVBOX_BAKE=1`. With `bake.secrets: true` it also sets `DEVBOX_BAKE_SECRET_ID=<workload prefix><recipe>` (default `<namespace>/workloads/recipes/<recipe>`) and the pinned version the broker recorded for the build. The runtime fetches that secret through the default credential chain, so the **build role** needs `secretsmanager:GetSecretValue` on it. `/ready` may then take up to `readyTimeoutInSeconds` 3600, the API maximum. Clone images keep 900.

**The base must be glibc-based.** The copied node binary does not run on musl (Alpine). Recipes that need their own `node` first on `PATH` must call it by absolute path.

## Verified live (us-east-1, 2026-10-11)

| Fact | Evidence |
|---|---|
| `TagResource` rejects every MicroVM ARN form | M0 validation, hence ADR 0006 |
| `debian:bookworm-slim` base + the devbox layer builds, including `COPY --from=node:22-bookworm-slim` | 1 GB smoke image, version `1.0`, build under 2m50s (15 s polling) including the harness CLI install |
| Bake sources land in `/workspace/<path>` owned by `devbox` (uid 1000); `/opt/devbox/recipe.json` exists; `DEVBOX_BAKE=1` | runtime `/v1/status` from the VM |
| In-VM tools: node v22.23.3, git 2.39.5, GNU tar, `claude` 2.1.296, `codex` 0.162.1, aarch64 | same |
| `readyTimeoutInSeconds: 3600` accepted (docs: 1–3600) | bake build succeeded |
| UUID `clientToken` on `RunMicrovm` accepted | create in 0.9s, RUNNING within 1.5s |
| Endpoint host is `<uuid>.lambda-microvm.us-east-1.on.aws` = `hostSuffix()` | `RunMicrovm.endpoint` |
| An auth token for port 3000 gets 403 on 8080 | `endpointForPort` |
| Image APIs need the full image ARN | M0 validation; `create` resolves bare names |
| Suspend → SUSPENDED 0.8s, resume → RUNNING 1.4s; runtime saw `/suspend` and `/resume` hooks | smoke via `get()` polling |

## Not yet verified

- `UpdateMicrovmImage` (second build of a recipe), and an `al2023-minimal` build through the microdnf + shadow-utils branch.
- Bake with `bake.secrets`: build-role credentials inside the build VM.
- Behaviour of `ListMicrovms` with many terminated VMs (paging and retention).

## Limits

- arm64 only; 8 hours including suspended time ([ADR 0004](../../decisions/0004-persistence.md) restores past it).
- 32 GB peak memory / 32 GB disk at the 8 GB baseline; 16 KB boot payload; 50 image env vars.
- **Disk follows the baseline tier** (no API field): 0.5–2 GiB baselines get 8 GB, 4 GiB gets 16 GB and 8 GiB gets 32 GB. `buildImage` sends the smallest baseline that covers both `resources.memoryMiB` and `resources.diskGiB` (default 8, which fits every tier, so only an explicit 16 or 32 raises it), and warns when disk raised it. `diskGiB` above 32 is rejected. The baseline is fixed per image version, so a change applies on the next build. A larger baseline uses more of the account's per-region baseline-memory quota. `memoryHeadroom()` measures that quota for `up`'s preflight (`quota.ts`: ListMicrovms joined to each image version's `minimumMemoryInMiB`, against Service Quotas `lambda`/`L-CD1C0CC4` in Gigabytes, else the configured `memoryQuotaMiB`), and `ServiceQuotaExceededException` is a transient `QuotaExceededError`.
- Idle suspend counts only proxy traffic.
- No SSH. Docker-in-VM is not enabled; run recipe services as plain processes.
