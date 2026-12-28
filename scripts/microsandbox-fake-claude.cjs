const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { writeFileSync } = require("node:fs");

assert.notEqual(process.getuid(), 0);
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
assert.ok(token);
assert.equal(createHash("sha256").update(token).digest("hex"), process.argv.at(-1));
writeFileSync("example.txt", "after\n");
writeFileSync("changes.patch", execFileSync("git", ["diff", "--", "example.txt"]));

function message(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}
message({ type: "assistant", message: { content: [{ type: "text", text: "Patched example.txt " + token }] } });
message({ type: "result", subtype: "success", is_error: false, result: "Patch ready" });
