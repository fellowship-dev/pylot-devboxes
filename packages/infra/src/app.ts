#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { DEFAULT_NAMESPACE, DevboxesStack } from "./stack.js";

/**
 * CDK entry point (`cdk.json` → `node dist/app.js`).
 *
 *   namespace: -c namespace=<ns>  or  PYLOT_DEVBOXES_NAMESPACE   (default pylot-devboxes)
 *   workload secrets: -c workloadSecretPrefix=<path>/             (default <ns>/workloads/recipes/)
 *   region:    -c region=<region> or  CDK_DEFAULT_REGION / AWS_REGION
 *   account:   CDK_DEFAULT_ACCOUNT (resolved by the CDK CLI from your credentials)
 *   telemetry: -c telemetrySinks=log,otlp or PYLOT_DEVBOXES_TELEMETRY_SINKS (default log)
 */
const app = new cdk.App();
const ctx = (k: string) => {
  const v = app.node.tryGetContext(k);
  return typeof v === "string" && v.length > 0 ? v : undefined;
};
const namespace = ctx("namespace") ?? process.env.PYLOT_DEVBOXES_NAMESPACE ?? DEFAULT_NAMESPACE;
const region = ctx("region") ?? process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION;
const account = process.env.CDK_DEFAULT_ACCOUNT;
const telemetrySinks = ctx("telemetrySinks") ?? process.env.PYLOT_DEVBOXES_TELEMETRY_SINKS;
const workloadSecretPrefix = ctx("workloadSecretPrefix");

new DevboxesStack(app, namespace, {
  namespace,
  ...(workloadSecretPrefix ? { workloadSecretPrefix } : {}),
  ...(telemetrySinks ? { telemetrySinks } : {}),
  ...(region || account ? { env: { ...(account ? { account } : {}), ...(region ? { region } : {}) } } : {}),
});
