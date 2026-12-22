import type { HarnessEvent } from "@pylot-devboxes/core";
import { asNumber, asObject, asString, failureMessage, tailSuffix, type JsonObject, type StreamParser } from "@pylot-devboxes/harness-kit";

type ToolCall = { name: string; input?: unknown };

/**
 * Maps `codex exec --json` thread events to harness events. Codex reports
 * tools as items with a lifecycle (`item.started` → `item.updated` →
 * `item.completed`); some items only ever arrive completed, so a completed
 * tool item without a prior start emits its `tool_use` first. `error` items
 * are non-fatal notices (e.g. missing model metadata) and become warnings.
 */
export function createCodexParser(): StreamParser {
  let sessionId: string | undefined;
  let result: string | undefined;
  let completed = false;
  let lastError: string | undefined;
  const started = new Set<string>();

  // Codex emits a top-level `error` and then `turn.failed` with the same text.
  const error = (message: string): HarnessEvent[] => {
    if (message === lastError) return [];
    lastError = message;
    return [{ type: "error", message }];
  };

  function onItem(phase: "started" | "completed", item: JsonObject): HarnessEvent[] {
    const id = asString(item.id);
    if (phase === "completed" && item.type === "error") {
      const message = asString(item.message);
      return message ? [{ type: "warning", message }] : [];
    }
    if (phase === "completed" && item.type === "agent_message") {
      const text = asString(item.text);
      if (!text) return [];
      result = text;
      return [{ type: "text", text }];
    }
    const call = toolCall(item);
    if (!call) return [];
    const events: HarnessEvent[] = [];
    const seen = id !== undefined && started.has(id);
    if (!seen) {
      if (id) started.add(id);
      events.push({ type: "tool_use", id, ...call });
    }
    if (phase === "completed") events.push({ type: "tool_result", id, name: call.name, ...toolOutcome(item) });
    return events;
  }

  return {
    get sessionId() {
      return sessionId;
    },
    get result() {
      return result;
    },
    push(message) {
      switch (message.type) {
        case "thread.started": {
          const id = asString(message.thread_id);
          if (!id) return [];
          sessionId = id;
          return [{ type: "session", sessionId: id }];
        }
        case "item.started":
        case "item.completed": {
          const item = asObject(message.item);
          return item ? onItem(message.type === "item.started" ? "started" : "completed", item) : [];
        }
        case "turn.completed":
          completed = true;
          return [usageEvent(asObject(message.usage))];
        case "turn.failed":
          return error(asString(asObject(message.error)?.message) ?? "codex turn failed");
        case "error":
          return error(asString(message.message) ?? "codex error");
        default:
          return [];
      }
    },
    finish({ exitCode, stderrTail }) {
      if (lastError !== undefined) return [];
      if (exitCode !== 0) return [{ type: "error", message: failureMessage("codex", exitCode, stderrTail) }];
      if (!completed) return [{ type: "error", message: `codex ended without turn.completed${tailSuffix(stderrTail)}` }];
      return [];
    },
  };
}

function toolCall(item: JsonObject): ToolCall | undefined {
  switch (item.type) {
    case "command_execution":
      return { name: "shell", input: { command: item.command } };
    case "file_change":
      return { name: "file_change", input: { changes: item.changes } };
    case "mcp_tool_call":
      return { name: `${asString(item.server) ?? "mcp"}.${asString(item.tool) ?? "unknown"}`, input: item.arguments };
    case "web_search":
      return { name: "web_search", input: { query: item.query } };
    default:
      return undefined;
  }
}

function toolOutcome(item: JsonObject): { isError: boolean; output?: string } {
  const failed = item.status === "failed";
  switch (item.type) {
    case "command_execution": {
      const exitCode = asNumber(item.exit_code);
      return { isError: failed || (exitCode !== undefined && exitCode !== 0), output: asString(item.aggregated_output) };
    }
    case "file_change":
      return { isError: failed, output: describeChanges(item.changes) };
    case "mcp_tool_call": {
      const err = asString(asObject(item.error)?.message);
      return { isError: failed || err !== undefined, output: err ?? mcpText(item.result) };
    }
    default:
      return { isError: failed };
  }
}

function describeChanges(changes: unknown): string | undefined {
  if (!Array.isArray(changes)) return undefined;
  const lines = changes.map(asObject).map((c) => (c ? `${asString(c.kind) ?? "update"} ${asString(c.path) ?? "?"}` : undefined));
  return lines.filter(Boolean).join("\n") || undefined;
}

function mcpText(result: unknown): string | undefined {
  const content = asObject(result)?.content;
  if (!Array.isArray(content)) return result === undefined || result === null ? undefined : JSON.stringify(result);
  const texts = content.map((part) => asString(asObject(part)?.text)).filter((t): t is string => t !== undefined);
  return texts.join("\n") || undefined;
}

/**
 * Codex `input_tokens` include `cached_input_tokens`; the event reports them
 * apart. Codex reports no cost. `turn.completed` usage is the thread's running
 * total, not the turn's: after `codex exec resume` it continues from the
 * resumed thread (verified live with codex-cli 0.147.0, #33). It is passed as
 * sessionTotal, which the runtime turns into this turn's tokens. Reasoning
 * tokens are not reported separately.
 */
function usageEvent(usage: JsonObject | undefined): HarnessEvent {
  const input = asNumber(usage?.input_tokens);
  const cached = asNumber(usage?.cached_input_tokens);
  // An impossible pair cannot anchor either input counter for the next resume.
  const validPair = input !== undefined && cached !== undefined && Number.isSafeInteger(input)
    && Number.isSafeInteger(cached) && cached >= 0 && cached <= input;
  const totals = {
    inputTokens: validPair ? input - cached : undefined,
    outputTokens: asNumber(usage?.output_tokens),
    cacheReadTokens: validPair || input === undefined ? cached : undefined,
  };
  const sessionTotal = Object.fromEntries(Object.entries(totals).filter(([, v]) => v !== undefined));
  return { type: "usage", sessionTotal };
}
