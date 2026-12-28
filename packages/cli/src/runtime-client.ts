import {
  RUNTIME_ROUTES,
  STREAM_GAP_EVENT,
  STREAM_IDLE_EVENT,
  TURN_STREAM_END_EVENT,
  checkAbortReason,
  type AbortReason,
  type AbortRequest,
  type DevboxEndpoint,
  type ExecRequest,
  type HarnessEvent,
  type PersistResult,
  type PromptRequest,
  type PromptResponse,
  type RerunRequest,
  type RerunStatus,
  type RuntimeStatus,
  type StreamFrame,
  type StreamGap,
  type StreamIdle,
  type Turn,
  type TurnEnd,
  type TurnSummary,
} from "@pylot-devboxes/core";

/**
 * One item of a turn stream: "open" once the server accepted the connection,
 * then harness events (with their index as id), then exactly one end when the
 * server closes cleanly. "keepalive" marks an SSE comment (the runtime sends
 * one every 15 s): the connection is alive, though nothing happened.
 */
export type TurnStreamItem = { kind: "open" } | { kind: "keepalive" } | { kind: "event"; id?: number; event: HarnessEvent } | { kind: "end"; end: TurnEnd };

export interface TurnStreamOptions {
  signal?: AbortSignal;
  /** Resume after this event id (sent as Last-Event-ID); the server replays only later events. */
  lastEventId?: number;
}

/**
 * One item of the devbox stream (GET /v1/stream): "open" once accepted, then
 * frames (their seq is the resume id), a gap when the resume id was evicted,
 * and idle whenever nothing runs. The server never ends it; the client closes.
 */
export type DevboxStreamItem =
  | { kind: "open" }
  | { kind: "keepalive" }
  | { kind: "frame"; frame: StreamFrame }
  | { kind: "gap"; gap: StreamGap }
  | { kind: "idle"; idle: StreamIdle };

/** Client for the in-VM runtime API (packages/runtime). */
export interface RuntimeClient {
  /** When the endpoint credentials this client uses stop working, when they expire. */
  readonly expiresAt?: string;
  status(): Promise<RuntimeStatus>;
  persist(): Promise<PersistResult>;
  prompt(req: PromptRequest): Promise<PromptResponse>;
  renewAuth(): Promise<PromptResponse>;
  activateLocalAgentSpike?(credential: string): Promise<{ accepted: true }>;
  /** Start an operator exec (needs the runtime-control header); its turnId is the exec id. */
  exec(req: ExecRequest): Promise<PromptResponse>;
  /** Rerun a setup stage, the start hook or the readiness check in place (needs the runtime-control header). */
  rerun(req: RerunRequest): Promise<RerunStatus>;
  turns(): Promise<TurnSummary[]>;
  turn(turnId: string): Promise<Turn>;
  /**
   * Abort a queued or running turn or exec (an exec needs the runtime-control
   * header). Returns at once: a running one still reports running until it has stopped.
   * A reason outside ABORT_REASONS rejects before anything is sent: an older runtime would ignore it and abort.
   */
  abort(turnId: string, reason?: AbortReason): Promise<PromptResponse>;
  /** Stream a turn's events (replayed from the start or after lastEventId, then live) until it ends. */
  events(turnId: string, opts?: TurnStreamOptions): AsyncIterable<TurnStreamItem>;
  /** The devbox-wide stream (STREAM_CAPABILITY): after lastEventId (a seq), else the turns still in flight. */
  stream(opts?: TurnStreamOptions): AsyncIterable<DevboxStreamItem>;
}

export type RuntimeClientFactory = (endpoint: DevboxEndpoint, fetchImpl?: typeof fetch) => RuntimeClient;

export class RuntimeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    body: string,
  ) {
    super(`runtime ${path}: HTTP ${status}${body ? `: ${body.slice(0, 300)}` : ""}`);
    this.name = "RuntimeHttpError";
  }
}

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
  /** Set (to the comment text) for a comment line, which only parseSse({ comments: true }) yields. */
  comment?: string;
}

export interface ParseSseOptions {
  /** Also yield comment lines (keep-alives) as messages with `comment` set. */
  comments?: boolean;
}

/**
 * Incremental Server-Sent Events parser (WHATWG rules): handles any chunk
 * boundary, including mid-line, mid-CRLF and mid-UTF-8 sequence.
 */
export async function* parseSse(chunks: AsyncIterable<Uint8Array | string>, opts: ParseSseOptions = {}): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buf = "";
  let event = "";
  let data: string[] = [];
  let id: string | undefined;
  let pendingCR = false;

  function* lines(text: string): Generator<string> {
    if (pendingCR && text.startsWith("\n")) text = text.slice(1);
    pendingCR = false;
    buf += text;
    let i: number;
    while ((i = buf.search(/[\r\n]/)) !== -1) {
      const line = buf.slice(0, i);
      if (buf[i] === "\r") {
        if (i + 1 === buf.length) {
          pendingCR = true;
          buf = "";
        } else buf = buf.slice(buf[i + 1] === "\n" ? i + 2 : i + 1);
      } else buf = buf.slice(i + 1);
      yield line;
    }
  }

  function* handle(line: string): Generator<SseMessage> {
    if (line === "") {
      if (data.length) yield { event: event || "message", data: data.join("\n"), ...(id !== undefined ? { id } : {}) };
      event = "";
      data = [];
      return;
    }
    if (line.startsWith(":")) {
      if (opts.comments) yield { event: "", data: "", comment: line.slice(1).trimStart() };
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id") id = value;
  }

  for await (const chunk of chunks) {
    const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    for (const line of lines(text)) yield* handle(line);
  }
  for (const line of lines(decoder.decode())) yield* handle(line);
  // A final message without a terminating blank line is dropped, per spec.
}

const EVENT_TYPES = new Set(["session", "text", "tool_use", "tool_result", "usage", "warning", "error", "done"]);

/** Keepalive comments, skipped junk, or one parsed JSON object. Arrays stay objects, as before. */
function ssePayload(m: SseMessage): { kind: "keepalive" } | { kind: "skip" } | { kind: "data"; event: string; id?: string; value: unknown } {
  if (m.comment !== undefined) return { kind: "keepalive" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(m.data);
  } catch {
    return { kind: "skip" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "skip" };
  return { kind: "data", event: m.event, id: m.id, value: parsed };
}

/**
 * Map SSE messages to stream items per the TurnStream framing in core:
 * one `data:` HarnessEvent per message, then `event: end` with a TurnEnd.
 * Comments become keepalive items; unparseable or unknown payloads are skipped.
 */
export async function* turnStream(messages: AsyncIterable<SseMessage>): AsyncGenerator<TurnStreamItem> {
  for await (const m of messages) {
    const payload = ssePayload(m);
    if (payload.kind === "keepalive") {
      yield { kind: "keepalive" };
      continue;
    }
    if (payload.kind === "skip") continue;
    if (payload.event === TURN_STREAM_END_EVENT) {
      yield { kind: "end", end: payload.value as TurnEnd };
      return;
    }
    if (!EVENT_TYPES.has((payload.value as { type?: string }).type ?? "")) continue;
    const id = payload.id !== undefined && /^\d+$/.test(payload.id) ? Number(payload.id) : undefined;
    yield { kind: "event", ...(id !== undefined ? { id } : {}), event: payload.value as HarnessEvent };
  }
}

const FRAME_TYPES = new Set(["turn.start", "turn.event", "turn.end"]);

/** Map SSE messages to devbox stream items per the DevboxStream framing in core; malformed payloads are skipped. */
export async function* devboxStream(messages: AsyncIterable<SseMessage>): AsyncGenerator<DevboxStreamItem> {
  for await (const m of messages) {
    const payload = ssePayload(m);
    if (payload.kind === "keepalive") {
      yield { kind: "keepalive" };
      continue;
    }
    if (payload.kind === "skip") continue;
    const p = payload.value as Record<string, unknown>;
    if (payload.event === STREAM_GAP_EVENT) {
      if (typeof p.after === "number" && typeof p.oldest === "number" && Array.isArray(p.turnIds)) yield { kind: "gap", gap: payload.value as StreamGap };
    } else if (payload.event === STREAM_IDLE_EVENT) {
      if (typeof p.seq === "number") yield { kind: "idle", idle: payload.value as StreamIdle };
    } else if (payload.event === "message" && typeof p.seq === "number" && typeof p.turnId === "string" && FRAME_TYPES.has(p.type as string)) {
      yield { kind: "frame", frame: payload.value as StreamFrame };
    }
  }
}

/*
 * Aborting an SSE request is done here, not left to fetch. Node's fetch
 * (undici) links the caller's signal to the request only through a weakly
 * held AbortController inside its Request object; once garbage collection
 * takes that Request (nothing keeps it after the response arrives), aborting
 * the signal no longer ends the request or a pending body read. A caller's
 * deadline was then silently lost: an MCP wait blocked until the turn ended
 * instead of returning at its cap (live check 6b). The listeners below are
 * held by the signal itself, so the abort always reaches the request.
 */

/** The response, or the signal's reason once it aborts first; a response that arrives after that has its body cancelled. */
async function fetchUntilAborted(request: Promise<Response>, signal: AbortSignal | undefined): Promise<Response> {
  if (!signal) return request;
  signal.throwIfAborted();
  let onAbort!: () => void;
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([request, abort]);
  } catch (err) {
    if (signal.aborted) request.then((res) => res.body?.cancel().catch(() => undefined), () => undefined);
    throw err;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** The body's chunks until it ends; the signal's reason once it aborts, cancelling the body. Stopping early cancels it too. */
async function* bodyChunks(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let ended = false;
  // A cancel resolves a pending read as done; the check after it turns that into the abort.
  const onAbort = () => void reader.cancel(signal?.reason).catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        ended = true;
        return;
      }
      if (value) yield value;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function httpRuntimeClient(endpoint: DevboxEndpoint, fetchImpl: typeof fetch = fetch): RuntimeClient {
  const base = endpoint.baseUrl.replace(/\/+$/, "");
  const ordinaryHeaders = Object.fromEntries(Object.entries(endpoint.headers).filter(([key]) => key.toLowerCase() !== "x-pylot-runtime-control"));
  // The operator control capability goes only on the routes that require it, never on reads or streams.
  const controlHeaders = Object.fromEntries(Object.entries(endpoint.headers).filter(([key]) => key.toLowerCase() === "x-pylot-runtime-control"));
  const controlled: ReadonlySet<string> = new Set([RUNTIME_ROUTES.renewAuth, RUNTIME_ROUTES.exec, RUNTIME_ROUTES.rerun]);
  // Aborting an exec requires the capability too; the runtime ignores it on an agent turn's abort.
  const needsControl = (path: string) => controlled.has(path) || (path.startsWith(`${RUNTIME_ROUTES.turns}/`) && path.endsWith("/abort"));

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(base + path, {
      method,
      redirect: "error",
      headers: { ...ordinaryHeaders, ...(method === "POST" && needsControl(path) ? controlHeaders : {}), accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new RuntimeHttpError(res.status, path, await res.text().catch(() => ""));
    return (await res.json()) as T;
  }

  return {
    ...(endpoint.expiresAt ? { expiresAt: endpoint.expiresAt } : {}),
    status: () => call<RuntimeStatus>("GET", RUNTIME_ROUTES.status),
    persist: () => call<PersistResult>("POST", RUNTIME_ROUTES.persist),
    prompt: (req) => call<PromptResponse>("POST", RUNTIME_ROUTES.prompt, req),
    activateLocalAgentSpike: (credential) => call<{ accepted: true }>("POST", RUNTIME_ROUTES.localAgentSpike, credential),
    renewAuth: () => call<PromptResponse>("POST", RUNTIME_ROUTES.renewAuth),
    exec: (req) => call<PromptResponse>("POST", RUNTIME_ROUTES.exec, req),
    rerun: (req) => call<RerunStatus>("POST", RUNTIME_ROUTES.rerun, req),
    async turns() {
      const r = await call<TurnSummary[] | { turns: TurnSummary[] }>("GET", RUNTIME_ROUTES.turns);
      return Array.isArray(r) ? r : r.turns;
    },
    turn: (turnId) => call<Turn>("GET", RUNTIME_ROUTES.turn(turnId)),
    abort: async (turnId, reason) =>
      call<PromptResponse>("POST", RUNTIME_ROUTES.abort(turnId), reason === undefined ? undefined : ({ reason: checkAbortReason(reason) } satisfies AbortRequest)),
    async *events(turnId, opts = {}) {
      const path = RUNTIME_ROUTES.events(turnId);
      const { body } = await openSse(path, opts);
      yield { kind: "open" };
      yield* turnStream(parseSse(bodyChunks(body, opts.signal), { comments: true }));
    },
    async *stream(opts = {}) {
      const path = RUNTIME_ROUTES.stream;
      const { body } = await openSse(path, opts);
      yield { kind: "open" };
      yield* devboxStream(parseSse(bodyChunks(body, opts.signal), { comments: true }));
    },
  };

  async function openSse(path: string, { signal, lastEventId }: TurnStreamOptions = {}) {
    const res = await fetchUntilAborted(
      fetchImpl(base + path, {
        redirect: "error",
        headers: { ...ordinaryHeaders, accept: "text/event-stream", ...(lastEventId !== undefined ? { "last-event-id": String(lastEventId) } : {}) },
        ...(signal ? { signal } : {}),
      }),
      signal,
    );
    const body = res.body;
    if (!res.ok || !body) throw new RuntimeHttpError(res.status, path, await res.text().catch(() => ""));
    return { body };
  }
}
