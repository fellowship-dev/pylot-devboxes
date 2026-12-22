// Private stdio bridge for one operator-side prompt. Claude selects a name,
// never a command, target or argument. Each call re-enters the checked CLI.
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const [slot, spec] = process.argv.slice(2);
const probes = JSON.parse(spec);
const tool = {
  name: "probe", description: "Run a named read-only probe in the selected workspace",
  inputSchema: { type: "object", properties: { name: { type: "string", enum: Object.keys(probes) } },
    required: ["name"], additionalProperties: false },
};
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
function respond({ method, params }) {
  if (method === "initialize") return { protocolVersion: params.protocolVersion,
    capabilities: { tools: {} }, serverInfo: { name: "trial", version: "1.0.0" } };
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: [tool] };
  if (method !== "tools/call") return null;
  const args = params?.arguments;
  if (params?.name !== tool.name || typeof args?.name !== "string" ||
      Object.keys(args).length !== 1 || !Object.hasOwn(probes, args.name))
    return { isError: true, content: [{ type: "text", text: "Unknown probe" }] };
  const result = spawnSync(process.execPath, [cli, "exec", slot, "--", ...probes[args.name]], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 90_000, maxBuffer: 65536,
  });
  return { isError: result.status !== 0, content: [{ type: "text",
    text: result.status === 0 ? result.stdout : "Probe failed" }] };
}
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id == null) continue;
  const result = respond(request);
  console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id,
    ...(result ? { result } : { error: { code: -32601, message: "Unsupported method" } }) }));
}
