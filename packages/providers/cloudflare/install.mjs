// Installs only the control client and a selector. It does not deploy Cloudflare or request credentials.
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { OPERATOR_NAME } from "./operators.mjs";

const bin = join(homedir(), ".local", "bin");
const root = join(homedir(), ".local", "share", "pylot-cloudflare");
const destination = join(root, "0.5.0-preview");
const upstreamLink = join(root, "upstream-pylot");
const launcher = join(bin, "pylot");
const companion = join(bin, "pylot-cloudflare");
const profile = join(homedir(), ".config", "pylot-cloudflare", "profile.json");
const usage = "Usage: node install.mjs [--origin https://pylot-cloudflare.your-account.workers.dev] [--operator NAME]";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(usage);
  process.exit(0);
}
const flags = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--origin", "--operator"].includes(args[i]) || !args[i + 1] || args[i] in flags) throw new Error(usage);
  flags[args[i]] = args[i + 1];
}
const { "--origin": origin, "--operator": operator } = flags;
if (operator && !OPERATOR_NAME.test(operator)) throw new Error("--operator needs an uppercase host name such as WORKSTATION");
let normalizedOrigin;
if (origin) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash || url.port) throw new Error("--origin needs a bare HTTPS origin");
  normalizedOrigin = url.origin;
}
const exists = async (path) => lstat(path).then(() => true, (err) => {
  if (err.code === "ENOENT") return false;
  throw err;
});

if (await exists(launcher)) {
  const file = await readFile(launcher, "utf8");
  if (!file.startsWith("#!/bin/sh\n# Pylot Cloudflare provider launcher") &&
      !file.startsWith("#!/bin/sh\n# Private Pylot entry.")) {
    throw new Error(launcher + " already exists. Use the companion without replacing your existing launcher.");
  }
}
if (await exists(companion) && !(await lstat(companion)).isSymbolicLink()) {
  throw new Error("Existing companion executable is outside this installer");
}
// The package this installer came in goes first, so installing from a newer
// package never leaves the CLI of an earlier one in use. A source checkout has
// no such file and falls back to the earlier link, then PATH.
const candidates = process.env.PYLOT_UPSTREAM
  ? [process.env.PYLOT_UPSTREAM]
  : [fileURLToPath(new URL("../dist/bin.js", import.meta.url)), upstreamLink, ...(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "pylot"))];
let upstream;
for (const candidate of candidates) {
  if (candidate === launcher) continue;
  try {
    await access(candidate, constants.X_OK);
    const resolved = await realpath(candidate);
    if (resolved.endsWith("/dist/bin.js")) {
      upstream = resolved;
      break;
    }
  } catch (error) {
    if (!["ENOENT", "EACCES"].includes(error.code)) throw error;
  }
}
if (!upstream) throw new Error("No pylot-cli executable found. Install pylot-cli first, or set PYLOT_UPSTREAM to its executable");
const pylotCliDir = dirname(dirname(upstream));
const directory = dirname(profile);
let previous;
const fresh = !(await exists(profile));
if (fresh) {
  if (!normalizedOrigin) throw new Error("Provide --origin for a fresh Cloudflare profile");
  if (await exists(directory) && (await readdir(directory)).length) {
    throw new Error("Existing configuration without profile.json. Restore the original profile before retrying.");
  }
} else {
  if (operator) throw new Error("--operator names the token of a fresh profile only");
  previous = JSON.parse(await readFile(profile, "utf8"));
  if (normalizedOrigin && previous.origin !== normalizedOrigin) throw new Error("Profile already exists for another origin");
  const file = previous.bindingsFile && await exists(previous.bindingsFile) && await lstat(previous.bindingsFile);
  if (!file || !file.isFile() || (file.mode & 0o077)) {
    throw new Error("Restore the profile's owner-only operator binding before retrying");
  }
}

await mkdir(bin, { recursive: true });
await mkdir(destination, { recursive: true, mode: 0o700 });
// Gone before the first copy, so a failed one leaves no new client beside an
// old number.
await rm(join(destination, "version.json"), { force: true });
for (const name of ["cli.mjs", "build-cli.mjs", "provider.mjs", "usage.mjs", "skills.mjs", "operators.mjs", "guest.mjs", "push.mjs", "pull.mjs"]) {
  await copyFile(new URL("./" + name, import.meta.url), join(destination, name));
  await chmod(join(destination, name), name === "cli.mjs" ? 0o700 : 0o600);
}
// The copy cannot see the package it came from. A source checkout has no version
// to state.
const release = await readFile(new URL("../package.json", import.meta.url), "utf8").catch(() => null);
if (release) await writeFile(join(destination, "version.json"), JSON.stringify({ version: JSON.parse(release).version }) + "\n");
async function link(target, path) {
  const pending = path + "." + randomBytes(6).toString("hex");
  await symlink(target, pending);
  await rename(pending, path);
}
await link(upstream, upstreamLink);
await link(join(destination, "cli.mjs"), companion);
const pendingLauncher = launcher + "." + randomBytes(6).toString("hex");
await copyFile(new URL("./pylot", import.meta.url), pendingLauncher);
await chmod(pendingLauncher, 0o755);
await rename(pendingLauncher, launcher);
if (fresh) {
  // Publish the two files together. An interrupted setup can never strand
  // operator.json at the live path or replace a concurrently created profile.
  await mkdir(dirname(directory), { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(directory + ".pending-");
  const bindingsFile = join(directory, "operator.json");
  const config = { origin: normalizedOrigin, bindingsFile, pylotCliDir };
  const options = { flag: "wx", mode: 0o600 };
  await writeFile(join(staging, "profile.json"), JSON.stringify(config, null, 2) + "\n", options);
  await writeFile(join(staging, "operator.json"), JSON.stringify({ [operator ? "DEVBOX_ACCESS_" + operator : "DEVBOX_ACCESS"]: randomBytes(32).toString("hex") }) + "\n", options);
  await rename(staging, directory);
  process.stdout.write("Import the generated operator binding from " + bindingsFile + " with Wrangler secret bulk.\n");
} else if (previous.pylotCliDir !== pylotCliDir) {
  // The client loads its runtime code from this directory. The origin and the
  // operator binding stay as they were.
  const pending = profile + "." + randomBytes(6).toString("hex");
  await writeFile(pending, JSON.stringify({ ...previous, pylotCliDir }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await rename(pending, profile);
}
// Same rule as pylot --version: a source checkout keeps its release version in pylotPublish.
const { version, pylotPublish } = JSON.parse(await readFile(join(pylotCliDir, "package.json"), "utf8").catch(() => "{}"));
process.stdout.write("Using pylot-cli " + (pylotPublish?.version ?? version ?? "without a stated version") + " from " + pylotCliDir +
  (previous && previous.pylotCliDir !== pylotCliDir ? ", was " + previous.pylotCliDir : "") + ".\n");
process.stdout.write("Installed. Stay in this shell and run pylot devbox --provider cloudflare recipes. If pylot is not found or rejects --provider, run hash -r (Bash) or rehash (zsh) first.\n");
