import type { HarnessEvent } from "@pylot-devboxes/core";
import { asNumber, asObject, asString, failureMessage, type JsonObject, type StreamParser } from "@pylot-devboxes/harness-kit";

/**
 * Maps `opencode run --format json` events to harness events. Every event
 * carries `sessionID`; the first one becomes `session`. Text parts arrive
 * whole (not as deltas), tool parts only once they are `completed` or
 * `error`. There is no terminal event: success is exit code 0. Usage is
 * summed over every `step_finish` and reported once, before `done`.
 */
export function createOpenCodeParser(): StreamParser {
  let sessionId: string | undefined;
  let result: string | undefined;
  let errored = false;
  let steps = 0;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

  function onStepFinish(part: JsonObject): void {
    const tokens = asObject(part.tokens);
    const cache = asObject(tokens?.cache);
    steps++;
    usage.input += asNumber(tokens?.input) ?? 0;
    // OpenCode reports reasoning apart from output; both are billed as output.
    usage.output += (asNumber(tokens?.output) ?? 0) + (asNumber(tokens?.reasoning) ?? 0);
    usage.cacheRead += asNumber(cache?.read) ?? 0;
    usage.cacheWrite += asNumber(cache?.write) ?? 0;
    usage.cost += asNumber(part.cost) ?? 0;
  }

  return {
    get sessionId() {
      return sessionId;
    },
    get result() {
      return result;
    },
    push(message) {
      const events: HarnessEvent[] = [];
      const sid = asString(message.sessionID);
      if (sid && !sessionId) {
        sessionId = sid;
        events.push({ type: "session", sessionId: sid });
      }
      const part = asObject(message.part);
      switch (message.type) {
        case "text": {
          const text = asString(part?.text);
          if (text) {
            result = text;
            events.push({ type: "text", text });
          }
          break;
        }
        case "tool_use": {
          if (!part) break;
          const state = asObject(part.state);
          const id = asString(part.callID);
          const name = asString(part.tool) ?? "unknown";
          events.push({ type: "tool_use", id, name, input: state?.input });
          const status = asString(state?.status);
          if (status === "completed") events.push({ type: "tool_result", id, name, isError: false, output: text(state?.output) });
          else if (status === "error") events.push({ type: "tool_result", id, name, isError: true, output: text(state?.error) });
          break;
        }
        case "step_finish":
          if (part) onStepFinish(part);
          break;
        case "error":
          errored = true;
          events.push({ type: "error", message: errorMessage(asObject(message.error)) });
          break;
        default:
          // step_start, reasoning (only with --thinking) and anything newer.
          break;
      }
      return events;
    },
    finish({ exitCode, stderrTail }) {
      const events: HarnessEvent[] = [];
      if (steps > 0) {
        events.push({
          type: "usage",
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          // Cost is 0 for models without pricing in the config, which is every broker model: omit it rather than report $0.
          ...(usage.cost > 0 ? { costUsd: usage.cost } : {}),
        });
      }
      if (exitCode !== 0 && !errored) events.push({ type: "error", message: failureMessage("opencode", exitCode, stderrTail) });
      return events;
    },
  };
}

function text(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** `{ name: "APIError", data: { message } }` → "APIError: <message>". */
function errorMessage(error: JsonObject | undefined): string {
  const name = asString(error?.name);
  const message = asString(asObject(error?.data)?.message) ?? asString(error?.message);
  if (name && message) return `${name}: ${message}`;
  return message ?? name ?? "opencode error";
}
