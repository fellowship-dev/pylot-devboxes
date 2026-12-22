#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { runPrCli } from "../devbox-pr.js";

async function readBody(file: string): Promise<string> {
  if (file !== "-") return readFile(file, "utf8");
  let s = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) s += chunk as string;
  return s;
}

runPrCli(process.argv.slice(2), {
  proxyUrl: process.env.DEVBOX_PROXY_URL,
  home: process.env.HOME ?? homedir(),
  readFile: (p) => readFile(p, "utf8"),
  readBody,
  stdout: (s) => void process.stdout.write(s),
  stderr: (s) => void process.stderr.write(s),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: Error) => {
    process.stderr.write(`devbox-pr: ${err.message}\n`);
    process.exitCode = 1;
  },
);
