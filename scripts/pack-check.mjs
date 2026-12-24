#!/usr/bin/env node
// Builds the publishable `pylot-cli` tarball and proves it works when installed.
//
//   node scripts/pack-check.mjs [--no-build] [--out <dir>] [--keep]
//
// The workspace packages are private. The CLI ships as ONE npm package,
// `pylot-cli`, with the workspace packages it needs bundled inside it
// (bundleDependencies), so nothing is published under @pylot-devboxes/*:
//
//   pylot-cli/
//     dist/                                   the CLI (packages/cli)
//     cloudflare/                             optional Worker and companion
//     skills/                                 the agent skills (repo skills/), for `pylot skills install`
//     assembly/                               the synthesized stack, for `pylot devbox init --deploy`
//     node_modules/@pylot-devboxes/{core,harness-kit,harness-claude,
//                   harness-codex,runtime,
//                   provider-lambda-microvm,provider-microsandbox}/  bundled
//
// The runtime's third-party closure (zod) is bundled too, because bundle.ts
// zips the runtime with its `dependencies` into every image. All other
// third-party dependencies are hoisted into pylot-cli's own dependencies, so
// npm installs them next to the bundle. microsandbox (native, local provider
// only) is an optionalDependency: install never fails where it is unsupported.
//
// Steps: clean build -> synthesize the stack (assembly/, for init --deploy) -> stage -> npm pack -> inspect the tarball -> install it
// globally into a temp prefix (with and without optional deps) -> run
// `pylot devbox --help`, `pylot devbox config`, a `pylot mcp` stdio handshake,
// `pylot mcp install` and passive `pylot mcp doctor` for both clients, and
// `pylot skills path|install|ls` for claude and codex, under
// a minimal PATH, a throwaway home and an operational config that does not
// parse, and a real runtime bundle.
//
// Publishing is a separate step: attach the --out tarball and SHA256SUMS to
// the GitHub release, then run the publish workflow, which uploads those same
// bytes to npm (docs/releasing.md). This script never publishes.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { probeMcp } from "./mcp-probe.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const outIdx = args.indexOf("--out");
const outDir = outIdx >= 0 ? resolve(args[outIdx + 1] ?? ".") : undefined;
const keep = flag("--keep");

const work = mkdtempSync(join(tmpdir(), "pylot-pack-"));
const log = (s) => process.stderr.write(`${s}\n`);
const sh = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
let failures = 0;
const check = (ok, what) => {
  log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

try {
  if (flag("--check-installed")) {
    if (args.length !== 2 || args[0] !== "--check-installed") throw new Error("Expected --check-installed <pylot>");
    checkFirstRun(resolve(args[1]));
  } else {
    await pack();
  }
} catch (err) {
  failures++;
  log(`FAIL ${err.message}${err.stdout ? `\n${err.stdout}` : ""}${err.stderr ? `\n${err.stderr}` : ""}`);
} finally {
  if (keep) log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exitCode = failures ? 1 : 0;

function checkFirstRun(pylot) {
  const home = mkdtempSync(join(work, "first-run-"));
  const broken = join(work, "first-run.yaml");
  writeFileSync(broken, "regions: [unclosed\n");
  const expected = readJson(join(ROOT, "packages/cli/package.json")).pylotPublish.version;
  const env = { HOME: home, PATH: "", NO_COLOR: "1", AWS_ACCESS_KEY_ID: "synthetic-marker" };
  const run = (...argv) => sh(process.execPath, [pylot, ...argv], { cwd: home, env, timeout: 20000 });
  check(run("--version").trim() === expected, `installed CLI reports ${expected} under Node ${process.version}`);
  for (const label of ["empty home", "malformed config"]) {
    if (label === "malformed config") env.PYLOT_DEVBOXES_CONFIG = broken;
    const diagnostics = run("doctor", "--json");
    const replay = run("try", "--json");
    check(!(diagnostics + replay).includes("synthetic-marker"), `${label}: no ambient credentials in output`);
    const doctor = JSON.parse(diagnostics);
    check(doctor.replay?.ready === true, `${label}: doctor recognizes offline replay`);
    const demo = JSON.parse(replay);
    check(demo.mode === "replay" && demo.verified === true &&
      demo.before === "SEO url api" && demo.after === "SEO URL API" &&
      typeof demo.patch === "string" && demo.patch.includes("format.ts"),
      `${label}: try verifies the OpenSEO edit and returns its patch`);
    check(readdirSync(home).length === 0, `${label}: no local state left by first-run commands`);
  }
}

async function pack() {
  // 1. build ---------------------------------------------------------------
  if (!flag("--no-build")) {
    log("> clean build (tsc -b --clean && tsc -b)");
    sh("npx", ["tsc", "-b", "--clean", ...packages()], { cwd: ROOT });
    sh("npx", ["tsc", "-b", ...packages()], { cwd: ROOT });
  }

  // 1b. the stack `pylot devbox init --deploy` deploys (packages/cli/assembly)
  // Broker and infra are deployed, not installed: built here only to synthesize it.
  if (!flag("--no-build")) {
    const deployed = ["broker", "infra", "telemetry/log", "telemetry/otlp"].map((p) => `packages/${p}`);
    sh("npx", ["tsc", "-b", "--clean", ...deployed], { cwd: ROOT });
    sh("npx", ["tsc", "-b", ...deployed], { cwd: ROOT });
  }
  log("> synthesizing the bundled stack (scripts/synth-assembly.mjs)");
  sh(process.execPath, [join(ROOT, "scripts/synth-assembly.mjs")], { cwd: ROOT });

  // 2. stage ---------------------------------------------------------------
  const cliPkg = readJson(join(ROOT, "packages/cli/package.json"));
  const pub = cliPkg.pylotPublish;
  if (!pub?.name || !pub?.version) throw new Error("packages/cli/package.json: pylotPublish.name/version missing");
  const stage = join(work, "stage");
  mkdirSync(stage, { recursive: true });
  log(`> staging ${pub.name}@${pub.version}`);

  // npm treats every dependency of a bundled package as part of the bundle and
  // installs an empty directory for any it does not find in the tarball. So:
  //  - third-party packages in the RUNTIME's closure (it is zipped into every
  //    image by bundle.ts, which reads `dependencies`) are bundled physically;
  //  - every other third-party dependency is removed from the bundled
  //    manifests and declared by pylot-cli itself, so npm installs it next to
  //    the bundle, where Node's resolution finds it;
  //  - optional natives (microsandbox) become pylot-cli optionalDependencies.
  const workspace = workspacePackages();
  const workspaceDir = (name) => {
    const dir = workspace.get(name);
    if (!dir) throw new Error(`${name} is not a workspace package`);
    return dir;
  };
  const workspaceManifest = (name) => readJson(join(workspaceDir(name), "package.json"));
  const runtimeVendor = new Map(); // name -> dir under ROOT/node_modules
  {
    const queue = Object.keys(workspaceManifest("@pylot-devboxes/runtime").dependencies ?? {});
    const seen = new Set();
    while (queue.length) {
      const n = queue.shift();
      if (seen.has(n)) continue;
      seen.add(n);
      if (n.startsWith("@pylot-devboxes/")) {
        if (!pub.bundle.includes(n)) throw new Error(`runtime needs ${n}, which pylotPublish.bundle does not list`);
        queue.push(...Object.keys(workspaceManifest(n).dependencies ?? {}));
        continue;
      }
      const dir = join(ROOT, "node_modules", n);
      if (!existsSync(join(dir, "package.json"))) throw new Error(`runtime dependency ${n} is not installed at the workspace root; run npm install`);
      runtimeVendor.set(n, dir);
      queue.push(...Object.keys(readJson(join(dir, "package.json")).dependencies ?? {}));
    }
  }

  const deps = {};
  const optional = {};
  const hoist = (from, owner) => {
    for (const [n, v] of Object.entries(from ?? {})) {
      if (n.startsWith("@pylot-devboxes/") || runtimeVendor.has(n)) continue;
      const into = (pub.optional ?? []).includes(n) ? optional : deps;
      if (into[n] && into[n] !== v) throw new Error(`dependency ${n} wanted as ${into[n]} and ${v} (${owner}); align the workspace manifests`);
      into[n] = v;
    }
  };

  copyPackFiles(join(ROOT, "packages/cli"), stage);
  hoist(cliPkg.dependencies, cliPkg.name);
  for (const name of pub.bundle) {
    const src = workspaceDir(name);
    const dest = join(stage, "node_modules", name);
    copyPackFiles(src, dest);
    const m = readJson(join(src, "package.json"));
    hoist(m.dependencies, m.name);
    const { scripts, devDependencies, pylotPublish, ...rest } = m;
    rest.dependencies = Object.fromEntries(Object.entries(rest.dependencies ?? {}).filter(([n]) => n.startsWith("@pylot-devboxes/") || runtimeVendor.has(n)));
    writeJson(join(dest, "package.json"), rest);
  }
  for (const [n, dir] of runtimeVendor) cpSync(dir, join(stage, "node_modules", n), { recursive: true, filter: (p) => !p.slice(dir.length).includes("/node_modules") });
  for (const f of ["LICENSE", "NOTICE"]) cpSync(join(ROOT, f), join(stage, f));
  // The agent skills, version-matched to this CLI (`pylot skills install`).
  const skillFiles = listFiles(join(ROOT, "skills")).map((f) => `skills/${f}`);
  cpSync(join(ROOT, "skills"), join(stage, "skills"), { recursive: true });

  // Ship only the companion and the Worker modules explicitly named by Wrangler.
  const cloudflare = join(ROOT, "packages/providers/cloudflare");
  const config = readJson(join(cloudflare, "wrangler.json"));
  const cfFiles = ["wrangler.json", "install.mjs", "pylot", "cli.mjs", "build-cli.mjs", "provider.mjs", "push.mjs", "pull.mjs",
    "check-recipe.mjs", "check-public-recipe.mjs", config.main, ...config.rules.flatMap(rule => rule.globs)];
  for (const file of cfFiles) {
    if (!/^[a-z][a-z0-9-]*(?:\.mjs|\.json)?$/.test(file)) throw new Error("Expected a literal Cloudflare filename: " + file);
    cpSync(join(cloudflare, file), join(stage, "cloudflare", file));
  }

  const publicRecipes = "cloudflare-public.json";
  cpSync(join(ROOT, "recipes", publicRecipes), join(stage, "cloudflare", publicRecipes));

  const version = (n) => readJson(join(stage, "node_modules", n, "package.json")).version;
  const bundled = [...pub.bundle, ...runtimeVendor.keys()];
  const { scripts, devDependencies, pylotPublish, private: _p, dependencies, name: _n, version: _v, ...base } = cliPkg;
  const manifest = {
    name: pub.name,
    version: pub.version,
    description: pub.description,
    ...base,
    homepage: "https://github.com/fellowship-dev/pylot-devboxes#readme",
    bugs: "https://github.com/fellowship-dev/pylot-devboxes/issues",
    engines: readJson(join(ROOT, "package.json")).engines,
    files: [...base.files, "cloudflare", "skills", "LICENSE", "NOTICE"],
    dependencies: Object.fromEntries([...Object.entries(deps), ...bundled.map((b) => [b, version(b)])].sort(([a], [b]) => (a < b ? -1 : 1))),
    optionalDependencies: optional,
    bundleDependencies: bundled,
    publishConfig: pub.publishConfig,
  };
  writeJson(join(stage, "package.json"), manifest);

  // 3. pack ----------------------------------------------------------------
  const dest = outDir ?? join(work, "out");
  mkdirSync(dest, { recursive: true });
  const packed = JSON.parse(sh("npm", ["pack", "--json", "--pack-destination", dest], { cwd: stage }))[0];
  const tarball = join(dest, packed.filename);
  log(`> packed ${tarball} (${(packed.size / 1024).toFixed(0)} KiB, ${packed.entryCount} files)`);

  // 4. inspect -------------------------------------------------------------
  const files = packed.files.map((f) => f.path);
  check(files.includes("README.md") && readFileSync(join(stage, "README.md"), "utf8").includes(`npx --yes ${pub.name}@${pub.version} try`),
    "npm README starts the demo with the packed version");
  check(packed.name === pub.name && packed.version === pub.version, `tarball is ${pub.name}@${pub.version}`);
  check(files.includes("dist/bin.js"), "contains dist/bin.js");
  check(cfFiles.every(f => files.includes("cloudflare/" + f)), "contains the Cloudflare installer, selector and deployable Worker");
  const missingSkills = skillFiles.filter((f) => !files.includes(f));
  check(skillFiles.includes("skills/pylot-cli/SKILL.md") && skillFiles.includes("skills/devbox-recipe/SKILL.md") && !missingSkills.length, `contains every file under skills/ (${skillFiles.length})${missingSkills.length ? `; missing: ${missingSkills.join(", ")}` : ""}`);
  check(!files.some((f) => f.includes("harness-opencode/")), "parked OpenCode adapter is absent from release tarball");
  check(!files.some((f) => /node_modules\/(?:vitest|@vitest|tinypool)\//.test(f)), "development test runners are absent from release tarball");
  check(files.includes("node_modules/@pylot-devboxes/runtime/dist/main.js"), "bundles the runtime (dist/main.js)");
  for (const b of pub.bundle) check(files.includes(`node_modules/${b}/package.json`), `bundles ${b}`);
  const ours = files.filter((f) => !f.startsWith("node_modules/") || f.startsWith("node_modules/@pylot-devboxes/"));
  check(!ours.some((f) => /(^|\/)src\//.test(f) || /\.test\.|\.tsbuildinfo$|\.map$/.test(f)), "no sources, tests, maps or tsbuildinfo of ours");
  const vendored = [...runtimeVendor.keys()];
  check(!files.some((f) => f.startsWith("node_modules/") && !bundled.some((b) => f.startsWith(`node_modules/${b}/`))), `bundles only workspace packages and the runtime's closure (${vendored.join(", ") || "none"})`);
  check(!files.some((f) => /^node_modules\/@pylot-devboxes\/(broker|infra|cli)\//.test(f)), "does not ship broker, infra or a nested cli");
  const assemblyAsset = files.find((f) => /^assembly\/asset\.[0-9a-f]{64}\/dist\/index\.js$/.test(f));
  check(files.includes("assembly/manifest.json") && files.includes("assembly/pylot-devboxes.template.json") && !!assemblyAsset, "bundles the synthesized stack (assembly/ with its broker asset) for init --deploy");
  {
    // The broker loads its telemetry sinks on demand: a missing one fails only at runtime.
    const assetDir = assemblyAsset?.replace(/\/dist\/index\.js$/, "");
    const sinks = ["log", "otlp"].map((t) => `${assetDir}/node_modules/@pylot-devboxes/telemetry-${t}/dist/index.js`);
    check(!!assetDir && sinks.every((f) => files.includes(f)), "the bundled broker carries its telemetry sinks (log, otlp)");
  }
  {
    const template = readFileSync(join(ROOT, "packages/cli/assembly/pylot-devboxes.template.json"), "utf8");
    const env = readJson(join(ROOT, "packages/cli/assembly/manifest.json")).artifacts?.["pylot-devboxes"]?.environment;
    check(env === "aws://unknown-account/unknown-region" && !/\b\d{12}\b/.test(template), "the bundled stack names no account or region");
  }

  // 5. install + run -------------------------------------------------------
  // Second pass: microsandbox removed, as on a platform where the optional install failed.
  for (const withoutOptional of [false, true]) {
    const label = withoutOptional ? "without microsandbox" : "with optional deps";
    const prefix = join(work, `prefix${withoutOptional ? "-noopt" : ""}`);
    log(`> npm install -g ${label} into ${prefix}`);
    const cfHome = mkdtempSync(join(work, "cloudflare-home-"));
    const localBin = join(cfHome, ".local", "bin");
    const cfOptions = { cwd: cfHome, env: { HOME: cfHome, PATH: [localBin, join(prefix, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":") } };
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    sh("npm", ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", "--loglevel=error", tarball], cfOptions);
    const installMs = elapsed();
    const pkgDir = join(prefix, "lib", "node_modules", pub.name);
    for (const o of pub.optional ?? []) if (withoutOptional) rmSync(join(pkgDir, "node_modules", o), { recursive: true, force: true });
    const home = join(work, "home");
    mkdirSync(home, { recursive: true });
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), PYLOT_DEVBOXES_CONFIG: "", NO_COLOR: "1" };
    for (const k of Object.keys(env)) if (k.startsWith("PYLOT_DEVBOXES_")) delete env[k];
    const pylot = join(prefix, "bin", "pylot");
    if (!withoutOptional) checkFirstRun(pylot);
    // Use the packed installer with no repository, profile or cloud credentials.
    const metadata = readJson(join(pkgDir, "assembly", "pylot-devboxes.metadata.json"));
    const entries = Object.values(metadata).flat();
    check(entries.some(entry => entry.type === "aws:cdk:stack-tags") &&
      !entries.some(entry => entry.type === "aws:cdk:creationStack") &&
      !JSON.stringify(metadata).includes(ROOT), label + ": stack metadata keeps tags without builder paths");
    const checker = join(pkgDir, "cloudflare", "check-public-recipe.mjs");
    const plans = readJson(join(ROOT, "recipes", publicRecipes)).recipes;
    for (const [name, recipe] of Object.entries(plans)) {
      const plan = JSON.parse(sh(process.execPath, [checker, name], cfOptions));
      check(plan.name === name && plan.ref === recipe.ref && plan.repo === recipe.repo &&
        plan.profile === recipe.profile && plan.evidence === "plan" && plan.verified === false,
        label + ": offline public recipe " + name + " matches source");
    }
    const installer = join(pkgDir, "cloudflare", "install.mjs");
    sh(process.execPath, ["--input-type=module", "-e", `
      import { registerHooks } from "node:module";
      import { pathToFileURL } from "node:url";
      registerHooks({ resolve(name, context, next) {
        return name === "cloudflare:workers"
          ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" }
          : next(name, context);
      } });
      await import(pathToFileURL(process.argv[1]));
    `, join(pkgDir, "cloudflare", config.main)], cfOptions);
    const install = () => sh(process.execPath, [installer, "--origin", "https://fixture.invalid"], cfOptions);
    install();
    const configuredMs = elapsed();
    const profile = join(cfHome, ".config", "pylot-cloudflare", "profile.json");
    const original = readJson(profile);
    const binding = readFileSync(original.bindingsFile);
    install();
    check(original.origin === "https://fixture.invalid" && original.pylotCliDir === realpathSync(pkgDir) &&
      JSON.stringify(original) === JSON.stringify(readJson(profile)) && binding.equals(readFileSync(original.bindingsFile)),
      `${label}: second Cloudflare install preserves operator profile and binding`);
    check(sh("pylot", ["devbox", "--provider", "cloudflare", "--help"], cfOptions).includes("pylot-cloudflare devbox") &&
      sh("pylot", ["devbox", "--help"], cfOptions).includes("init"), `${label}: selector routes Cloudflare and upstream separately`);
    check(sh("pylot-cloudflare", ["--version"], cfOptions).trim() === pub.version, `${label}: the installed Cloudflare companion states the package version`);
    log(JSON.stringify({ scope: "staged-local-install", label, node: process.version,
      os: process.platform, package: pub.name, version: pub.version, integrity: packed.integrity,
      installMs, configuredMs, reinstallAndHelpMs: elapsed(), cloudProvisioned: false }));
    const top = join(pkgDir, "node_modules");
    const empty = sh("find", [top, "-mindepth", "1", "-maxdepth", "2", "-type", "d", "-empty"]).trim();
    check(!empty, `${label}: no empty dependency directories${empty ? `: ${empty}` : ""}`);
    const help = sh(pylot, ["devbox", "--help"], { env });
    check(/build/.test(help) && /\binit\b/.test(help) && /\bup\b/.test(help), `${label}: pylot devbox --help lists build, up, init`);
    const initHelp = sh(pylot, ["devbox", "init", "--help"], { env });
    check(["--deploy", "--claude", "--codex", "--no-input"].every((f) => initHelp.includes(f)) && existsSync(join(pkgDir, "assembly", "manifest.json")), `${label}: init offers --deploy/--claude/--codex and finds its bundled stack`);
    const cfg = sh(pylot, ["devbox", "config"], { env, cwd: home });
    check(/provider\s+lambda-microvm/.test(cfg), `${label}: pylot devbox config runs`);
    if (!withoutOptional) check(existsSync(join(pkgDir, "node_modules", "microsandbox", "package.json")), `${label}: microsandbox installed as optional`);

    // The MCP server (and its SDK, a hoisted third-party dependency) must start from the install.
    try {
      const mcp = await probeMcp(pylot, ["mcp"], { env, cwd: home });
      const names = mcp.tools.map((t) => t.name);
      check(mcp.serverInfo?.name === "pylot" && mcp.serverInfo?.version === pub.version, `${label}: pylot mcp reports serverInfo pylot@${pub.version}`);
      check(mcp.protocolVersion === "2025-11-25" && mcp.capabilities?.experimental?.["claude/channel"] !== undefined, `${label}: pylot mcp keeps the 2025-11-25 handshake and declares claude/channel`);
      check(["up", "prompt", "wait", "exec", "down"].every((n) => names.includes(n)), `${label}: pylot mcp serves ${names.length} tools (${names.join(", ")})`);
    } catch (err) {
      check(false, `${label}: pylot mcp starts over stdio (${err.message})`);
    }

    // Client setup from the install: help, install and passive doctor under a minimal PATH, in a
    // throwaway home, with an operational config that does not parse (setup must not read it).
    try {
      const setupHome = join(work, `setup-home${withoutOptional ? "-noopt" : ""}`);
      const emptyBin = join(work, "empty-bin");
      mkdirSync(setupHome, { recursive: true });
      mkdirSync(emptyBin, { recursive: true });
      const broken = join(work, "broken.yaml");
      writeFileSync(broken, "regions: [unclosed\n  : :\n");
      const senv = { PATH: emptyBin, HOME: setupHome, PYLOT_DEVBOXES_CONFIG: broken, NO_COLOR: "1" };
      const run = (a, e = senv) => sh(process.execPath, [join(prefix, "bin", "pylot"), ...a], { env: e, cwd: setupHome });
      const fit = JSON.parse(run(["fit", "cloudflare", "--require", "guest-claude", "pinned", "--json"]));
      check(fit.offline && fit.failure === null, `${label}: installed offline fit bypasses operational YAML`);
      for (const flags of [["--region", "a"], ["--region=b"]]) {
        check(JSON.parse(run([...flags, "fit", "cloudflare", "--require", "pinned", "--json"])).offline,
          `${label}: offline comparison ignores region selection`);
      }
      const mcpHelp = run(["mcp", "--help"]);
      check(/\binstall\b/.test(mcpHelp) && /\bdoctor\b/.test(mcpHelp), `${label}: pylot mcp --help lists install and doctor`);
      check(/--dry-run/.test(run(["mcp", "install", "--help"])) && /--read-call/.test(run(["mcp", "doctor", "--help"])), `${label}: install and doctor help list --dry-run and --read-call`);
      const dry = run(["mcp", "install", "codex", "--dry-run"]);
      check(/\[mcp_servers\.pylot\]/.test(dry) && readdirSync(setupHome).length === 0, `${label}: mcp install --dry-run explains and writes nothing`);
      const entry = realpathSync(join(pkgDir, "dist", "bin.js"));
      for (const client of ["codex", "claude-code"]) {
        run(["mcp", "install", client]);
        const file = client === "codex" ? join(setupHome, ".codex", "config.toml") : join(setupHome, ".claude.json");
        const text = readFileSync(file, "utf8");
        // install may write a stable path (e.g. /usr/local/bin/node) for the running Node; it must resolve to the same file.
        const nodeCmd = client === "codex" ? text.match(/^command = "([^"]+)"/m)?.[1] : JSON.parse(text).mcpServers?.pylot?.command;
        const sameNode = Boolean(nodeCmd) && isAbsolute(nodeCmd) && existsSync(nodeCmd) && realpathSync(nodeCmd) === realpathSync(process.execPath);
        check(sameNode && text.includes(entry), `${label}: ${client} registration names the absolute Node and the installed CLI entry`);
        const report = JSON.parse(run(["mcp", "doctor", client, "--json"]));
        const bad = report.layers.filter((l) => l.status === "fail" || (l.layer !== "operational-config" && l.layer !== "read" && l.status !== "ok"));
        check(report.ok && !bad.length, `${label}: mcp doctor ${client} passes every layer under a minimal PATH${bad.length ? `: ${JSON.stringify(bad)}` : ""}`);
        check(report.layers.find((l) => l.layer === "operational-config")?.category === "invalid", `${label}: doctor ${client} notes the operational config does not parse and still runs`);
      }
      check(existsSync(join(pkgDir, "node_modules", "smol-toml", "package.json")), `${label}: smol-toml (TOML parser for install) is installed with the package`);

      // Skills from the install: the bundled copy, never the repository's.
      const skillsHome = join(work, `skills-home${withoutOptional ? "-noopt" : ""}`);
      mkdirSync(skillsHome, { recursive: true });
      const kenv = { ...senv, HOME: skillsHome };
      check(run(["skills", "path"], kenv).trim() === realpathSync(join(pkgDir, "skills")), `${label}: pylot skills path is the package's own skills/`);
      check(/would create/.test(run(["skills", "install", "--target", "claude", "--dry-run"], kenv)) && readdirSync(skillsHome).length === 0, `${label}: skills install --dry-run explains and writes nothing`);
      for (const [target, dir] of [["claude", join(skillsHome, ".claude", "skills")], ["codex", join(skillsHome, ".agents", "skills")]]) {
        run(["skills", "install", "--target", target], kenv);
        const same = skillFiles.every((f) => existsSync(join(dir, f.slice("skills/".length))) && readFileSync(join(dir, f.slice("skills/".length))).equals(readFileSync(join(ROOT, f))));
        const marker = JSON.parse(readFileSync(join(dir, "pylot-cli", ".pylot-skill.json"), "utf8"));
        check(same && marker.cliVersion === pub.version, `${label}: skills install --target ${target} writes every bundled file into ${dir.slice(skillsHome.length + 1)} (marker ${marker.cliVersion})`);
        const rows = JSON.parse(run(["skills", "ls", "--target", target, "--json"], kenv));
        check(rows.length === new Set(skillFiles.map((f) => f.split("/")[1])).size && rows.every((r) => r.state === "current"), `${label}: skills ls --target ${target} reports every bundled skill current`);
        check(/nothing to change/.test(run(["skills", "install", "--target", target], kenv)), `${label}: a second skills install --target ${target} changes nothing`);
      }
    } catch (err) {
      check(false, `${label}: pylot mcp install/doctor and skills from the install (${err.message})`);
    }

    // The runtime bundle and the cloud provider must resolve from the install.
    const probe = join(pkgDir, "dist", "__pack_probe.mjs");
    writeFileSync(
      probe,
      `import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeBundler } from "./bundle.js";
const runtimeDir = dirname(dirname(fileURLToPath(import.meta.resolve("@pylot-devboxes/runtime"))));
const zip = Buffer.from(await runtimeBundler({ runtimeDir }).bundle());
const has = (p) => zip.includes(Buffer.from(p));
const mv = await import("@pylot-devboxes/provider-lambda-microvm");
console.log(JSON.stringify({ size: zip.length, main: has("main.js") && has("dist/main.js"), core: has("node_modules/@pylot-devboxes/core/package.json"), harnesses: ["kit", "claude", "codex"].every((h) => has("node_modules/@pylot-devboxes/harness-" + h + "/package.json")), zod: has("node_modules/zod/package.json"), lambda: typeof mv.createProvider }));
`,
    );
    const r = JSON.parse(sh("node", [probe], { env }));
    rmSync(probe);
    check(r.main && r.core && r.harnesses && r.zod, `${label}: runtime bundle from the install has main.js, core, harness-{kit,claude,codex}, zod (${(r.size / 1024).toFixed(0)} KiB)`);
    check(r.lambda === "function", `${label}: provider-lambda-microvm loads`);
  }

  log(failures ? `\n${failures} check(s) failed` : `\nall checks passed: ${tarball}`);
  if (outDir) log(`attach ${tarball} to the GitHub release, then run the publish workflow (not done by this script)`);
}

// ---- helpers ----------------------------------------------------------------

function packages() {
  // Only what pylot-cli ships; broker and infra are deployed, not installed.
  return ["core", "harnesses/kit", "harnesses/claude", "harnesses/codex", "runtime", "providers/lambda-microvm", "providers/microsandbox", "cli"].map((p) => `packages/${p}`);
}

/** name -> directory of every workspace package (from the root `workspaces` globs). */
function workspacePackages() {
  const map = new Map();
  for (const glob of readJson(join(ROOT, "package.json")).workspaces) {
    const parent = join(ROOT, glob.replace(/\/\*$/, ""));
    if (!existsSync(parent)) continue;
    for (const d of readdirSync(parent, { withFileTypes: true })) {
      const manifest = join(parent, d.name, "package.json");
      if (d.isDirectory() && existsSync(manifest)) map.set(readJson(manifest).name, join(parent, d.name));
    }
  }
  return map;
}

/** Relative paths of every file under dir. */
function listFiles(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(join(dir, e.name), base) : [join(dir, e.name).slice(base.length + 1)])).sort();
}

function readJson(p) {
  return JSON.parse(readFileSync(p, "utf8"));
}

function writeJson(p, v) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}

/** Copy exactly the files `npm pack` would publish for a workspace package (honours "files"). */
function copyPackFiles(pkgDir, dest) {
  const [info] = JSON.parse(sh("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: pkgDir }));
  for (const { path } of info.files) {
    if (path === "package.json") continue; // rewritten by the caller
    mkdirSync(dirname(join(dest, path)), { recursive: true });
    cpSync(join(pkgDir, path), join(dest, path));
  }
  if (!existsSync(join(dest, "package.json"))) cpSync(join(pkgDir, "package.json"), join(dest, "package.json"));
}
