#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { LOCAL_WORKSPACE_MODE, RUNTIME_PORT, parseRecipe } from "@pylot-devboxes/core";
import type { CodexProxyBackend } from "./harnesses.js";
import { AGENT_HOME, AGENT_USER, createHarness, harnessCliInstalled, resolveAgentUser } from "./agent.js";
import { bakeSecretPin, fetchRecipeSecrets, type AwsFetch } from "./aws.js";
import { brokerSubmitter } from "./context-submit.js";
import { BrokerClient } from "./broker-client.js";
import { envSecretNames } from "./bake.js";
import { CredentialProxy } from "./credential-proxy.js";
import { validateBootPayload } from "./hooks.js";
import { DevboxRuntime } from "./runtime.js";
import { createRuntimeServer } from "./server.js";
import { readBuildVersion } from "./build-info.js";
import { PresignedStore } from "./store.js";
import { consoleLogger, imageEnvironment, nodeExec, nodeFs, run, takeRuntimeApiToken } from "./system.js";

/**
 * Process entry point (the image's CMD, via the bundle's main.js shim). Wires
 * real implementations; never imported by tests. Boot starts when the /run
 * hook delivers the payload, or immediately from DEVBOX_BOOT_PAYLOAD for
 * local runs. Until then the runtime is in phase "waiting". During an image
 * build with DEVBOX_BAKE=1 (and no payload) it bakes the recipe in
 * DEVBOX_RECIPE_FILE first; `/ready` answers 503 until that is done.
 */

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function main(): Promise<void> {
  const env = process.env;
  // First, before anything spawns: the local provider's bearer never reaches the agent's environment.
  const apiToken = takeRuntimeApiToken(env);
  const runDir = env.DEVBOX_RUN_DIR ?? "/run/devbox";
  // Legacy `github: helper` only; the supervisor adds DEVBOX_PROXY_URL in front.
  const helperScript = fileURLToPath(new URL("./bin/git-credential-devbox.js", import.meta.url));
  const credentialHelper = `${shellQuote(process.execPath)} ${shellQuote(helperScript)}`;

  // As root, the agent runs as the image's non-root user; otherwise as ourselves.
  const user = await resolveAgentUser(nodeExec, process.getuid?.() === 0);
  const codexProxyBackend = env.DEVBOX_CODEX_PROXY_BACKEND === "chatgpt" ? ("chatgpt" as CodexProxyBackend) : undefined;
  const baseEnv = imageEnvironment(env);
  if (user) Object.assign(baseEnv, { USER: AGENT_USER, LOGNAME: AGENT_USER });

  const version = await readBuildVersion();
  const runtime = new DevboxRuntime({
    version,
    exec: nodeExec,
    fs: nodeFs,
    logger: consoleLogger,
    // The boot payload decides; the image env var remains as an override for local runs.
    harnessFactory: (id, u, payload) => createHarness(id, u, { codexProxyBackend: payload?.codexBackend === "chatgpt" ? "chatgpt" : codexProxyBackend }),
    // KTD12: an image carries only its recipe's harness set; an older CLI may boot it with another. Fail boot, not the first turn.
    harnessInstalled: (id) => harnessCliInstalled(id, baseEnv.PATH),
    brokerFactory: (p) => new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken }),
    // Root process, 127.0.0.1 only: the agent reaches GitHub and proxied secrets without holding them.
    proxyFactory: (p) =>
      new CredentialProxy({
        broker: new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken, timeoutMs: 30_000 }),
        repos: p.repos.map((r) => r.repo),
        github: p.github ?? "proxy",
        logger: consoleLogger,
      }),
    storeFactory: (p) => new PresignedStore(new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken })),
    config: {
      workspace: env.DEVBOX_WORKSPACE ?? "/workspace",
      home: user ? AGENT_HOME : (env.HOME ?? homedir()),
      runDir,
      ...(env.DEVBOX_STATE_DIR ? { stateDir: env.DEVBOX_STATE_DIR } : {}),
      credentialHelper,
      ...(env.DEVBOX_BOOT_BUDGET_SECONDS ? { bootBudgetMs: Number(env.DEVBOX_BOOT_BUDGET_SECONDS) * 1000 } : {}),
      baseEnv,
      user,
    },
    ...(env.DEVBOX_IDLE_PERSIST_SECONDS ? { idlePersistMs: Number(env.DEVBOX_IDLE_PERSIST_SECONDS) * 1000 } : {}),
    // One TurnRecord per finished turn: a JSON line on stdout and a POST to the broker (ADR 0008).
    turnTelemetry: (p) => {
      const durable = env.DEVBOX_DURABLE_USAGE === "1";
      const broker = new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken, timeoutMs: durable ? 2000 : undefined });
      return { durable, write: (line) => void process.stdout.write(line),
        report: (record) => durable ? broker.reportDurableTurn(record) : broker.reportTurn(record) };
    },
    // Agent traces (ADR 0008): used only when the boot payload enables capture (or the legacy telemetry: true).
    traceWriter: (line) => void process.stdout.write(line),
    skillSubmitter: (p) => {
      const broker = new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken, timeoutMs: 2000 });
      return (events) => broker.reportSkills(events);
    },
    // Private bundles go to the operator's own bucket through the broker, never to stdout or a sink.
    contextSubmitter: (p) => {
      const broker = new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken });
      return brokerSubmitter((bundle) => broker.reportContext(bundle));
    },
    debugSubmitter: (p) => {
      const broker = new BrokerClient({ brokerUrl: p.brokerUrl, sessionToken: p.sessionToken });
      return brokerSubmitter((bundle) => broker.reportDebug(bundle));
    },
  });

  const server = createRuntimeServer({
    runtime,
    logger: consoleLogger,
    ...(apiToken ? { apiToken } : {}),
    hooks: {
      validate: async () => {
        for (const bin of ["git", "tar"]) {
          try {
            await run(nodeExec, bin, ["--version"]);
          } catch (err) {
            return `${bin} unavailable: ${(err as Error).message}`;
          }
        }
        return undefined;
      },
    },
  });

  // Node never reaps orphans reparented to it; images run an init (tini) as PID 1 for that.
  if (process.pid === 1) consoleLogger.error("runtime is PID 1 without an init: orphaned processes will stay as zombies");

  const port = Number(env.RUNTIME_PORT ?? RUNTIME_PORT);
  server.listen(port, () => consoleLogger.info("runtime listening", { port, agentUser: user ? AGENT_USER : undefined }));

  if (env.DEVBOX_BOOT_PAYLOAD) {
    const payload = JSON.parse(env.DEVBOX_BOOT_PAYLOAD);
    delete env.DEVBOX_BOOT_PAYLOAD; // keep the session token out of child process environments
    if (payload?.mode === LOCAL_WORKSPACE_MODE) {
      if (!apiToken || typeof payload.devboxId !== "string" || payload.devboxId !== env.DEVBOX_ID) {
        throw new Error("local workspace requires a runtime bearer and matching devbox ID");
      }
      runtime.startLocalWorkspace({ mode: LOCAL_WORKSPACE_MODE, devboxId: payload.devboxId, ...(payload.agent === "claude" || payload.agent === "codex" ? { agent: payload.agent } : {}) });
    } else {
      runtime.start(validateBootPayload(payload));
    }
  } else if (env.DEVBOX_BAKE === "1") {
    const recipeFile = env.DEVBOX_RECIPE_FILE ?? "/opt/devbox/recipe.json";
    runtime.bake(async () => parseRecipe(JSON.parse(await readFile(recipeFile, "utf8"))), {
      // Only at the version the build recorded (bakeSecretPin refuses an unpinned id, as a failed secrets step).
      ...(env.DEVBOX_BAKE_SECRET_ID
        ? {
            secrets: async (r) => {
              const pin = bakeSecretPin(env)!;
              return fetchRecipeSecrets(pin.secretId, envSecretNames(r), { env, fetch: globalThis.fetch as unknown as AwsFetch, versionId: pin.versionId });
            },
          }
        : {}),
      ...(env.DEVBOX_HOST_SUFFIX ? { hostSuffix: env.DEVBOX_HOST_SUFFIX } : {}),
      ...(env.DEVBOX_BAKE_BUDGET_SECONDS ? { budgetMs: Number(env.DEVBOX_BAKE_BUDGET_SECONDS) * 1000 } : {}),
    });
  }

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    consoleLogger.info("shutting down", { signal });
    void runtime.checkpoint("shutdown").finally(() => server.close(() => process.exit(0)));
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // Behind tini the runtime is no longer PID 1, so the kernel stops ignoring
  // signals it has no handler for. Keep SIGHUP harmless, as it was at PID 1.
  // (oom_score_adj is deliberately left alone: children would inherit it.)
  process.on("SIGHUP", () => consoleLogger.info("ignoring SIGHUP"));
}

main().catch((err: Error) => {
  consoleLogger.error("runtime failed to start", { error: err.message });
  process.exit(1);
});
