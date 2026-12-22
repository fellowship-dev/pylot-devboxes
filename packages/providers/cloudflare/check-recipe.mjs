import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parseConfig, recipeLease } from "./recipes.mjs";

export function checkRecipe(file, args) {
  const config = parseConfig(readFileSync(file, "utf8"));
  const gateway = ["node", "--test", "scripts/celld/runtime/crawl-gateway.test.mjs"];
  const pony = ["node", "--import", "./test/register.mjs", "--test", "test/all-by-tag.test.mjs"];
  const checks = {
    "claude-pony": pony,
    "pony-browser": pony,
    "openseo-maintenance": gateway,
    "claude-openseo": gateway,
  };
  const [name, mode, id, ...extra] = args;
  if (!Object.hasOwn(checks, name) || !Object.hasOwn(config.recipes, name) || extra.length ||
      !(mode === undefined || (mode === "--checkout" && id === undefined) ||
        (mode === "--box" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))))
    throw new Error("Expected a public recipe name, optionally --checkout or --box UUID");
  const { repo, ref, profile, previewPort, browser } = config.recipes[name];
  const leaseSeconds = recipeLease(config, name);
  const receipt = { name, repo, ref, profile, leaseSeconds, previewPort, browser, argv: checks[name], evidence: "plan", verified: false };
  const cli = ["pylot", "devbox", "--provider", "cloudflare"];
  function run([bin, ...args]) {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 90000, stdio: ["ignore", "pipe", "inherit"] });
    if (r.status !== 0) throw new Error("Recipe check failed for " + name);
    return r.stdout.trim();
  }
  if (mode) {
    if (id) {
      const box = JSON.parse(run([...cli, "status", id, "--json"]));
      const lease = Date.parse(box.expiresAt) - Date.parse(box.createdAt);
      Object.assign(receipt, { boxId: id, observedLeaseSeconds: lease / 1000 });
      if (box.id !== id || box.state !== "ready" || box.recipe !== name || box.profile !== profile ||
        (browser && (box.browser !== browser || box.previewPort !== previewPort)) ||
          !(lease > 0 && lease <= leaseSeconds * 1000)) throw new Error("Wrong box, profile, state or lease");
    }
    const exec = argv => run(id ? [...cli, "exec", id, "--", ...argv] : argv);
    if (exec(["git", "rev-parse", "HEAD"]) !== ref) throw new Error("Checkout revision mismatch");
    const remote = exec(["git", "config", "--get", "remote.origin.url"]);
    if (![repo, repo + ".git"].some(path => remote === "https://github.com/" + path))
      throw new Error("Unexpected checkout origin");
    if (exec(["git", "status", "--porcelain"])) throw new Error("Expected a clean checkout");
    const node = exec(["node", "--version"]);
    if (!/^v24[.]/.test(node)) throw new Error("Expected Node 24");
    const output = exec(checks[name]);
    const passed = Number(output.match(/^[ℹ#] pass (\d+)$/m)?.[1]);
    const total = Number(output.match(/^[ℹ#] tests (\d+)$/m)?.[1]);
    if (!total || passed !== total) throw new Error("Incomplete test receipt");
    Object.assign(receipt, { evidence: id ? "cloudflare" : "checkout", node, verified: true, passed, total });
  }
  return receipt;
}
