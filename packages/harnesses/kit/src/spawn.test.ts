import { expect, it } from "vitest";
import { createNodeSpawner } from "./spawn.js";

const env = { PATH: process.env.PATH ?? "" };
it("keeps ordinary child stdin ignored", async () => {
  const proc = createNodeSpawner()(process.execPath, ["-e", "process.stdin.on('end',()=>process.stdout.write('ended'));process.stdin.resume()"], { cwd: process.cwd(), env });
  expect(proc.stdin).toBeUndefined();
  let output = "";
  for await (const chunk of proc.stdout) output += chunk;
  expect(await proc.exit).toBe(0);
  expect(output).toBe("ended");
});
it("provides requested input pipe and waits for child close", async () => {
  const proc = createNodeSpawner()(process.execPath, ["-e", "process.stdin.on('data',chunk=>process.stdout.write(chunk));process.stdin.on('end',()=>process.exit(0))"], { cwd: process.cwd(), env, stdin: "pipe" });
  proc.stdin!.write("fixture-input");
  proc.stdin!.end();
  let output = "";
  for await (const chunk of proc.stdout) output += chunk;
  expect(await proc.exit).toBe(0);
  expect(output).toBe("fixture-input");
});
it("resolves a failed spawn after its close boundary", async () => {
  const proc = createNodeSpawner()("/missing-fixture-executable", [], { cwd: process.cwd(), env, stdin: "pipe" });
  expect(await proc.exit).toBe(127);
});
