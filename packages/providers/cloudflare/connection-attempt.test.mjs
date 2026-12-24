import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("both clients give a connection attempt 2.5 s, or longer when the operator asks for it", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-connect-"));
  const report = join(home, "report.mjs");
  writeFileSync(report, `import net from "node:net";
    process.on("exit", () => console.error("attempt " + net.getDefaultAutoSelectFamilyAttemptTimeout()));`);
  for (const client of ["./cli.mjs", "../../cli/dist/bin.js"]) {
    const limit = option => execFileSync("/bin/sh", ["-c", 'exec "$0" "$@" 2>&1', process.execPath, ...option,
      "--import", report, fileURLToPath(new URL(client, import.meta.url)), "--version"],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } }).match(/attempt (\d+)/)?.[1];
    assert.equal(limit([]), "2500", client);
    assert.equal(limit(["--network-family-autoselection-attempt-timeout=4000"]), "4000", client);
  }
});
