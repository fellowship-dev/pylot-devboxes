/** A decoded JSON object from one JSONL line. Non-object lines are dropped. */
export type JsonObject = Record<string, unknown>;

/**
 * Split a chunked text stream into parsed JSON objects. Chunks may cut lines
 * anywhere; blank, non-JSON and non-object lines are ignored because CLIs
 * occasionally print plain warnings to stdout.
 */
export async function* jsonLines(chunks: AsyncIterable<string>): AsyncGenerator<JsonObject> {
  let buffered = "";
  for await (const chunk of chunks) {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const parsed = parseLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (parsed) yield parsed;
      newline = buffered.indexOf("\n");
    }
  }
  const last = parseLine(buffered);
  if (last) yield last;
}

function parseLine(line: string): JsonObject | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

/** Drain a stream, keeping only the last `max` characters. */
export async function collectTail(chunks: AsyncIterable<string>, max = 4096): Promise<string> {
  let tail = "";
  for await (const chunk of chunks) {
    tail = (tail + chunk).slice(-max);
  }
  return tail;
}

export function asObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
