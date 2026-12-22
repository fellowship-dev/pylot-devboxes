import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";

const { DEVBOX_ID, RUNTIME_API_TOKEN } = process.env;
if (!DEVBOX_ID || !RUNTIME_API_TOKEN) throw new Error("Missing devbox environment");
const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "build-cli.test.mjs"], {
  cwd: "/trial", encoding: "utf8", timeout: 60_000,
});
const receipt = {
  id: DEVBOX_ID,
  processMarker: randomUUID(),
  source: createHash("sha256").update(readFileSync("/trial/build-cli.mjs")).digest("hex"),
  exit: result.status,
  tests: Number(result.stdout?.match(/^# tests (\d+)$/m)?.[1] ?? 0),
  passed: Number(result.stdout?.match(/^# pass (\d+)$/m)?.[1] ?? 0),
};
createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + RUNTIME_API_TOKEN) {
    res.writeHead(401).end();
    return;
  }
  res.end(JSON.stringify(receipt));
}).listen(8080, "0.0.0.0");
