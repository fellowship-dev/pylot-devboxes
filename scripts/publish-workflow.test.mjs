import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
const verify = workflow.match(/- name: Verify release asset\n[^]*?        run: \|\n((?:          .*\n|\n)+)/)?.[1];

for (const [description, expected, actual, error] of [
  ["tag dispatch rejects a draft", false, true, "Release must have isDraft=false"],
  ["draft dispatch rejects a published release", true, false, "Release must have isDraft=true"],
  ["tag dispatch checks assets on a published release", false, false, "Release has no matching asset"],
  ["draft dispatch checks assets on a draft release", true, true, "Release has no matching asset"],
]) {
  test(description, t => {
    assert.ok(verify, "missing release verification step");
    const cwd = mkdtempSync(join(tmpdir(), "publish-workflow-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "gh"), '#!/bin/bash\n[[ "$1 $2" == "release view" ]] || exit 99\nprintf "%s\\n" "$RELEASE_JSON"\n', { mode: 0o700 });
    const result = spawnSync("bash", ["-c", verify], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: cwd + delimiter + process.env.PATH,
        TAG: "v999.0.0",
        REPO: "example/project",
        EXPECT_DRAFT: String(expected),
        DRY_RUN: "true",
        RELEASE_JSON: JSON.stringify({ isDraft: actual, assets: [] }),
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stdout.startsWith(`::error::${error}`), result.stdout + result.stderr);
  });
}
