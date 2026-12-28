import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { classifyTurnError, checkAbortReason, type AbortReason, type AbortRequest, EXEC_MAX_TIMEOUT_SECONDS, RERUN_STAGES, RUNTIME_ROUTES, type RerunRequest, STREAM_GAP_EVENT, STREAM_IDLE_EVENT, TURN_STREAM_END_EVENT, isTerminalTurn, type ExecRequest, type PromptRequest, type Turn, type TurnEnd, type TurnSummary } from "@pylot-devboxes/core";
import { handleHook, matchHook, type HookOptions } from "./hooks.js";
import { HookCallerGuard, type ProcReader } from "./hook-caller.js";
import { RuntimeError, type DevboxRuntime } from "./runtime.js";
import { silentLogger, type Logger } from "./system.js";

/**
 * Runtime HTTP API (node:http, no framework): the RUNTIME_ROUTES contract in
 * core, plus the Lambda MicroVM lifecycle hooks on the same port. Errors are
 * JSON `{ "error": "..." }`.
 */

export const MAX_BODY_BYTES = 1024 * 1024;

export interface ServerOptions {
  runtime: DevboxRuntime;
  logger?: Logger;
  /** When set, every request must carry `Authorization: Bearer <token>` (local provider). */
  apiToken?: string;
  hooks?: Omit<HookOptions, "logger">;
  /** SSE keep-alive comment interval. */
  heartbeatMs?: number;
  /** Reads /proc/net/tcp{,6} to identify a hook caller's uid (KTD17). Default: the real /proc. */
  procReader?: ProcReader;
}

/** Turn kinds only the operator may abort (the agent shares the API's port). Normal turns omit kind. */
const OPERATOR_ABORT_KINDS: ReadonlySet<string> = new Set(["exec"]);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), "cache-control": "no-store" });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, `body exceeds ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body is not valid JSON");
  }
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const header = req.headers.authorization ?? "";
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function summary(t: Turn): TurnSummary {
  const { events, ...rest } = t;
  return { ...rest, eventCount: events.length };
}

function snapshotTurn(t: Turn) {
  // The final exec event also carries the timeout or cancellation exit code.
  const end = t.kind === "exec" ? t.events.at(-1) : undefined;
  return {
    id: t.id, kind: t.kind ?? "model", status: t.status, startedAt: t.startedAt, finishedAt: t.finishedAt,
    exitCode: end?.type === "done" ? end.exitCode : undefined, errorClass: classifyTurnError(t.status, t.error),
    abortReason: t.abortReason, abortPhase: t.abortPhase,
  };
}

function parsePrompt(body: unknown): PromptRequest {
  const b = body as Partial<PromptRequest> | undefined;
  if (!b || typeof b.prompt !== "string" || !b.prompt.trim()) throw new HttpError(400, "prompt is required");
  if (b.model !== undefined && typeof b.model !== "string") throw new HttpError(400, "model must be a string");
  if (b.cwd !== undefined && typeof b.cwd !== "string") throw new HttpError(400, "cwd must be a string");
  return { prompt: b.prompt, ...(b.model ? { model: b.model } : {}), ...(b.cwd ? { cwd: b.cwd } : {}) };
}

function parseExec(body: unknown): ExecRequest {
  const b = body as Partial<ExecRequest> | undefined;
  if (!b || !Array.isArray(b.argv) || b.argv.length === 0 || !b.argv.every((a) => typeof a === "string") || !b.argv[0]) throw new HttpError(400, "argv must be a non-empty array of strings");
  if (b.cwd !== undefined && typeof b.cwd !== "string") throw new HttpError(400, "cwd must be a string");
  const t = b.timeoutSeconds;
  if (t !== undefined && (typeof t !== "number" || !Number.isInteger(t) || t < 1 || t > EXEC_MAX_TIMEOUT_SECONDS)) {
    throw new HttpError(400, `timeoutSeconds must be a whole number from 1 to ${EXEC_MAX_TIMEOUT_SECONDS}`);
  }
  return { argv: b.argv, ...(b.cwd !== undefined ? { cwd: b.cwd } : {}), ...(t !== undefined ? { timeoutSeconds: t } : {}) };
}

/** No body, or one without a reason, is an abort without a reason: what older clients send. */
function parseAbort(body: unknown): AbortReason | undefined {
  if (body === undefined) return undefined;
  const reason = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as AbortRequest).reason : null;
  if (reason === undefined) return undefined;
  try {
    return checkAbortReason(reason);
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
}

function parseRerun(body: unknown): RerunRequest {
  const b = body as Partial<RerunRequest> | undefined;
  const stage = RERUN_STAGES.find((s) => s === b?.stage);
  if (!stage) throw new HttpError(400, `stage must be one of ${RERUN_STAGES.join(", ")}`);
  return { stage };
}

export function createRuntimeServer(opts: ServerOptions): Server {
  const logger = opts.logger ?? silentLogger;
  const { runtime } = opts;
  // Without a bearer token (Lambda) the in-VM agent can reach every route, so hooks are tied to the
  // first /run caller's uid. The local provider's bearer already authenticates every request.
  const hookCallers = new HookCallerGuard({ enforceUid: !opts.apiToken, logger, ...(opts.procReader ? { procReader: opts.procReader } : {}) });
  const operatorControl = (req: IncomingMessage): boolean => Boolean(opts.apiToken) || runtime.authorizeRenewal(req.headers["x-pylot-runtime-control"]);

  const streamEvents = (req: IncomingMessage, res: ServerResponse, turn: Turn): void => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const lastId = Number(req.headers["last-event-id"]);
    const from = Number.isInteger(lastId) && lastId >= 0 ? lastId + 1 : 0;
    const writeEvent = (index: number, data: unknown) => res.write(`id: ${index}\ndata: ${JSON.stringify(data)}\n\n`);
    const writeEnd = (t: Turn) => {
      const end: TurnEnd = { turnId: t.id, status: t.status, sessionId: t.sessionId, result: t.result, error: t.error };
      res.write(`event: ${TURN_STREAM_END_EVENT}\ndata: ${JSON.stringify(end)}\n\n`);
      res.end();
    };
    // Replay and subscribe synchronously: no event can slip in between.
    turn.events.forEach((e, i) => i >= from && writeEvent(i, e));
    if (isTerminalTurn(turn.status)) return writeEnd(turn);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), opts.heartbeatMs ?? 15_000);
    heartbeat.unref?.();
    const unsubscribe = runtime.subscribe(turn.id, (u) => {
      if (u.kind === "event") writeEvent(u.index, u.event);
      else {
        clearInterval(heartbeat);
        writeEnd(u.turn);
      }
    });
    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  };

  /**
   * GET /v1/stream (KTD7): the replay owed after Last-Event-ID (a gap frame
   * first when it was evicted), then live frames; an idle frame whenever
   * nothing is running or queued. Never ends by itself: the client closes.
   */
  const streamDevbox = (req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    const header = req.headers["last-event-id"];
    const lastId = header === undefined ? undefined : Number(header);
    const writeIdle = (seq: number) => res.write(`event: ${STREAM_IDLE_EVENT}\ndata: ${JSON.stringify({ seq })}\n\n`);
    // Replay and subscribe synchronously: no frame can slip in between.
    const { gap, frames } = runtime.stream.replay(Number.isInteger(lastId) && lastId! >= 0 ? lastId : undefined);
    if (gap) res.write(`event: ${STREAM_GAP_EVENT}\ndata: ${JSON.stringify(gap)}\n\n`);
    for (const f of frames) res.write(`id: ${f.frame.seq}\ndata: ${f.json}\n\n`);
    if (!runtime.active) writeIdle(runtime.stream.latest);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), opts.heartbeatMs ?? 15_000);
    heartbeat.unref?.();
    const unsubscribe = runtime.stream.subscribe((u) => {
      if (u.kind === "idle") writeIdle(u.seq);
      else res.write(`id: ${u.stored.frame.seq}\ndata: ${u.stored.json}\n\n`);
    });
    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://runtime");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method ?? "GET";

    if (!authorized(req, opts.apiToken)) throw new HttpError(401, "unauthorized");

    const hook = matchHook(path);
    if (hook) {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      const caller = await hookCallers.admit(hook, req, runtime.payload !== undefined);
      if ("refused" in caller) {
        logger.info("lifecycle hook refused", { hook, reason: caller.refused });
        throw new HttpError(403, caller.refused);
      }
      const body = await readJson(req);
      const out = await handleHook(hook, body, runtime, { logger, ...opts.hooks });
      if (out.status === 200) hookCallers.accepted(hook, caller.uid);
      return send(res, out.status, out.body);
    }

    const want = (m: string) => {
      if (method !== m) throw new HttpError(405, "method not allowed");
    };

    switch (path) {
      case RUNTIME_ROUTES.status:
        want("GET");
      {
        const status = runtime.status();
        return send(res, 200, { ...status, runtime: { ...status.runtime!, hookAuth: hookCallers.mode } });
      }
      case RUNTIME_ROUTES.localAgentSpike: {
        want("POST");
        if (!opts.apiToken) throw new HttpError(404, "local agent spike is disabled");
        const input = await readJson(req);
        return send(res, 200, runtime.activateLocalAgentSpike(input));
      }
      case RUNTIME_ROUTES.prompt:
        want("POST");
        return send(res, 202, runtime.prompt(parsePrompt(await readJson(req))));
      case RUNTIME_ROUTES.renewAuth:
        want("POST");
        if (!operatorControl(req)) throw new HttpError(403, "operator runtime control authorization required");
        if (await readJson(req) !== undefined) throw new HttpError(400, "auth renewal requires an empty body");
        return send(res, 202, runtime.renewAuth());
      case RUNTIME_ROUTES.exec:
        want("POST");
        if (!operatorControl(req)) throw new HttpError(403, "operator runtime control authorization required");
        return send(res, 202, runtime.exec(parseExec(await readJson(req))));
      case RUNTIME_ROUTES.rerun:
        want("POST");
        if (!operatorControl(req)) throw new HttpError(403, "operator runtime control authorization required");
        return send(res, 202, runtime.rerun(parseRerun(await readJson(req)).stage));
      case RUNTIME_ROUTES.persist: {
        want("POST");
        if (runtime.rerunning) throw new HttpError(409, "a rerun is in progress; checkpoint after it ends");
        const result = await runtime.checkpoint("manual");
        if (!result) throw new HttpError(409, "nothing to persist before the repos are cloned");
        return send(res, result.ok ? 200 : 502, result);
      }
      case RUNTIME_ROUTES.turnSnapshot: {
        want("GET");
        if (!operatorControl(req)) throw new HttpError(403, "operator runtime control authorization required");
        const turns = runtime.turns().filter(t => t.kind !== "auth-renew" && isTerminalTurn(t.status)).slice(-100);
        return send(res, 200, { devboxId: runtime.payload?.devboxId, turns: turns.map(snapshotTurn) });
      }
      case RUNTIME_ROUTES.turns:
        want("GET");
        return send(res, 200, { turns: runtime.turns().map(summary) });
      case RUNTIME_ROUTES.stream:
        want("GET");
        return streamDevbox(req, res);
    }

    if (!path.startsWith(`${RUNTIME_ROUTES.turns}/`)) throw new HttpError(404, "not found");
    const rawId = path.slice(RUNTIME_ROUTES.turns.length + 1).split("/")[0] ?? "";
    const turn = runtime.turn(decodeURIComponent(rawId));
    if (!turn) throw new HttpError(404, "turn not found");
    switch (path) {
      case RUNTIME_ROUTES.turn(turn.id):
        want("GET");
        return send(res, 200, turn);
      case RUNTIME_ROUTES.events(turn.id):
        want("GET");
        return streamEvents(req, res, turn);
      case RUNTIME_ROUTES.abort(turn.id): {
        want("POST");
        if (turn.kind !== undefined && OPERATOR_ABORT_KINDS.has(turn.kind) && !operatorControl(req)) throw new HttpError(403, "operator runtime control authorization required");
        const reason = parseAbort(await readJson(req));
        const t = runtime.abort(turn.id, reason);
        if (!t) throw new HttpError(404, "turn not found"); // Its record was dropped while the body arrived.
        return send(res, 200, { turnId: t.id, status: t.status });
      }
    }
    throw new HttpError(404, "not found");
  };

  return createServer((req, res) => {
    route(req, res).catch((err: Error) => {
      const status = err instanceof HttpError || err instanceof RuntimeError ? err.status : 500;
      if (status === 500) logger.error("request failed", { path: req.url, error: err.message });
      if (res.headersSent) return void res.end();
      send(res, status, { error: status === 500 ? "internal error" : err.message });
    });
  });
}
