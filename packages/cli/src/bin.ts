#!/usr/bin/env node
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { run, type Deps } from "./app.js";
import { timerMs } from "./ops/index.js";
import { defaultCredentials, sigv4BrokerClient } from "./broker-client.js";
import { sigv4LogsClient } from "./cloudwatch.js";
import { sigv4UsageObjects } from "./usage.js";
import { accountCounts, type EnrollIo } from "./analytics.js";
import { CONFIG_KEYS, loadConfig, nodeConfigEnvironment, profileConfig, profilesOf, selectRegion, type CliConfig, type LoadedConfig, type RegionProfile } from "./config.js";
import { isMcpSetupCommand, isOfflineCommand } from "./mcp/setup-route.js";
import { stableEntryPath, stableNodePath } from "./mcp/launch-path.js";
import { bundledSkillsDir } from "./skills/install.js";
import { fileRegionCache } from "./regions.js";
import { runtimeBundler } from "./bundle.js";
import { gitLsRemoteResolver } from "./git.js";
import { loadProvider } from "./providers.js";
import { fsRecipeStore } from "./recipes.js";
import { defaultSourceFetcherFactory } from "./sources.js";
import { httpRuntimeClient } from "./runtime-client.js";
import { EXIT } from "./exit-codes.js";
import { onceResolved, runMcpServer } from "./mcp/server.js";
import { defaultStateDir } from "./state-dir.js";

// When a host has several addresses, Node 22 and 24 give each one but the last 250 ms to connect,
// too short on a slow network. 2.5 s still leaves time for a fourth address within fetch's 10 s
// connect limit. Keep a longer limit the operator set. The Cloudflare client does the same.
setDefaultAutoSelectFamilyAttemptTimeout(Math.max(2_500, getDefaultAutoSelectFamilyAttemptTimeout()));

/** Root of the installed @pylot-devboxes/runtime package (its main is dist/index.js). */
function installedRuntimeDir(): string | undefined {
  try {
    return dirname(dirname(fileURLToPath(import.meta.resolve("@pylot-devboxes/runtime"))));
  } catch {
    return undefined;
  }
}

async function main(): Promise<number> {
  const out = {
    write: (s: string) => void process.stdout.write(s),
    error: (s: string) => void process.stderr.write(s),
    color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR,
  };
  const argv = process.argv.slice(2);
  let loaded: LoadedConfig;
  if (isMcpSetupCommand(argv) || isOfflineCommand(argv)) {
    // Offline fit and client setup are independent of the operational config and must work when the operational YAML is broken: do not parse it.
    loaded = { config: { provider: "lambda-microvm", recipesDir: "./recipes" }, sources: Object.fromEntries(CONFIG_KEYS.map((k) => [k, "default"])) as LoadedConfig["sources"], file: "", fileFound: false };
  } else {
    try {
      loaded = loadConfig(nodeConfigEnvironment());
    } catch (err) {
      out.error(`error: ${(err as Error).message}\n`);
      return EXIT.FAILED;
    }
  }
  const { config } = loaded;
  const warn = (m: string) => out.error(`warning: ${m}\n`);
  const stateDir = defaultStateDir(process.env, homedir());
  const counts = accountCounts(process.env);
  const brokerFor = async (c: CliConfig) => {
    if (!c.brokerOperatorUrl) throw new Error(`brokerOperatorUrl is not configured${c.region ? ` for region ${c.region}` : ""} (see: pylot devbox config)`);
    const clientVersion = packageVersion();
    return sigv4BrokerClient({ url: c.brokerOperatorUrl, ...(c.region ? { region: c.region } : {}), ...(clientVersion ? { clientVersion } : {}), credentials: await defaultCredentials() });
  };
  const usageFor = async (c: CliConfig) => {
    if (!c.bucket || !c.region) throw new Error("bucket and region must be configured (see: pylot devbox config)");
    return sigv4UsageObjects({ bucket: c.bucket, region: c.region, credentials: await defaultCredentials() });
  };
  // Region profiles (KTD11): each region gets its own provider, broker and usage reader from its profile.
  const regional = {
    provider: (p: RegionProfile) => loadProvider(profileConfig(loaded, p), { warn, quotaCacheDir: stateDir, ...(p.memoryQuotaMiB ? { memoryQuotaMiB: p.memoryQuotaMiB } : {}) }),
    broker: (p: RegionProfile) => brokerFor(profileConfig(loaded, p)),
    usage: (p: RegionProfile) => usageFor(profileConfig(loaded, p)),
  };
  const regionCache = fileRegionCache(join(stateDir, "devbox-regions.json"));

  const deps: Deps = {
    version: packageVersion(),
    config: loaded,
    configFile: {
      read: (path) => nodeConfigEnvironment().readFile(path),
      // Atomic: a temp file beside the config, then rename, keeping the existing file's mode.
      // A symlinked config (dotfiles) is written through to its target.
      write: (link, data) => {
        let path = link;
        try {
          path = realpathSync(link);
        } catch {
          // new file
        }
        mkdirSync(dirname(path), { recursive: true });
        let mode = 0o600;
        try {
          mode = statSync(path).mode & 0o777;
        } catch {
          // new file
        }
        const tmp = `${path}.tmp-${process.pid}`;
        try {
          writeFileSync(tmp, data, { mode });
          chmodSync(tmp, mode);
          renameSync(tmp, path);
        } catch (err) {
          rmSync(tmp, { force: true });
          throw err;
        }
      },
      validate: (path, text) => void loadConfig({ ...nodeConfigEnvironment(), env: { ...process.env, PYLOT_DEVBOXES_CONFIG: path }, readFile: (p) => (p === path ? text : undefined) }),
    },
    provider: () => loadProvider(config, { warn, quotaCacheDir: stateDir }),
    broker: () => brokerFor(config),
    regional,
    regionCache,
    bundler: async () => {
      const runtimeDir = config.runtimeDir ?? installedRuntimeDir();
      if (!runtimeDir) throw new Error("cannot find @pylot-devboxes/runtime; set runtimeDir (see: pylot devbox config)");
      const version = packageVersion();
      return runtimeBundler({ runtimeDir, ...(version ? { version } : {}) });
    },
    logs: async () => {
      const credentials = await defaultCredentials();
      return (region) => sigv4LogsClient({ region, credentials });
    },
    usage: () => usageFor(config),
    exportSources: async (profiles) => {
      const credentials = await defaultCredentials();
      return profiles.map((p) => {
        const c = profileConfig(loaded, p);
        if (!c.region) throw new Error(`region profile ${p.name} has no region; export reads CloudWatch Logs and the bucket of an AWS region (see: pylot devbox config)`);
        return {
          region: c.region,
          namespace: c.namespace ?? "pylot-devboxes",
          logs: sigv4LogsClient({ region: c.region, credentials }),
          ...(c.bucket ? { objects: sigv4UsageObjects({ bucket: c.bucket, region: c.region, credentials }) } : {}),
        };
      });
    },
    ...(counts ? { analytics: { counts, io: terminal } } : {}),
    resolveSha: gitLsRemoteResolver(),
    sourceFetcher: defaultSourceFetcherFactory(),
    runtimeClient: httpRuntimeClient,
    recipes: fsRecipeStore(config.recipesDir),
    // A Node timer longer than 2^31-1 ms fires after 1 ms; clamp so a long delay never becomes an instant one.
    clock: { now: () => new Date(), sleep: (ms, signal) => sleep(timerMs(ms), undefined, signal ? { signal } : undefined) },
    out,
  };
  deps.mcpLocal = {
    env: process.env,
    home: homedir(),
    // The PATH `node` when it is this binary (e.g. /usr/local/bin/node, not the versioned Cellar path that the next brew upgrade removes).
    nodePath: stableNodePath(process.execPath, process.env.PATH),
    // This file, symlinks resolved: the installed package's dist/bin.js, unless that sits in a versioned keg (launch-path.ts).
    entry: stableEntryPath(realpathSync(fileURLToPath(import.meta.url)), process.argv[1]),
    operationalConfig: () => {
      try {
        return loadConfig(nodeConfigEnvironment()).fileFound ? "ok" : "absent";
      } catch {
        return "invalid";
      }
    },
    // Only doctor listens for Ctrl-C, and only while it runs: every other command keeps Node's default SIGINT exit.
    interrupt: () => {
      const stop = new AbortController();
      const onSigint = () => stop.abort();
      process.once("SIGINT", onSigint);
      return { signal: stop.signal, release: () => void process.off("SIGINT", onSigint) };
    },
  };
  const entry = realpathSync(fileURLToPath(import.meta.url));
  const bundleDir = bundledSkillsDir(entry);
  deps.skillsLocal = { env: process.env, home: homedir(), cwd: process.cwd(), ...(bundleDir ? { bundleDir } : {}), stateDir };
  deps.mcp = (opts = {}) => {
    // The server's default region: pylot mcp --region, else the usual selection; a call's region or devbox overrides it.
    const sel = selectRegion(loaded, opts.region);
    const profiles = profilesOf(loaded);
    return runMcpServer({
      ...(deps.version ? { version: deps.version } : {}),
      config: sel.config,
      provider: onceResolved(() => regional.provider(sel.profile)),
      broker: onceResolved(() => regional.broker(sel.profile)),
      ...(profiles.length > 1 ? { regions: { profiles, default: sel.profile, configFor: (p: RegionProfile) => profileConfig(loaded, p), provider: regional.provider, broker: regional.broker, cache: regionCache } } : {}),
      runtimeClient: deps.runtimeClient,
      recipes: deps.recipes,
      clock: deps.clock,
      ...(deps.logs ? { logs: deps.logs } : {}),
      env: process.env,
      stateDir,
      ...(counts ? { counts } : {}),
      log: (line) => out.error(`pylot mcp: ${line}\n`),
    });
  };
  const code = await run(deps, argv);
  // After the output. Does nothing unless a person turned usage counts on and this command changed today's summary.
  await counts?.flush();
  return code;
}

/** The terminal `pylot devbox analytics enable` asks at. */
function terminal(): EnrollIo {
  return {
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
    write: (s) => void process.stdout.write(s),
    readLine: () =>
      new Promise((resolve) => {
        const lines = createInterface({ input: process.stdin });
        lines.once("line", (line) => {
          resolve(line);
          lines.close();
        });
        lines.once("close", () => resolve(undefined));
      }),
  };
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`error: ${(err as Error).stack ?? err}\n`);
    process.exitCode = EXIT.FAILED;
  },
);

/** The installed package's version (pylot-cli when published, the workspace version in development). */
function packageVersion(): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string; pylotPublish?: { version?: string } };
    return pkg.pylotPublish?.version ?? pkg.version;
  } catch {
    return undefined;
  }
}
