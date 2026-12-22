import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectSkillUse, readSkillEvidence, SkillRoots, typedSkillRequest, type SkillFs } from "./skills.js";

const roots = (extra?: string[]) => new SkillRoots({ repoDirs: ["/work/repo"], home: "/home/dev", ...(extra ? { extra } : {}) });

describe("SkillRoots: a skill is a SKILL.md directly inside a configured or cataloged skill root", () => {
  it("accepts the standard repo and home roots and plugin directories", () => {
    const r = roots();
    for (const p of [
      "/work/repo/.claude/skills/acme-x/SKILL.md",
      "/work/repo/.agents/skills/acme-x/SKILL.md",
      "/work/repo/.codex/skills/acme-x/SKILL.md",
      "/home/dev/.claude/skills/acme-x/SKILL.md",
      "/home/dev/.codex/skills/acme-x/SKILL.md",
      "~/.claude/skills/acme-x/SKILL.md",
      ".claude/skills/acme-x/SKILL.md",
      "/home/dev/.claude/plugins/cache/vendor/pack/skills/acme-x/SKILL.md",
    ]) expect(r.fromPath(p)?.skill, p).toBe("acme-x");
  });

  it("does not count ordinary files that merely look like skills", () => {
    const r = roots();
    for (const p of [
      "/work/repo/skills/pylot-cli/SKILL.md",
      "/work/repo/docs/skills/x/SKILL.md",
      "/tmp/skills/x/SKILL.md",
      "/work/repo/.claude/skills/x/nested/SKILL.md",
      "/work/repo/.claude/skills/x/SKILL.md.bak",
      "/work/repo/.claude/skills/../../secret/skills/x/SKILL.md",
      "/work/repo/.claude/skills/x/reference.md",
    ]) expect(r.fromPath(p), p).toBeUndefined();
  });

  it("supports a repository that vendors its skills when that root is configured (absolute or repo-relative)", () => {
    expect(roots(["skills"]).fromPath("/work/repo/skills/pylot-cli/SKILL.md")).toMatchObject({ skill: "pylot-cli" });
    expect(roots(["/opt/catalog/skills"]).fromPath("/opt/catalog/skills/y/SKILL.md")).toMatchObject({ skill: "y" });
    expect(roots(["skills"]).fromPath("/work/repo/other/x/SKILL.md")).toBeUndefined();
  });
});

describe("detectSkillUse", () => {
  const r = roots(["skills"]);
  it("recognises the Claude Skill tool by its skill (or older command) input, keeping the operator's name", () => {
    expect(detectSkillUse("claude", "Skill", { skill: "acme-billing-review" }, r)).toEqual({ skill: "acme-billing-review", method: "skill_tool" });
    expect(detectSkillUse("claude", "Skill", { command: "pdf" }, r)).toEqual({ skill: "pdf", method: "skill_tool" });
    expect(detectSkillUse("claude", "Skill", {}, r)).toBeUndefined();
  });

  it("recognises a Read of a SKILL.md under a skill root and nothing else", () => {
    const read = (file_path: string) => detectSkillUse("claude", "Read", { file_path }, r);
    expect(read("/home/dev/.claude/skills/acme-x/SKILL.md")).toEqual({ skill: "acme-x", method: "file_read", path: "/home/dev/.claude/skills/acme-x/SKILL.md" });
    expect(read("/work/repo/skills/pylot-cli/SKILL.md")).toMatchObject({ skill: "pylot-cli" });
    expect(read("/work/repo/docs/SKILL.md")).toBeUndefined();
    expect(read("/work/repo/README.md")).toBeUndefined();
  });

  it("without roots, only the Skill tool is recognised", () => {
    expect(detectSkillUse("claude", "Read", { file_path: "/home/dev/.claude/skills/acme-x/SKILL.md" })).toBeUndefined();
    expect(detectSkillUse("claude", "Skill", { skill: "pdf" })).toEqual({ skill: "pdf", method: "skill_tool" });
  });

  it("counts a shell read only when it is one plain read command with one skill path", () => {
    const sh = (command: string, harness = "codex", tool = "shell") => detectSkillUse(harness, tool, { command }, r);
    const p = "/home/dev/.codex/skills/pdf/SKILL.md";
    for (const ok of [`cat ${p}`, `head -50 ${p}`, `tail -n 20 ${p}`, `bat ${p}`, `sed -n '1,200p' ${p}`, `bash -lc "cat ${p}"`, `/bin/bash -lc 'sed -n 1,80p ${p}'`, "cat ~/.codex/skills/pdf/SKILL.md"]) {
      expect(sh(ok), ok).toMatchObject({ skill: "pdf", method: "file_read" });
    }
    for (const bad of [`cat ${p} | head`, `cat ${p} > /tmp/o`, `cat ${p} && ls`, `cat ${p}; ls`, `cat $(echo ${p})`, `grep todo ${p}`, `rg x ${p}`, `ls ${p}`, `find ${p}`, `nl ${p}`, `less ${p}`, `rm ${p}`, `sed -i s/a/b/ ${p}`, `cat ${p} /home/dev/.codex/skills/b/SKILL.md`, `cat /work/repo/README.md`, "echo hi"]) {
      expect(sh(bad), bad).toBeUndefined();
    }
    expect(sh(`cat /home/dev/.claude/skills/pdf/SKILL.md`, "claude", "Bash")).toMatchObject({ skill: "pdf" });
  });

  it("states the unsupported boundary: other harnesses and tools yield nothing", () => {
    expect(detectSkillUse("opencode", "skill", { name: "pdf" }, r)).toBeUndefined();
    expect(detectSkillUse("codex", "Skill", { skill: "pdf" }, r)).toBeUndefined();
  });
});

describe("typedSkillRequest", () => {
  it("reads a leading /name, and refuses paths and mid-sentence slashes", () => {
    expect(typedSkillRequest("/pdf summarise this")).toBe("pdf");
    expect(typedSkillRequest("/plugin:review")).toBe("plugin:review");
    expect(typedSkillRequest("please /pdf")).toBeUndefined();
    expect(typedSkillRequest("/etc/passwd")).toBeUndefined();
  });
});

/** An in-memory filesystem with symlinks. */
function memFs(files: Record<string, string>, links: Record<string, string> = {}): SkillFs {
  const resolve = (p: string) => {
    for (const [from, to] of Object.entries(links)) if (p === from || p.startsWith(`${from}/`)) return to + p.slice(from.length);
    return p;
  };
  return {
    readFile: (p) => files[resolve(p)],
    realpath: (p) => (files[resolve(p)] === undefined ? undefined : resolve(p)),
    isSymlink: (p) => p in links,
    size: (p) => files[resolve(p)]?.length,
  };
}

describe("readSkillEvidence", () => {
  const body = "---\nname: acme-x\ndescription: Reviews things carefully\nversion: 1.4\n---\n# Body\n";
  const hash = createHash("sha256").update(body).digest("hex");

  it("hashes the file at the exact path it was read from and extracts description and version", () => {
    const fs = memFs({ "/work/repo/.claude/skills/acme-x/SKILL.md": body });
    expect(readSkillEvidence("acme-x", { roots: roots(), fs, exactPath: "/work/repo/.claude/skills/acme-x/SKILL.md" })).toEqual({ hash, version: "1.4", description: "Reviews things carefully", path: "/work/repo/.claude/skills/acme-x/SKILL.md" });
  });

  it("hashes the file's actual bytes: invalid UTF-8 hashes as sha256sum would, and the front matter is parsed from the decoded text separately", () => {
    const bytes = Buffer.concat([Buffer.from("---\nname: acme-x\nversion: 2.1\n---\n"), Buffer.from([0xff, 0xfe, 0x80, 0x41]), Buffer.from("\n")]);
    // Through the real filesystem accessor: the bug was in how it read the file, not in the hashing call.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "skill-bytes-")));
    mkdirSync(join(dir, ".claude/skills/acme-x"), { recursive: true });
    const file = join(dir, ".claude/skills/acme-x/SKILL.md");
    writeFileSync(file, bytes);
    const got = readSkillEvidence("acme-x", { roots: new SkillRoots({ repoDirs: [dir], home: "/home/dev" }), exactPath: file });
    rmSync(dir, { recursive: true, force: true });
    expect(got).toMatchObject({ hash: createHash("sha256").update(bytes).digest("hex"), version: "2.1" });
    expect((got as { hash: string }).hash).not.toBe(createHash("sha256").update(bytes.toString("utf8")).digest("hex"));
  });

  it("finds a skill invoked by name in the roots; identical copies are not ambiguous, differing ones are", () => {
    const one = memFs({ "/home/dev/.codex/skills/acme-x/SKILL.md": body });
    expect(readSkillEvidence("acme-x", { roots: roots(), fs: one })).toMatchObject({ hash });
    const same = memFs({ "/home/dev/.codex/skills/acme-x/SKILL.md": body, "/work/repo/.claude/skills/acme-x/SKILL.md": body });
    expect(readSkillEvidence("acme-x", { roots: roots(), fs: same })).toMatchObject({ hash });
    const differ = memFs({ "/home/dev/.codex/skills/acme-x/SKILL.md": body, "/work/repo/.claude/skills/acme-x/SKILL.md": body + "more" });
    expect(readSkillEvidence("acme-x", { roots: roots(), fs: differ })).toEqual({ unavailable: "ambiguous" });
  });

  it("refuses symlinks and paths that resolve outside every root, oversize files, and unsafe names; says not_found otherwise", () => {
    const link = memFs({ "/etc/secret/SKILL.md": body }, { "/work/repo/.claude/skills/evil": "/etc/secret" });
    expect(readSkillEvidence("evil", { roots: roots(), fs: link })).toEqual({ unavailable: "unsafe" });
    expect(readSkillEvidence("evil", { roots: roots(), fs: link, exactPath: "/work/repo/.claude/skills/evil/SKILL.md" })).toEqual({ unavailable: "unsafe" });
    const fileLink = memFs({ "/work/repo/real.md": body }, { "/work/repo/.claude/skills/f/SKILL.md": "/work/repo/real.md" });
    expect(readSkillEvidence("f", { roots: roots(), fs: fileLink })).toEqual({ unavailable: "unsafe" });
    const big = memFs({ "/work/repo/.claude/skills/big/SKILL.md": "x".repeat(2_000_000) });
    expect(readSkillEvidence("big", { roots: roots(), fs: big })).toEqual({ unavailable: "unreadable" });
    expect(readSkillEvidence("missing", { roots: roots(), fs: memFs({}) })).toEqual({ unavailable: "not_found" });
    expect(readSkillEvidence("../../etc", { roots: roots(), fs: memFs({}) })).toEqual({ unavailable: "unsafe" });
    expect(readSkillEvidence("plugin:x", { roots: roots(), fs: memFs({}) })).toEqual({ unavailable: "not_found" });
  });
});
