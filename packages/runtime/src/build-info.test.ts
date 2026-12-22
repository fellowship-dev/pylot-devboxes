import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { DEV_RUNTIME_VERSION, readBuildVersion } from "./build-info.js";

describe("readBuildVersion", () => {
  it("reads the version the bundler stamped next to the runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "build-info-"));
    await writeFile(join(dir, "build-info.json"), JSON.stringify({ version: "2.1.0" }));
    expect(await readBuildVersion(pathToFileURL(join(dir, "build-info.json")))).toBe("2.1.0");
  });

  it("falls back to the dev version when the file is missing or malformed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "build-info-"));
    expect(await readBuildVersion(pathToFileURL(join(dir, "missing.json")))).toBe(DEV_RUNTIME_VERSION);
    await writeFile(join(dir, "bad.json"), "{nope");
    expect(await readBuildVersion(pathToFileURL(join(dir, "bad.json")))).toBe(DEV_RUNTIME_VERSION);
    await writeFile(join(dir, "num.json"), JSON.stringify({ version: 2 }));
    expect(await readBuildVersion(pathToFileURL(join(dir, "num.json")))).toBe(DEV_RUNTIME_VERSION);
  });
});
