import { Command } from "commander";
import { expect, it } from "vitest";
import { replay } from "./openseo-replay.js";
import { registerTrial } from "./trial.js";
import { ANALYTICS_INVITATION } from "./analytics-command.js";
import { isOfflineCommand } from "./mcp/setup-route.js";

it("checks the regression and returns the same patch without shared state", () => {
  const result = replay();
  expect(result).toMatchObject({ mode: "replay", before: "SEO url api", after: "SEO URL API", verified: true });
  expect(result.patch).toContain('+  api: "API",');
  expect(result.patch).toContain('+  url: "URL",');
  expect(replay()).toEqual(result);
});

it("rejects changes that leave the bug or break an existing label", () => {
  expect(() => replay({ api: "API" })).toThrow();
  expect(() => replay({ api: "API", url: "URL", ai: "Ai" })).toThrow();
});

it("does not start a live task without separate consent", async () => {
  for (const flag of ["--live", "--yes"]) {
    const program = new Command().exitOverride();
    const statuses: number[] = [];
    registerTrial(program, (_, status) => statuses.push(status));
    await program.parseAsync(["try", flag], { from: "user" });
    expect(statuses).toEqual([2]);
  }
});

it("never needs operational YAML or prints ambient credentials for a replay", async () => {
  expect(isOfflineCommand(["--region", "auto", "try"])).toBe(true);
  expect(isOfflineCommand(["doctor", "--json"])).toBe(true);
  expect(isOfflineCommand(["devbox", "try"])).toBe(false);
  // A broken configuration must not keep anyone from turning usage counts off.
  expect(isOfflineCommand(["devbox", "analytics", "disable"])).toBe(true);
  expect(isOfflineCommand(["devbox", "ls"])).toBe(false);
  const program = new Command().exitOverride();
  let text = "";
  registerTrial(program, output => { text += output; });
  await program.parseAsync(["try", "--json"], { from: "user" });
  expect(JSON.parse(text)).toEqual(replay());
});

it("offers the same version of doctor without needing a global install", async () => {
  const program = new Command().version("2.10.7").exitOverride();
  let text = "";
  registerTrial(program, output => { text += output; });
  await program.parseAsync(["try"], { from: "user" });
  expect(text.trim().split("\n").at(-1)).toBe("npx --yes pylot-cli@2.10.7 doctor");
  // The one place outside help that mentions usage counts: a fixed line, and not in the JSON.
  expect(text.split("\n").filter(line => line.includes("analytics"))).toEqual([ANALYTICS_INVITATION]);
  // It is printed whatever the choice is, so it may state the default only.
  expect(ANALYTICS_INVITATION).toMatch(/are off by default\. .*analytics status.*analytics enable/);
});
