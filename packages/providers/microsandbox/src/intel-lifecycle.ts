import { access, constants, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { LocalSandboxSummary } from "./client.js";

export async function checkState(dir: string) {
  if (!isAbsolute(dir) || Buffer.byteLength(join(dir, "0".repeat(24) + ".sock")) >= 104)
    throw new Error("Choose a shorter absolute PYLOT_DEVBOXES_LOCAL_STATE_DIR for macOS sockets.");
  await mkdir(dir, { mode: 0o700, recursive: true });
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700)
    throw new Error(`Intel workspace state ${dir} must be a private user-owned directory (chmod 700).`);
  await access(dir, constants.R_OK | constants.W_OK | constants.X_OK);
}

export async function checkNative(path: string) {
  if (!(await lstat(path)).isFile()) throw new Error("Missing Gondolin executable");
  await access(path, constants.X_OK);
}

export async function boundedClose(close: () => Promise<void>, timeout = 8000) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([close(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Gondolin close timed out")), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

type Owner = Pick<LocalSandboxSummary, "name" | "labels"> & { pid: number };

// The detached worker leads a dedicated process group inherited by gondolind
// and QEMU. A lost socket alone proves nothing. Never signal a saved PID.
export async function reconcile(path: string, wait = false): Promise<LocalSandboxSummary | undefined> {
  let owner: Owner;
  try { owner = JSON.parse(await readFile(path + ".owner", "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try { await access(path + ".gone"); return; }
      catch { throw new Error(`Intel workspace ownership lost at ${path}.owner. Cannot confirm teardown.`); }
    }
    throw error;
  }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 1) throw new Error("Invalid Intel workspace owner");
  for (let i = 0; ; i++) {
    try { process.kill(-owner.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      await rm(path, { force: true });
      await rename(path + ".owner", path + ".gone");
      return;
    }
    if (!wait || i >= 50) return { name: owner.name, labels: owner.labels, status: "crashed" };
    await sleep(100);
  }
}
