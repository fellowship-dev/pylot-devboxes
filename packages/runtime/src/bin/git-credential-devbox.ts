#!/usr/bin/env node
import { runCredentialHelper } from "../git-credential-helper.js";

/** Executable git credential helper (legacy `github: helper` only). git invokes it as `git-credential-devbox <get|store|erase>`. */
async function main(): Promise<void> {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) stdin += chunk as string;
  const out = await runCredentialHelper(process.argv[2], stdin, { proxyUrl: process.env.DEVBOX_PROXY_URL });
  process.stdout.write(out);
}

main().catch((err: Error) => {
  // Never echo request input or credentials; git only needs a non-zero exit.
  process.stderr.write(`git-credential-devbox: ${err.message}\n`);
  process.exit(1);
});
