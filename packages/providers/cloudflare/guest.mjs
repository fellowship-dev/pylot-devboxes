// Names that may hold a login or a key: one list, for the audit below and for
// push.mjs on the operator's machine.
export const PRIVATE_NAMES = /^(?:\.git|\.ssh|\.aws|\.gnupg|\.claude|\.codex|\.env(?:\..*)?|\.netrc|\.npmrc|\.git-credentials|\.pgpass|application\.yml|master\.key|credentials\.json|id_rsa|id_ed25519|postmaster\.pid)$/i;

// Standalone functions serialized into the guest command. The Worker itself
// never imports Node's filesystem, HTTP or child-process modules.
export function auditDisk(fs, root, sha256) {
  const forbidden = PRIVATE_NAMES;
  // Libraries ship PEM delimiters as literals. Reject the encoded payload
  // or legacy encryption preamble, including JSON-escaped line breaks.
  const secret = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----(?:\s|\\[nr])*(?:[A-Za-z0-9+/]{16,}|Proc-Type:)|(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])|gh[oprsu]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{40,}|sk-(?:ant-|proj-)[a-zA-Z0-9_-]{24,}|(?:DEVBOX_ACCESS(?:_[A-Z0-9]+)*|BAKE_ACCESS|ENV_PASS|AWS_SECRET_ACCESS_KEY|CLOUDFLARE_API_TOKEN|CLAUDE_DEVBOX_OAUTH|FIXTURE_SECRET)["']?\s*[:=]\s*["']?[a-zA-Z0-9+/_=-]{16,}/;
  let failed = false;
  function reject(kind, path) {
    failed = true;
    // Diagnostics for the synthetic CI fixture only. Never emit matches.
    if (process.env?.FIXTURE_DIAGNOSTICS === "1") {
      const label = /^\/(usr|etc|opt|var|root|home|tmp)\/[a-zA-Z0-9_/+.@-]{1,240}$/.test(path) &&
        !secret.test(path) ? path : "[redacted]";
      console.error("Capture rejected by " + kind + " audit", label);
    }
  }
  const block = Buffer.alloc(256 * 1024);
  function scan(file) {
    // Debian's stock TLS library embeds test data. Only the package bytes
    // recorded by root during image build may satisfy this one exception.
    if (/^\/usr\/lib\/x86_64-linux-gnu\/libgnutls\.so\.30\.\d+\.\d+$/.test(file)) {
      const expected = fs.readFileSync("/opt/gnutls.sha256", "utf8");
      if (sha256(fs.readFileSync(file)) + "  " + file + "\n" !== expected) reject("package integrity", file);
      return;
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      let carry = "";
      for (;;) {
        const n = fs.readSync(fd, block, 0, block.length, null);
        if (!n) break;
        const text = carry + block.toString("latin1", 0, n);
        const match = secret.exec(text);
        if (match) {
          const kind = match[0].startsWith("-----") ? "PEM" :
            /^(?:AKIA|ASIA)/.test(match[0]) ? "access ID" : "content";
          return reject(kind, file);
        }
        carry = text.slice(-512);
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  function visit(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = (dir === "/" ? "" : dir) + "/" + item.name;
      if (dir === root && ["proc", "dev", "sys"].includes(item.name)) continue;
      // The managed builder exposes a second process tree here. A directory
      // in an ordinary image at the same path still needs a full audit.
      if (path === (root === "/" ? "" : root) + "/run/cloudchamber/proc" &&
          item.isDirectory() && fs.statfsSync(path).type === 0x9fa0) continue; // PROC_SUPER_MAGIC
      // Node ships its own npm config in the image. Permit only stock
      // noncredential directives here and keep scanning the file below.
      const builtin = path === "/usr/local/lib/node_modules/npm/.npmrc" && item.isFile() &&
        fs.readFileSync(path, "utf8").split("\n").every(line =>
          /^(?:[;#].*|prefix=\/usr\/local|globalconfig=\/etc\/npmrc)?$/.test(line.trim()));
      if (forbidden.test(item.name) && !builtin) reject("path", path);
      if (secret.test(item.name)) reject("name", path);
      if (item.isDirectory()) visit(path);
      else if (item.isFile()) scan(path);
      else if (item.isSymbolicLink()) {
        // Walk link targets at their actual locations, never through links.
        if (secret.test(fs.readlinkSync(path))) reject("link", path);
      } else reject("file type", path);
    }
  }
  visit(root);
  if (failed) throw new Error("Capture rejected");
}

export function readiness(role, restore) {
  let status;
  return (request, response) => {
    let code = 404;
    if (request.method === "GET" && request.url === "/ready") code = 200;
    if (role === "a" && request.method === "POST" && request.url === "/restore") {
      if (!status) {
        status = 202;
        Promise.resolve().then(restore).then(() => { status = 200; }, () => { status = 500; });
      }
      code = status;
    }
    response.writeHead(code, { "cache-control": "no-store" });
    response.end();
  };
}

async function guest(role, revision, audit, handler) {
  const fs = require("node:fs");
  const { execFile, execFileSync } = require("node:child_process");
  const run = require("node:util").promisify(execFile);
  if (fs.readFileSync("/opt/revision", "utf8").trim() !== revision) throw new Error("Wrong revision");
  process.chdir("/opt/fixture");
  const env = { HOME: "/home/devbox", USER: "devbox", LOGNAME: "devbox",
    PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", BUNDLE_FROZEN: "true" };
  const hook = stage => {
    if (process.env?.FIXTURE_DIAGNOSTICS === "1") console.error("Checking", role, stage);
    return run("/bin/bash", ["hook.sh", stage], { env, timeout: 180_000 });
  };
  if (role === "builder") {
    execFileSync("/usr/bin/setpriv", ["--reuid=devbox", "--regid=devbox", "--clear-groups",
      "--no-new-privs", "/bin/bash", "hook.sh", "prepare"], { env, stdio: "ignore", timeout: 900_000 });
    if (process.env?.FIXTURE_DIAGNOSTICS === "1") console.error("Preparation complete, auditing disk");
    audit(fs, "/", bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex"));
    execFileSync("/bin/sync");
  }
  process.setgroups([]);
  process.setgid("devbox");
  process.setuid("devbox");
  if (role !== "builder") {
    await hook("start");
    await hook("ready");
    await hook("walk");
    await hook(role === "a" ? "mutate" : "isolated");
    if (role === "b") await hook("stop");
  }
  require("node:http").createServer(handler(role, async () => {
    await hook("restore");
    await hook("stop");
  })).listen(8081, "0.0.0.0");
}

export function guestCommand(role, revision) {
  if (!["builder", "a", "b"].includes(role) || typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error("Invalid fixture role or revision");
  }
  // tini reaps background database and app processes when their hooks exit.
  return [
    "exec /usr/bin/tini -s -- /usr/local/bin/node --input-type=commonjs - <<'PYLOT_GUEST'",
    "(" + guest.toString() + ")(" + JSON.stringify(role) + "," + JSON.stringify(revision) + ",",
    // The text runs without this module, so the list itself goes into it.
    auditDisk.toString().replace("= PRIVATE_NAMES;", () => "= " + PRIVATE_NAMES + ";") + ",",
    readiness.toString() + ").catch(() => { console.error('Fixture preparation or verification failed'); process.exit(1); });",
    "PYLOT_GUEST",
  ].join("\n");
}
