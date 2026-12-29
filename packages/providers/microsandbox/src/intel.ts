import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { checkNative, checkState, reconcile } from "./intel-lifecycle.js";
import { join } from "node:path";
import { DevboxProviderError } from "@pylot-devboxes/core";
import type { LocalSandboxClient, LocalSandboxSummary } from "./client.js";

export const intelMac = process.platform === "darwin" && process.arch === "x64";
export const sdkName = "@earendil-works/gondolin";

export function acceleration(): "hvf" | "tcg" {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! < 22 || (major === 22 && minor! < 19)) throw new Error("Install Node.js 22.19 or newer.");
  if (spawnSync("/usr/sbin/sysctl", ["-n", "sysctl.proc_translated"], { encoding: "utf8" }).stdout?.trim() === "1")
    throw new Error("Use native arm64 Node.js on Apple silicon.");
  const available = spawnSync("qemu-system-x86_64", ["-accel", "help"], { encoding: "utf8", timeout: 5000 });
  if (available.status !== 0) throw new Error("Install QEMU and put qemu-system-x86_64 on PATH (see the Intel Mac quickstart).");
  if (/\bhvf\b/.test(available.stdout)) {
    const probe = spawnSync("qemu-system-x86_64", ["-machine", "q35", "-accel", "hvf", "-S", "-display", "none", "-monitor", "stdio", "-nodefaults"],
      { input: "quit\n", timeout: 5000 });
    if (probe.status === 0) return "hvf";
  }
  if (/\btcg\b/.test(available.stdout)) return "tcg";
  throw new Error("QEMU needs working HVF or TCG acceleration.");
}

export async function checkIntelHost(dir = join(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR || join(homedir(), ".pylot-devboxes"), "intel")): Promise<string> {
  try {
    try {
      const sdk = import.meta.resolve(sdkName);
      const { createRequire } = await import("node:module");
      const manifest = createRequire(sdk).resolve("@earendil-works/gondolin-native-darwin-x64/package.json");
      await checkNative(join(manifest, "..", "bin", "gondolin"));
    } catch {
      throw new Error("Install @earendil-works/gondolin@0.15.0 alongside pylot-cli with npm --include=optional.");
    }
    await checkState(dir);
    return acceleration();
  } catch (error) {
    throw new DevboxProviderError((error as Error).message, "permanent");
  }
}

type Session = LocalSandboxSummary & { token: string };

async function request(path: string, action: "get" | "stop"): Promise<Session | undefined> {
  return new Promise((resolve, reject) => {
    const socket = connect(path, () => socket.write(action + "\n"));
    let response = "";
    socket.setTimeout(30_000, () => socket.destroy(new Error("Gondolin supervisor timed out")));
    socket.on("data", chunk => response += chunk);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
      else reject(error);
    });
    socket.on("end", () => {
      try {
        const reply = JSON.parse(response);
        if (reply.error) throw new Error(reply.error);
        resolve(reply.session);
      } catch (error) { reject(error); }
    });
  });
}

export function intelClient(dir: string): LocalSandboxClient {
  const socket = (name: string) => join(dir, createHash("sha256").update(name).digest("hex").slice(0, 24) + ".sock");
  const imagePath = (tag: string) => join(dir, createHash("sha256").update(tag).digest("hex") + ".zip");
  const prepare = () => checkState(dir);
  async function inspect(path: string): Promise<LocalSandboxSummary | undefined> {
    const session = await request(path, "get");
    if (!session) return reconcile(path);
    return { name: session.name, status: session.status, labels: session.labels };
  }
  const unsupported = async () => { throw new Error("Intel workspaces support only up, ls, exec, push, pull and down."); };
  return {
    async checkInstalled() { await checkIntelHost(dir); },
    async stageRuntime(tag, bundle) { await prepare(); await writeFile(imagePath(tag), bundle, { mode: 0o600 }); },
    async hasImage(tag) { await prepare(); return lstat(imagePath(tag)).then(s => s.isFile(), () => false); },
    loadImage: unsupported, pause: unsupported, resume: unsupported,
    async create(spec) {
      await prepare();
      const accel = await checkIntelHost(dir);
      console.error(`Intel workspace: Gondolin / QEMU ${accel}${accel === "tcg" ? " (software emulation, slower)" : ""}`);
      const worker = fork(new URL("./intel-worker.js", import.meta.url), [], {
        detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: [],
        env: { HOME: process.env.HOME, PATH: process.env.PATH },
      });
      return new Promise((resolve, reject) => {
        worker.once("error", reject);
        worker.once("exit", code => reject(new Error(`Gondolin supervisor exited during boot (${code})`)));
        worker.once("message", (reply: { error?: string }) => {
          worker.disconnect();
          worker.unref();
          if (reply.error) reject(new Error(reply.error));
          else resolve({ name: spec.name, status: "running" });
        });
        worker.send({ spec, accel, path: socket(spec.name), image: imagePath(spec.image) });
      });
    },
    async get(name) {
      await prepare();
      return inspect(socket(name));
    },
    async bearer(name) {
      const session = await request(socket(name), "get");
      if (!session) throw new Error("Intel workspace has stopped");
      return session.token;
    },
    async list(labels) {
      await prepare();
      const result: LocalSandboxSummary[] = [];
      for (const file of await readdir(dir)) {
        if (!/^[a-f0-9]{24}\.sock\.owner$/.test(file)) continue;
        const s = await inspect(join(dir, file.slice(0, -6)));
        if (s && Object.entries(labels).every(([k, v]) => s.labels?.[k] === v))
          result.push({ name: s.name, status: s.status, labels: s.labels });
      }
      return result;
    },
    async destroy(name) {
      await prepare();
      const path = socket(name);
      await request(path, "stop");
      if (await reconcile(path, true))
        throw new Error(`Cannot confirm shutdown of ${name}. Inspect ${path}.owner and retry down.`);
    },
  };
}
