const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { writeFileSync } = require("node:fs");

assert.notEqual(process.getuid(), 0);
const codex = process.argv[2] === "exec";
const token = codex ? process.env.PYLOT_FAKE_CODEX_ACCESS : process.env.CLAUDE_CODE_OAUTH_TOKEN;
assert.ok(token);
assert.equal(createHash("sha256").update(token).digest("hex"), process.argv.at(-1));
writeFileSync("example.txt", "after\n");
writeFileSync("changes.patch", execFileSync("git", ["diff", "--", "example.txt"]));

function message(event) {
  process.stdout.write(JSON.stringify(event) + "\n");
}
if (codex) {
  message({ type: "thread.started", thread_id: "00000000-0000-4000-8000-000000000001" });
  message({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "Patched example.txt " + token } });
  message({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Patch ready" } });
  message({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
} else {
  message({ type: "assistant", message: { content: [{ type: "text", text: "Patched example.txt " + token }] } });
  message({ type: "result", subtype: "success", is_error: false, result: "Patch ready" });
}
