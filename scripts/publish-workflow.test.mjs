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

const publish = workflow.match(/- name: Publish\n[^]*?        run: \|\n((?:          .*\n|\n)+)/)?.[1];

function runPublish(t, { draft, dryRun, npmStatus = 0 }) {
  assert.ok(publish, "missing publish step");
  const cwd = mkdtempSync(join(tmpdir(), "publish-workflow-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "npm"), '#!/bin/bash\nprintf "%s\\n" "$@" > "$ARGS_FILE"\necho "npm notice private-file.js"\necho "npm error code E403" >&2\nexit "$NPM_STATUS"\n', { mode: 0o700 });
  const argsFile = join(cwd, "args");
  const result = spawnSync("bash", ["-e", "-c", publish], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: cwd + delimiter + process.env.PATH,
      RUNNER_TEMP: cwd,
      ARGS_FILE: argsFile,
      NPM_STATUS: String(npmStatus),
      FILE: "out/example.tgz",
      REHEARSAL: "false",
      PROVENANCE: "true",
      EXPECT_DRAFT: String(draft),
      DRY_RUN: String(dryRun),
    },
  });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr, args: readFileSync(argsFile, "utf8").split("\n") };
}

for (const draft of [true, false]) {
  for (const dryRun of [true, false]) {
    test(`publish step: draft=${draft} dry_run=${dryRun}`, t => {
      const { status, output, args } = runPublish(t, { draft, dryRun });
      assert.equal(status, 0, output);
      assert.equal(args.includes("--dry-run"), dryRun);
      assert.equal(output.includes("private-file.js"), !draft);
    });
  }
  test(`publish step fails when npm fails: draft=${draft}`, t => {
    const { status, output } = runPublish(t, { draft, dryRun: false, npmStatus: 1 });
    assert.equal(status, 1, output);
    if (draft) assert.equal(output, "::error::npm publish failed (npm error code E403)\n");
  });
}

test("only the draft job can write contents, and each job expects its own release state", () => {
  const [tagJob, draftJob] = workflow.split("\n  publish-draft:\n");
  assert.ok(draftJob, "missing publish-draft job");
  assert.match(tagJob, /contents: read/);
  assert.doesNotMatch(tagJob, /contents: write/);
  assert.match(tagJob, /EXPECT_DRAFT: 'false'/);
  assert.match(draftJob, /contents: write/);
  assert.match(draftJob, /EXPECT_DRAFT: 'true'/);
  assert.match(draftJob, /if: github\.ref_type == 'branch' && \(github\.ref == 'refs\/heads\/main' \|\| inputs\.dry_run\)/);
});

const guide = readFileSync(new URL("../openwiki/maintainers/releasing.md", import.meta.url), "utf8");
const step5 = guide.match(/^5\. Push the approved source[^]*?^   ```bash\n([^]*?)^   ```/m)?.[1];

for (const [description, tagStatus, pushStatus, remoteFix, shouldPublish] of [
  ["publishes when the remote tag resolves to the fix", 0, 0, "fix-sha", true],
  ["blocks publication after a failed push", 0, 1, "fix-sha", false],
  ["blocks publication without a remote tag", 0, 0, "", false],
  ["blocks publication when the remote tag resolves to another commit", 0, 0, "wrong-sha", false],
  ["reports what this run did when the tag already exists", 1, 0, "fix-sha", false],
]) {
  test(`release guide ${description}`, () => {
    assert.ok(step5, "missing step 5 release commands");
    assert.ok(step5.includes('"${fix}:refs/heads/main"'), "brace the fix variable in the push refspec");
    const stubs = String.raw`
      git() {
        case "$1" in
          tag) return "$TAG_STATUS" ;;
          push) return "$PUSH_STATUS" ;;
          ls-remote)
            test "$#" -eq 4 && test "$2" = --exit-code &&
              test "$4" = "refs/tags/$tag^{}" || return 99
            test -n "$REMOTE_FIX" || return 2
            printf '%s\t%s\n' "$REMOTE_FIX" "$4"
            ;;
          *) return 99 ;;
        esac
      }
      gh() { printf 'release published\n'; }
    `;
    const result = spawnSync("/bin/bash", ["-c", `${stubs}\n${step5}`], {
      encoding: "utf8",
      env: {
        PATH: "",
        TAG_STATUS: String(tagStatus),
        PUSH_STATUS: String(pushStatus),
        REMOTE_FIX: remoteFix,
        tag: "v1.2.3",
        fix: "fix-sha",
        public: "example/project",
        repo: "example/project",
      },
    });
    assert.ifError(result.error);
    assert.equal(result.stdout, shouldPublish ? "release published\n" : "", result.stderr);
    assert.equal(result.status === 0, shouldPublish, result.stderr);
    assert.equal(result.stderr, shouldPublish ? "" :
      "This run did not publish the draft. Check the push and verify the remote tag exists at the fix commit.\n");
  });
}
