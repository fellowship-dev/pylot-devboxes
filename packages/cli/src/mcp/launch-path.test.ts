import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { homebrewOptPath, isVersionedPath, stableEntryPath, stableNodePath } from "./launch-path.js";

/** A Homebrew-like layout: a versioned keg binary and a stable symlink to it. */
async function brew() {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "pylot launch ")));
  const keg = join(root, "Cellar", "node", "25.8.1", "bin");
  const bin = join(root, "bin");
  const other = join(root, "other bin");
  await mkdir(keg, { recursive: true });
  await mkdir(bin);
  await mkdir(other);
  await writeFile(join(keg, "node"), "#!/bin/sh\n", { mode: 0o755 });
  await symlink(join(keg, "node"), join(bin, "node"));
  await writeFile(join(other, "node"), "#!/bin/sh\n", { mode: 0o755 });
  return { root, keg: join(keg, "node"), stable: join(bin, "node"), otherNode: join(other, "node"), bin, other, kegDir: keg };
}

describe("which Node path install writes", () => {
  it("the PATH node when it is the same binary as the versioned execPath", async () => {
    const b = await brew();
    expect(stableNodePath(b.keg, [b.bin].join(delimiter))).toBe(b.stable);
    // A different node earlier on PATH is skipped: only a path to this very binary is written.
    expect(stableNodePath(b.keg, [b.other, b.bin].join(delimiter))).toBe(b.stable);
    expect(stableNodePath(b.keg, [b.other].join(delimiter))).toBe(b.keg);
  });

  it("never a versioned or relative PATH entry, and execPath when PATH is empty", async () => {
    const b = await brew();
    expect(stableNodePath(b.keg, [b.kegDir].join(delimiter))).toBe(b.keg);
    expect(stableNodePath(b.keg, ["bin", "."].join(delimiter))).toBe(b.keg);
    expect(stableNodePath(b.keg, undefined)).toBe(b.keg);
    expect(stableNodePath(b.keg, "")).toBe(b.keg);
  });

  it("falls back to Homebrew's opt link for the keg when PATH has no node for it", async () => {
    const b = await brew();
    const optBin = join(b.root, "opt", "node", "bin");
    await mkdir(optBin, { recursive: true });
    await symlink(b.keg, join(optBin, "node"));
    expect(homebrewOptPath(b.keg)).toBe(join(optBin, "node"));
    expect(stableNodePath(b.keg, b.other)).toBe(join(optBin, "node"));
    // PATH still wins when it has one.
    expect(stableNodePath(b.keg, b.bin)).toBe(b.stable);
  });

  it("an unversioned execPath stays as it is when PATH has the same file", async () => {
    const b = await brew();
    expect(stableNodePath(b.otherNode, b.other)).toBe(b.otherNode);
  });
});

describe("which CLI entry install writes", () => {
  it("keeps a stable resolved entry (global npm lib) even when invoked through a symlink", async () => {
    const b = await brew();
    const entry = join(b.root, "lib", "node_modules", "pylot-cli", "dist", "bin.js");
    await mkdir(join(b.root, "lib", "node_modules", "pylot-cli", "dist"), { recursive: true });
    await writeFile(entry, "// cli\n");
    await symlink(entry, join(b.bin, "pylot"));
    expect(stableEntryPath(entry, join(b.bin, "pylot"))).toBe(entry);
  });

  it("prefers the invoked symlink over a versioned keg entry when it is the same file", async () => {
    const b = await brew();
    const dist = join(b.root, "Cellar", "node", "25.8.1", "lib", "node_modules", "pylot-cli", "dist");
    await mkdir(dist, { recursive: true });
    const entry = join(dist, "bin.js");
    await writeFile(entry, "// cli\n");
    await symlink(entry, join(b.bin, "pylot"));
    expect(stableEntryPath(entry, join(b.bin, "pylot"))).toBe(join(b.bin, "pylot"));
    expect(stableEntryPath(entry, join(b.other, "node"))).toBe(entry);
    expect(stableEntryPath(entry, undefined)).toBe(entry);
  });

  it("recognises Homebrew kegs only", () => {
    expect(isVersionedPath("/usr/local/Cellar/node/25.8.1/bin/node")).toBe(true);
    expect(isVersionedPath("/opt/homebrew/Cellar/node@22/22.1.0/bin/node")).toBe(true);
    expect(isVersionedPath("/usr/local/bin/node")).toBe(false);
    expect(isVersionedPath("/usr/local/lib/node_modules/pylot-cli/dist/bin.js")).toBe(false);
  });
});
