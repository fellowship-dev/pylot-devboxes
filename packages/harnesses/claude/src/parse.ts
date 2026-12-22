import type { HarnessEvent } from "@pylot-devboxes/core";
import { asNumber, asObject, asString, failureMessage, tailSuffix, type JsonObject, type StreamParser } from "@pylot-devboxes/harness-kit";

/**
 * Maps Claude Code `--output-format stream-json --verbose` messages to harness
 * events. Messages from subagents (non-null `parent_tool_use_id`) are not
 * nested into the turn: their text and usage are ignored, the parent's Task
 * tool_use/tool_result brackets them, and their tool calls and results become
 * trace-only `child_tool_use`/`child_tool_result` events (attributed to the
 * parent tool use id) so skill use inside a child agent is still observable.
 */
export function createClaudeParser(): StreamParser {
  let sessionId: string | undefined;
  let result: string | undefined;
  let sawResult = false;
  let errored = false;
  const toolNames = new Map<string, string>();
  /** The last model_call emitted, so repeats of one message id are only re-sent when its usage changes. */
  let lastCall: string | undefined;

  const error = (message: string): HarnessEvent => {
    errored = true;
    return { type: "error", message };
  };

  function onInfo(message: JsonObject): HarnessEvent[] {
    const version = asString(message.claude_code_version);
    const model = asString(message.model);
    return version === undefined && model === undefined ? [] : [{ type: "harness_info", ...(version !== undefined ? { version } : {}), ...(model !== undefined ? { model } : {}) }];
  }

  function onSession(id: string | undefined): HarnessEvent[] {
    if (!id || id === sessionId) return [];
    sessionId = id;
    return [{ type: "session", sessionId: id }];
  }

  function onAssistant(message: JsonObject): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    const call = modelCallEvent(message);
    if (call) events.push(call);
    for (const block of contentBlocks(message)) {
      if (block.type === "text") {
        const text = asString(block.text);
        if (text) events.push({ type: "text", text });
      } else if (block.type === "tool_use") {
        const name = asString(block.name) ?? "unknown";
        const id = asString(block.id);
        if (id) toolNames.set(id, name);
        events.push({ type: "tool_use", id, name, input: block.input });
      }
    }
    return events;
  }

  /**
   * One model_call per API call (trace-only): Claude Code
   * writes one assistant message per content block, each repeating the API
   * message id and its usage. Repeats are re-sent only when the usage changed,
   * so the observer can keep the latest. Output tokens are kept only once the
   * message has a stop_reason: before that, the stream carries the count from
   * the start of the response (verified with Claude Code 2.1.302: every
   * assistant message has stop_reason null and 1-4 output tokens, while the
   * result reports the real total).
   */
  function modelCallEvent(message: JsonObject): HarnessEvent | undefined {
    const inner = asObject(message.message);
    const callId = asString(inner?.id);
    if (!inner || !callId) return undefined;
    const usage = asObject(inner.usage);
    const final = typeof inner.stop_reason === "string";
    const event: HarnessEvent = {
      type: "model_call",
      callId,
      inputTokens: asNumber(usage?.input_tokens),
      ...(final ? { outputTokens: asNumber(usage?.output_tokens) } : {}),
      cacheReadTokens: asNumber(usage?.cache_read_input_tokens),
      cacheWriteTokens: asNumber(usage?.cache_creation_input_tokens),
    };
    const key = JSON.stringify(event);
    if (key === lastCall) return undefined;
    lastCall = key;
    return event;
  }

  /** A subagent message: only its tool calls and results, as trace-only child events. */
  function onChild(agentId: string, message: JsonObject): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    if (message.type === "assistant") {
      for (const block of contentBlocks(message)) {
        if (block.type === "text") {
          const text = asString(block.text);
          if (text) events.push({ type: "child_text", agentId, text });
          continue;
        }
        if (block.type !== "tool_use") continue;
        const name = asString(block.name) ?? "unknown";
        const id = asString(block.id);
        if (id) toolNames.set(id, name);
        events.push({ type: "child_tool_use", agentId, id, name, input: block.input });
      }
    } else if (message.type === "user") {
      for (const block of contentBlocks(message)) {
        if (block.type !== "tool_result") continue;
        const id = asString(block.tool_use_id);
        events.push({ type: "child_tool_result", agentId, id, name: id ? toolNames.get(id) : undefined, isError: block.is_error === true, output: toolResultText(block.content) });
      }
    }
    return events;
  }

  function onUser(message: JsonObject): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (const block of contentBlocks(message)) {
      if (block.type !== "tool_result") continue;
      const id = asString(block.tool_use_id);
      events.push({
        type: "tool_result",
        id,
        name: id ? toolNames.get(id) : undefined,
        isError: block.is_error === true,
        output: toolResultText(block.content),
      });
    }
    return events;
  }

  function onResult(message: JsonObject): HarnessEvent[] {
    sawResult = true;
    result = asString(message.result);
    const events = onSession(asString(message.session_id));
    const usage = usageEvent(message);
    if (usage) events.push(usage);
    if (message.is_error === true) {
      const detail = result ?? errorList(message.errors) ?? asString(message.subtype) ?? "unknown error";
      events.push(error(`claude reported an error: ${detail}`));
    }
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
      const parent = asString(message.parent_tool_use_id);
      if (parent !== undefined) return onChild(parent, message);
      switch (message.type) {
        case "system":
          return message.subtype === "init" ? [...onInfo(message), ...onSession(asString(message.session_id))] : [];
        case "assistant":
          return onAssistant(message);
        case "user":
          return onUser(message);
        case "result":
          return onResult(message);
        default:
          return [];
      }
    },
    finish({ exitCode, stderrTail }) {
      if (exitCode !== 0 && !errored) return [error(failureMessage("claude", exitCode, stderrTail))];
      if (exitCode === 0 && !sawResult) return [error(`claude ended without a result message${tailSuffix(stderrTail)}`)];
      return [];
    },
  };
}

function contentBlocks(message: JsonObject): JsonObject[] {
  const content = asObject(message.message)?.content;
  if (!Array.isArray(content)) return [];
  return content.map(asObject).filter((b): b is JsonObject => b !== undefined);
}

function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.map((part) => asString(asObject(part)?.text)).filter((t): t is string => t !== undefined);
  return texts.length ? texts.join("\n") : undefined;
}

/**
 * Claude reports uncached input, cache reads and cache writes separately.
 * The result's `usage` counts this process's API calls only, so its tokens are
 * per turn. `total_cost_usd` is not: Claude Code restores the session's cost
 * state from the transcript on `--resume` and keeps adding to it (verified live
 * with 2.1.302: a turn that failed before any API call reported zero tokens and
 * the previous turn's total unchanged). It is passed as sessionTotal.costUsd,
 * which the runtime turns into this turn's costUsd.
 */
function usageEvent(message: JsonObject): HarnessEvent | undefined {
  const usage = asObject(message.usage);
  const sessionCostUsd = asNumber(message.total_cost_usd);
  if (!usage && sessionCostUsd === undefined) return undefined;
  return {
    type: "usage",
    inputTokens: asNumber(usage?.input_tokens),
    outputTokens: asNumber(usage?.output_tokens),
    cacheReadTokens: asNumber(usage?.cache_read_input_tokens),
    cacheWriteTokens: asNumber(usage?.cache_creation_input_tokens),
    ...(sessionCostUsd !== undefined ? { sessionTotal: { costUsd: sessionCostUsd } } : {}),
  };
}

function errorList(errors: unknown): string | undefined {
  if (!Array.isArray(errors)) return undefined;
  const messages = errors.map((e) => (typeof e === "string" ? e : asString(asObject(e)?.message))).filter(Boolean);
  return messages.length ? messages.join("; ") : undefined;
}
