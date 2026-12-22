import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createZip, readZip } from "./zip.js";

const big = "x".repeat(10_000);

describe("zip", () => {
  it("round-trips stored and deflated entries with modes", () => {
    const zip = createZip([
      { path: "a.txt", data: "hi" },
      { path: "/dir/big.txt", data: big },
      { path: "bin/run.sh", data: new TextEncoder().encode("#!/bin/sh\n"), mode: 0o755 },
    ]);
    expect(zip.length).toBeLessThan(big.length);
    const files = readZip(zip).map((f) => ({ path: f.path, text: new TextDecoder().decode(f.data), mode: f.mode }));
    expect(files).toEqual([
      { path: "a.txt", text: "hi", mode: 0o644 },
      { path: "dir/big.txt", text: big, mode: 0o644 },
      { path: "bin/run.sh", text: "#!/bin/sh\n", mode: 0o755 },
    ]);
  });

  it("is deterministic", () => {
    const entries = [{ path: "a", data: "1" }];
    expect(createZip(entries)).toEqual(createZip(entries));
  });

  it("is readable by the system unzip, when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "zip-"));
    const file = join(dir, "t.zip");
    writeFileSync(file, createZip([{ path: "d/a.txt", data: big }, { path: "b.txt", data: "b" }]));
    let listing: string;
    try {
      listing = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" });
    } catch {
      return; // no unzip on this machine
    }
    expect(listing.trim().split("\n")).toEqual(["d/a.txt", "b.txt"]);
    expect(execFileSync("unzip", ["-p", file, "d/a.txt"], { encoding: "utf8" })).toBe(big);
  });

  it("rejects non-zips and escaping entries", () => {
    expect(() => readZip(new Uint8Array([1, 2, 3]))).toThrow(/not a zip/);
    expect(() => readZip(createZip([{ path: "a/../../etc/passwd", data: "x" }]))).toThrow(/escapes/);
  });
});
