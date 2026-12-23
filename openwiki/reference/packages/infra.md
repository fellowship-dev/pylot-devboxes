---
type: reference
title: "@pylot-devboxes/infra"
---
# @pylot-devboxes/infra

AWS CDK v2 app for the always-on part of pylot-devboxes: the [broker](../../../packages/broker), its secrets, the bucket, and the IAM roles Lambda MicroVMs assume.

> Status: deployed and live-checked with every release (receipts in [evidence](../../evidence)). `cdk synth` is also covered by tests.

## What the stack creates

Every named resource starts with the `namespace` (default `pylot-devboxes`). IAM role and policy names also carry the region, because IAM names are account-global, so the same namespace can be deployed in several regions of one account ([second region](../../guides/second-region.md)).

| Resource | Name | Notes |
|---|---|---|
| Lambda `broker-operator` | `<ns>-broker-operator` | Node 22, arm64, 15 s. Function URL **AWS_IAM**, buffered. `POST /v1/sessions`, `GET /v1/version`, `POST /v1/workload-secrets/{list,set,declarations,declarations/sync,builds}`. Reads `<ns>/broker/signing-keys`, `<ns>/broker/fingerprint-key` (no other role does) and `<workload prefix>*`; on `<workload prefix>*` also `DescribeSecret`, `CreateSecret`, `PutSecretValue` and `UpdateSecretVersionStage` (no `ListSecrets` anywhere); S3 get/put on `workload-secrets/*` (metadata only) with `s3:ListBucket` for that prefix. Env `BUCKET_NAME`. |
| Lambda `broker-devbox` | `<ns>-broker-devbox` | Node 22, arm64, 15 min. Function URL **NONE**, **RESPONSE_STREAM** (LLM proxy). Reads `<ns>/broker/signing-keys`, `<ns>/github-app`, `<ns>/github-token` (optional fine-grained token, used while the App is the placeholder), `<ns>/harness/*`, `<workload prefix>*`, `<ns>/telemetry/*`; writes only `<ns>/harness/codex`; S3 get/put on `sessions/*` (presigning), get/put/delete on `locks/*`, put-only on `usage/*` (turn records) and on `context/*` and `debug/*` (private context bundles and targeted debug excerpts, create-only; it never reads them back). Env `TELEMETRY_SINKS` (default `log`) plus `telemetryEnv`. Its asset is the broker plus its telemetry sink packages, staged under `node_modules/`. |
| Log groups | `/aws/lambda/<ns>-broker-*` | 30-day retention |
| Secret | `<ns>/broker/signing-keys` | `{"current": <generated>}` |
| Secret | `<ns>/broker/fingerprint-key` | `{"key": <generated>}`, retained like the signing keys: a replaced key makes earlier fingerprints incomparable |
| Secret | `<ns>/github-app` | `REPLACE_ME` placeholder; the broker returns `503 not_configured` until replaced |
| S3 bucket | generated | SSE-S3, public access blocked, TLS only, retained on update and delete (removed only when a first deployment rolls back, like the three secrets, so a retry starts clean). `sessions/` expires after 30 days, `usage/` (turn records) after 90, `context/` (private task context, present only for operators who enabled `captureContext`) after 30, `debug/` (targeted debug excerpts) after 7, `locks/codex-refresh` after 1 day (`locks/native-codex/` never expires), and `builds/` (image build contexts) after 30. |
| IAM role | `<ns>-microvm-exec-<region>` | MicroVM **execution** role: logs only. VMs reach S3 through broker-presigned URLs. |
| IAM role | `<ns>-microvm-build-<region>` | MicroVM **build** role: `builds/*` get and logs and, unless the stack sets `bakeSecrets: false`, `secretsmanager:GetSecretValue` on `<workload prefix>*` for recipes with `bake.secrets` |
| Managed policy (optional) | `OperatorContextPolicy` | `s3:GetObject` on `context/*` and `s3:ListBucket` for that prefix only (the list right is what lets S3 answer a missing object with 404 rather than 403): reading private task context (`pylot devbox export --include-context`). A separate grant so that reading metadata does not grant reading task content; attach it only to people who may read it. |
| Managed policy (optional) | `OperatorDebugPolicy` | `s3:GetObject` on `debug/*` and `s3:ListBucket` for that prefix only: reading targeted debug excerpts (`pylot devbox export --include-debug`). Separate from the context grant. |
| Managed policy | `<ns>-operator-<region>` | For operators/CI running the CLI: invoke the operator URL, drive MicroVMs named `<ns>-*`, pass the two roles, use the bucket, read and list `usage/*` (`pylot devbox usage`), read `/aws/lambda-microvms/<ns>-*` logs (`pylot devbox logs`, `builds --logs`) and set their retention (`logs:PutRetentionPolicy` on those groups, plus `logs:DescribeLogGroups` on `*`, which IAM cannot scope and which returns metadata only, so the default never replaces an existing retention), and run the documented Logs Insights trace queries and `pylot devbox export` (`logs:FilterLogEvents`, `logs:DescribeLogGroups`) (`logs:StartQuery` on those groups; `logs:GetQueryResults` and `logs:StopQuery` on `*`, which IAM cannot scope) |

Outputs (exported as `<ns>-<Output>`): `OperatorUrl`, `DevboxUrl`, `BucketName`, `ExecutionRoleArn`, `BuildRoleArn`, `WorkloadSecretPrefix`, `OperatorPolicyArn`, `OperatorContextPolicyArn`, `OperatorDebugPolicyArn`.

### Secrets layout

| Secret | Created by |
|---|---|
| `<ns>/broker/signing-keys` | stack |
| `<ns>/broker/fingerprint-key` | stack |
| `<ns>/github-app` | stack (placeholder), then a temporary administrator (`pylot devbox init --github`) |
| `<ns>/github-token` | you, optional (`{"token": "github_pat_…", "repos"?: […]}`); never reaches the VM's agent |
| `<ns>/harness/claude` | a temporary administrator (`init --claude`) |
| `<ns>/harness/codex` | a temporary administrator (`init --codex`); the broker rewrites `codexAuthJson` on refresh |
| `<workload prefix><recipe>` (default `<ns>/workloads/recipes/<recipe>`) | the operator, through the broker (`pylot secrets set`) |
| `<ns>/telemetry/<sink>` | you, optional (e.g. `otlp`: endpoint and auth headers; readable only by the devbox broker) |

Shapes: [broker README](broker.md#secrets-layout).

### Lambda MicroVMs

Both MicroVM roles trust **`lambda.amazonaws.com`** with `sts:AssumeRole` and `sts:TagSession` ([AWS docs](https://docs.aws.amazon.com/lambda/latest/dg/microvms-security.html#microvms-security-trust-policies)); override with `microvmServicePrincipal`. Log permissions cover `/aws/lambda-microvms/<ns>-*`, so the CLI must name images `<ns>-…`. Lambda writes build and runtime logs to `/aws/lambda-microvms/<image name>` (observed live). Images and runs are created by the CLI, not by this stack.

## Configuration

| Input | Source | Default |
|---|---|---|
| namespace | `-c namespace=<ns>` or `PYLOT_DEVBOXES_NAMESPACE` | `pylot-devboxes` |
| region | `-c region=<region>`, `CDK_DEFAULT_REGION` or `AWS_REGION` | CLI default |
| account | `CDK_DEFAULT_ACCOUNT` | from your credentials |
| telemetry sinks | `-c telemetrySinks=log,otlp` or `PYLOT_DEVBOXES_TELEMETRY_SINKS` | `log` |
| workload secret prefix | `-c workloadSecretPrefix=<prefix>` | `<ns>/workloads/recipes/` |

Props: `workloadSecretPrefix`, `bakeSecrets` (default true), `brokerCodePath`, `sessionRetentionDays`, `usageRetentionDays` (default 90), `contextRetentionDays` (default 30), `debugRetentionDays` (default 7), `telemetrySinks`, `telemetryEnv` (non-secret `TELEMETRY_*` variables such as `TELEMETRY_PRICES`; secrets go in `<ns>/telemetry/<sink>`), `maxSessionTtlSeconds`, `microvmServicePrincipal`. Sinks: [packages/telemetry](../../../packages/telemetry).

## Deploy

**Not yet executed against a live account.**

```
npm install && npm run build        # from the repo root
cd packages/infra
npx cdk bootstrap                   # once per account/region
npx cdk deploy -c namespace=pylot-devboxes
```

Then, outside CloudFormation (values never go in templates or git), with the same temporary administrator: `pylot devbox init --region <region> --namespace <ns>` with `--github`, `--claude` and/or `--codex` stores the platform credentials, and `--operator --retire-bootstrap-key <key id>` creates the operator (an IAM user with `OperatorPolicyArn` and its own AWS profile) and deactivates the administrator's key ([quickstart](../../handbook/aws-quickstart.md#3-set-up-a-region-pylot-devbox-init)). The operator then sets recipe secrets with `pylot secrets set`. With a role or SSO instead, attach `OperatorPolicyArn` to it yourself.

## Tests

`npx vitest run packages/infra` synthesizes the stack (no AWS calls) and asserts URL auth and invoke modes, handlers and timeouts, secret-prefix IAM scoping, the single secret write, S3 access (devbox broker only), bucket hardening, MicroVM trust policies, outputs, namespace prefixing and a resource-count snapshot.
