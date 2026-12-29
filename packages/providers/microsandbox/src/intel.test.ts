import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { boundedClose, checkNative, checkState, reconcile } from "./intel-lifecycle.js";
import { intelClient } from "./intel.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "intel-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("rejects missing and non-executable native helpers before boot", async () => {
  const helper = join(dir, "gondolin");
  await expect(checkNative(helper)).rejects.toThrow();
  await writeFile(helper, "", { mode: 0o600 });
  await expect(checkNative(helper)).rejects.toThrow();
  await chmod(helper, 0o700);
  await checkNative(helper);
});

it("requires a usable private state path within the Darwin socket limit", async () => {
  await checkState(dir);
  await expect(checkState("relative")).rejects.toThrow("absolute");
  await expect(checkState(join(dir, "é".repeat(50)))).rejects.toThrow("shorter");
  await chmod(dir, 0o755);
  await expect(checkState(dir)).rejects.toThrow("chmod 700");
});

it("bounds a stalled close and permits a fresh attempt after rejection", async () => {
  const close = vi.fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce(undefined);
  await expect(boundedClose(close, 10)).rejects.toThrow("timed out");
  await expect(boundedClose(close)).rejects.toThrow("busy");
  await boundedClose(close);
  expect(close).toHaveBeenCalledTimes(3);
});

it("keeps an interrupted boot or lost supervisor visible while the group survives", async () => {
  const name = "box";
  const path = join(dir, createHash("sha256").update(name).digest("hex").slice(0, 24) + ".sock");
  const owner = JSON.stringify({ name, labels: { managed: "true" }, pid: 12345 });
  await writeFile(path + ".owner", owner);
  const probe = vi.spyOn(process, "kill").mockReturnValue(true);
  const client = intelClient(dir);
  expect(await client.list({ managed: "true" })).toMatchObject([{ name, status: "crashed" }]);
  expect(await client.get(name)).toMatchObject({ status: "crashed" });
  await expect(client.destroy(name)).rejects.toThrow("Cannot confirm");
  expect(await readFile(path + ".owner", "utf8")).toEqual(owner);
  expect(probe).toHaveBeenCalledWith(-12345, 0);
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: "ESRCH" }); });
  await client.destroy(name);
  expect(await reconcile(path)).toBeUndefined();
  expect(await client.list({})).toEqual([]);
}, 10000);

it("never treats a missing socket and missing receipt as verified teardown", async () => {
  const client = intelClient(dir);
  await expect(client.destroy("unknown")).rejects.toThrow("Cannot confirm teardown");
});
