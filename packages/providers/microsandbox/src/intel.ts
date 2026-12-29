import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { connect } from "node:net";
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
  if (available.status !== 0) throw new Error("Install QEMU with brew install qemu and check PATH.");
  if (/\bhvf\b/.test(available.stdout)) {
    const probe = spawnSync("qemu-system-x86_64", ["-machine", "q35", "-accel", "hvf", "-S", "-display", "none", "-monitor", "stdio", "-nodefaults"],
      { input: "quit\n", timeout: 5000 });
    if (probe.status === 0) return "hvf";
  }
  if (/\btcg\b/.test(available.stdout)) return "tcg";
  throw new Error("QEMU needs working HVF or TCG acceleration.");
}

export async function checkIntelHost(): Promise<string> {
  try {
    try {
      import.meta.resolve(sdkName);
      import.meta.resolve("@earendil-works/gondolin-native-darwin-x64/package.json");
    } catch {
      throw new Error("Install @earendil-works/gondolin@0.15.0 alongside pylot-cli with npm --include=optional.");
    }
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
  async function prepare() {
    await mkdir(dir, { mode: 0o700, recursive: true });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
      throw new Error("Intel workspace state must be a private user-owned directory (chmod 700).");
    if (Buffer.byteLength(socket("")) >= 104) throw new Error("Choose a shorter absolute PYLOT_DEVBOXES_LOCAL_STATE_DIR for macOS sockets.");
  }
  const unsupported = async () => { throw new Error("Intel workspaces support only up, ls, exec, push, pull and down."); };
  return {
    async checkInstalled() { await checkIntelHost(); await prepare(); },
    async stageRuntime(tag, bundle) { await prepare(); await writeFile(imagePath(tag), bundle, { mode: 0o600 }); },
    async hasImage(tag) { await prepare(); return lstat(imagePath(tag)).then(s => s.isFile(), () => false); },
    loadImage: unsupported, pause: unsupported, resume: unsupported,
    async create(spec) {
      await prepare();
      const accel = await checkIntelHost();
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
      const session = await request(socket(name), "get");
      if (session) return { name, status: session.status, labels: session.labels };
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
        if (!/^[a-f0-9]{24}\.sock$/.test(file)) continue;
        const s = await request(join(dir, file), "get");
        if (s && Object.entries(labels).every(([k, v]) => s.labels?.[k] === v))
          result.push({ name: s.name, status: s.status, labels: s.labels });
      }
      return result;
    },
    async destroy(name) { await prepare(); await request(socket(name), "stop"); },
  };
}
