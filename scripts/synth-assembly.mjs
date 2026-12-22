#!/usr/bin/env node
// Synthesizes the stack into packages/cli/assembly/, the cloud assembly that
// `pylot devbox init --deploy` deploys without a clone of this repository.
//
//   node scripts/synth-assembly.mjs        (after npm run build)
//
// The app runs directly rather than through the cdk CLI, with no account or
// region in the environment, so the template is environment-agnostic:
// AWS::Region and AWS::AccountId resolve at deploy time, in whichever account
// and region init deploys to. The context matches what the cdk CLI adds (path
// and asset metadata, version reporting), so a deployed stack diffs clean.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const app = join(ROOT, "packages/infra/dist/app.js");
const out = join(ROOT, "packages/cli/assembly");
if (!existsSync(app)) throw new Error("packages/infra is not built: run npm run build first");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const env = { ...process.env, CDK_OUTDIR: out, CDK_CONTEXT_JSON: JSON.stringify({ "aws:cdk:enable-path-metadata": true, "aws:cdk:enable-asset-metadata": true, "aws:cdk:version-reporting": true }) };
for (const k of ["AWS_REGION", "AWS_DEFAULT_REGION", "CDK_DEFAULT_ACCOUNT", "CDK_DEFAULT_REGION", "PYLOT_DEVBOXES_NAMESPACE", "PYLOT_DEVBOXES_TELEMETRY_SINKS"]) delete env[k];
execFileSync(process.execPath, [app], { cwd: join(ROOT, "packages/infra"), env, stdio: "inherit" });

const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
const stack = manifest.artifacts?.["pylot-devboxes"];
if (stack?.environment !== "aws://unknown-account/unknown-region") throw new Error(`the stack is not environment-agnostic: ${stack?.environment}`);
const template = readFileSync(join(out, "pylot-devboxes.template.json"), "utf8");
if (/\b\d{12}\b/.test(template)) throw new Error("the template contains an account id");
// Creation traces contain absolute paths on the build host. Keep deploy metadata intact.
if (stack.additionalMetadataFile !== "pylot-devboxes.metadata.json") throw new Error("Unexpected CDK stack metadata location");
const metadataPath = join(out, stack.additionalMetadataFile);
const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
for (const [path, entries] of Object.entries(metadata)) {
  metadata[path] = entries.filter(entry => entry.type !== "aws:cdk:creationStack");
}
writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
// Not read by cdk deploy.
rmSync(join(out, "validation-report.json"), { force: true });
process.stderr.write(`assembly: ${out} (${readdirSync(out).length} entries)\n`);
