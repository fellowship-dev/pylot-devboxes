import type { Command } from "commander";
import { accessSync, constants, lstatSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { loadConfig, nodeConfigEnvironment, selectRegion, type ConfigEnvironment } from "./config.js";
import { EXIT } from "./exit-codes.js";
import { DevboxProviderError } from "@pylot-devboxes/core";
import { checkLocalWorkspaceHost, providerOptions } from "./providers.js";

export const CLOUDFLARE_SETUP_URL = "https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/cloudflare.md#setup";

function executable(name: string, path = ""): boolean {
  return path.split(delimiter).filter(Boolean).some(dir => {
    try {
      const file = join(dir, name);
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

// Never launch npm (or execute a PATH entry). Without an explicit prefix
// the Node installation prefix is only an estimate, e.g. npmrc can override it.
function globalPrefix(env: ConfigEnvironment["env"]) {
  const explicit = env.npm_config_prefix || env.NPM_CONFIG_PREFIX;
  if (!explicit && process.platform === "win32") return "unknown";
  const prefix = explicit || dirname(dirname(process.execPath));
  try {
    for (const dir of [prefix, join(prefix, "bin"), join(prefix, "lib"), join(prefix, "lib", "node_modules")]) {
      const stat = statSync(dir, { throwIfNoEntry: false });
      if (!stat && dir !== prefix) continue;
      if (!stat?.isDirectory()) return "unwritable";
      accessSync(dir, constants.W_OK | constants.X_OK);
    }
    return "writable";
  } catch {
    return "unwritable";
  }
}

function awsSettings(local: ConfigEnvironment, region?: string) {
  try {
    const loaded = loadConfig({
      ...local,
      readFile(path) {
        const file = statSync(path, { throwIfNoEntry: false });
        if (file && (!file.isFile() || file.size > 1024 * 1024)) throw new Error("invalid settings file");
        return local.readFile(path);
      },
    });
    const { config } = selectRegion(loaded, region);
    if (config.provider !== "lambda-microvm") return "not selected";
    if (!loaded.fileFound && !config.region && !config.bucket && !config.executionRoleArn) return "absent";
    try {
      providerOptions(config);
      return "present";
    } catch {
      return "incomplete";
    }
  } catch {
    return "invalid";
  }
}

export function cloudflareProfile({ home, env }: ConfigEnvironment = nodeConfigEnvironment()) {
  const path = env.PYLOT_CLOUDFLARE_CONFIG ?? join(home, ".config", "pylot-cloudflare", "profile.json");
  try {
    const metadata = lstatSync(path, { throwIfNoEntry: false });
    if (!metadata) return "absent";
    if (!metadata.isFile() || metadata.size > 65536) return "invalid";
    const profile = JSON.parse(readFileSync(path, "utf8"));
    const url = new URL(profile.origin);
    if (url.protocol !== "https:" || !url.hostname.includes(".") || url.port || url.pathname !== "/" ||
        url.username || url.password || url.search || url.hash || typeof profile.bindingsFile !== "string") return "invalid";
    const binding = lstatSync(profile.bindingsFile, { throwIfNoEntry: false });
    return binding?.isFile() && !(binding.mode & 0o077) ? "present" : "binding missing or unsafe";
  } catch {
    return "invalid";
  }
}

async function localWorkspaceStatus(): Promise<string> {
  try {
    await checkLocalWorkspaceHost();
    return "ready";
  } catch (error) {
    return error instanceof DevboxProviderError ? error.message : "Microsandbox host check unavailable.";
  }
}

export function registerDoctor(program: Command, output: (text: string, status: number) => void,
  environment: () => ConfigEnvironment = nodeConfigEnvironment, checkLocalWorkspace = localWorkspaceStatus): void {
  program.command("doctor")
    .description("Check local prerequisites without testing cloud credentials")
    .option("--json", "print local checks as JSON")
    .action(async (options: { json?: boolean }) => {
      const local = environment();
      const has = (name: string) => executable(name, local.env.PATH);
      const replay = { ready: Number(process.versions.node.split(".")[0]) >= 22 };
      const npm = { available: has("npm"), globalPrefix: globalPrefix(local.env) };
      const aws = { settings: awsSettings(local, program.opts<{ region?: string }>().region), cli: has("aws") };
      const cloudflare = { profile: cloudflareProfile(local), companion: has("pylot-cloudflare"), wrangler: has("wrangler"), docker: has("docker") };
      const experimental = { flyctl: has("flyctl"), microsandbox: await checkLocalWorkspace() };
      const next = !replay.ready ? "Install Node.js 22 or newer."
        : cloudflare.profile === "present" ? "Check your claude-openseo recipe before authorizing a paid task with pylot try --live --yes."
        : "For a live task, choose a provider. People and agents start at https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/agent-install.md#ask-the-person-first";
      const result = { offline: true, node: process.version, replay, npm, aws, cloudflare, experimental, next };
      const found = (available: boolean) => available ? "found" : "missing";
      const lines = [
        "Local checks only. Accounts and credentials have not been verified.",
        `Replay: ${replay.ready ? "ready" : "needs Node.js 22+"} (Node ${result.node})`,
        `npm: ${found(npm.available)}. Estimated global prefix: ${npm.globalPrefix}. No global install needed.`,
        `AWS: settings ${aws.settings}, AWS CLI ${found(aws.cli)}.`,
        `Cloudflare: profile ${cloudflare.profile}, installed selector command ${found(cloudflare.companion)}. Deployment tools: Wrangler ${found(cloudflare.wrangler)}, Docker ${found(cloudflare.docker)}.`,
        `Experimental: Sprites needs flyctl (${found(experimental.flyctl)}).`,
        `Local workspace: ${experimental.microsandbox}`,
        `Next: ${next}`,
      ];
      output((options.json ? JSON.stringify(result) : lines.join("\n")) + "\n", replay.ready ? EXIT.DONE : EXIT.FAILED);
    });
}
