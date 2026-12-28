import { Command } from "commander";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerDoctor } from "./doctor.js";

describe("pylot doctor", () => {
  let home: string;
  const marker = "SHOULD_NEVER_APPEAR";
  const run = async (args: string[], yaml?: string, env: Record<string, string> = {}, localWorkspace = "ready") => {
    const program = new Command().option("--region <name>");
    let text = "";
    let code = -1;
    registerDoctor(program, (out, status) => { text += out; code = status; }, () => ({
      home, cwd: home, env, readFile: () => yaml,
    }), async () => localWorkspace);
    await program.parseAsync(args, { from: "user" });
    expect(text).not.toContain(marker);
    expect(text).not.toContain(home);
    expect(code).toBe(0);
    return text;
  };

  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "pylot-doctor-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("points to setup without sending first-time users back to the replay", async () => {
    const result = JSON.parse(await run(["doctor", "--json"]));
    expect(result).toMatchObject({
      offline: true, replay: { ready: true }, aws: { settings: "absent" },
      cloudflare: { profile: "absent", companion: false },
    });
    expect(await run(["doctor"])).toContain("Local workspace: ready");
    expect(await run(["doctor"], undefined, {}, "Microsandbox cannot open /dev/kvm (EACCES).")).toContain("Local workspace: Microsandbox cannot open /dev/kvm (EACCES).");
    expect(await run(["doctor"])).toContain("Next: For a live task, choose a provider");
    writeFileSync(join(home, "npx"), "", { mode: 0o755 });
    expect(await run(["doctor"], undefined, { PATH: home })).toContain("/openwiki/handbook/agent-install.md#ask-the-person-first");
  });

  it("keeps broken settings, credentials, paths and parser diagnostics private", async () => {
    const file = join(home, "profile.json");
    writeFileSync(file, "{ " + marker);
    const env = { PYLOT_CLOUDFLARE_CONFIG: file, AWS_SECRET_ACCESS_KEY: marker, npm_config_prefix: file };
    const result = JSON.parse(await run(["doctor", "--json"], marker + ": [", env));
    expect(result).toMatchObject({
      replay: { ready: true }, aws: { settings: "invalid" },
      cloudflare: { profile: "invalid" }, npm: { globalPrefix: "unwritable" },
    });
    expect(await run(["doctor"], marker + ": [", env)).toContain("invalid");
  });

  it("distinguishes complete AWS fields from account verification", async () => {
    const yaml = "region: us-east-1\nbucket: " + marker + "\nexecutionRoleArn: " + marker;
    expect(JSON.parse(await run(["doctor", "--json"], yaml)).aws.settings).toBe("present");
    expect(JSON.parse(await run(["doctor", "--json"], "region: us-east-1")).aws.settings).toBe("incomplete");
    expect(JSON.parse(await run(["--region", "missing", "doctor", "--json"], yaml)).aws.settings).toBe("invalid");
  });

  it("inspects Cloudflare binding metadata only, never validating a credential", async () => {
    const dir = join(home, ".config", "pylot-cloudflare");
    mkdirSync(dir, { recursive: true });
    const bindingsFile = join(dir, "operator.json");
    const profile = join(dir, "profile.json");
    writeFileSync(profile, JSON.stringify({ origin: "https://example.org", bindingsFile }));
    const check = async () => JSON.parse(await run(["doctor", "--json"])).cloudflare.profile;
    expect(await check()).toBe("binding missing or unsafe");
    writeFileSync(bindingsFile, marker, { mode: 0o600 });
    expect(await check()).toBe("present");
    writeFileSync(profile, JSON.stringify({ origin: "https://example.org/" + marker, bindingsFile }));
    expect(await check()).toBe("invalid");
  });
});
