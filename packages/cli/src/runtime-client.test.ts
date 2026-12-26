import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { httpRuntimeClient, parseSse, RuntimeHttpError, turnStream, type SseMessage } from "./runtime-client.js";

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

async function* fromChunks(chunks: (string | Uint8Array)[]) {
  for (const c of chunks) yield c;
}

const FIXTURE = [
  ": keepalive",
  "",
  "event: harness",
  'data: {"type":"text","text":"héllo"}',
  "id: 1",
  "",
  'data: {"type":"tool_use",',
  'data: "name":"Edit"}',
  "",
  "event: status",
  'data: {"status":"running"}',
  "",
  'data: {"type":"done","exitCode":0}',
  "",
  'data: {"type":"text","text":"after done"}',
  "",
  'data: {"type":"text","text":"unterminated, dropped"}',
].join("\r\n") + "\r\n";

describe("parseSse", () => {
  const expected: SseMessage[] = [
    { event: "harness", data: '{"type":"text","text":"héllo"}', id: "1" },
    { event: "message", data: '{"type":"tool_use",\n"name":"Edit"}', id: "1" },
    { event: "status", data: '{"status":"running"}', id: "1" },
    { event: "message", data: '{"type":"done","exitCode":0}', id: "1" },
    { event: "message", data: '{"type":"text","text":"after done"}', id: "1" },
  ];

  it("parses a whole stream", async () => {
    expect(await collect(parseSse(fromChunks([FIXTURE])))).toEqual(expected);
  });

  it("is independent of chunk boundaries, including mid-CRLF and mid-UTF-8", async () => {
    const bytes = new TextEncoder().encode(FIXTURE);
    for (const size of [1, 2, 3, 5, 7, 13]) {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
      expect(await collect(parseSse(fromChunks(chunks)))).toEqual(expected);
    }
  });

  it("handles bare LF and CR line endings", async () => {
    const lf = await collect(parseSse(fromChunks(["data: a\n\ndata: b\r\rdata: c\n"])));
    expect(lf.map((m) => m.data)).toEqual(["a", "b"]);
  });
});

describe("turnStream", () => {
  it("maps messages to events and skips non-events", async () => {
    const items = await collect(turnStream(parseSse(fromChunks([FIXTURE]))));
    expect(items).toEqual([
      { kind: "event", id: 1, event: { type: "text", text: "héllo" } },
      { kind: "event", id: 1, event: { type: "tool_use", name: "Edit" } },
      { kind: "event", id: 1, event: { type: "done", exitCode: 0 } },
      { kind: "event", id: 1, event: { type: "text", text: "after done" } },
    ]);
  });

  it("stops at the runtime's end message and yields its TurnEnd", async () => {
    const stream = 'id: 0\ndata: {"type":"text","text":"a"}\n\nevent: end\ndata: {"turnId":"t","status":"aborted"}\n\ndata: {"type":"text","text":"b"}\n\n';
    expect(await collect(turnStream(parseSse(fromChunks([stream]))))).toEqual([
      { kind: "event", id: 0, event: { type: "text", text: "a" } },
      { kind: "end", end: { turnId: "t", status: "aborted" } },
    ]);
  });
});

describe("httpRuntimeClient", () => {
  it("confines the control capability to renewal, excluding ordinary RPC and SSE", async () => {
    const seen: RequestInit[] = [];
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: { "X-PyLoT-RuNtImE-CoNtRoL": "private-control", authorization: "Bearer local" } }, (async (url, init) => {
      seen.push(init!);
      if (String(url).endsWith("/events")) return new Response('event: end\ndata: {"turnId":"t1","status":"done"}\n\n');
      return Response.json({ turnId: "t1", status: "queued" });
    }) as typeof fetch);
    await c.status(); await c.persist(); await c.prompt({ prompt: "work" }); await c.turn("t1");
    await collect(c.events("t1"));
    for (const init of seen) {
      expect(Object.keys(init.headers!).map((k) => k.toLowerCase())).not.toContain("x-pylot-runtime-control");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer local");
      expect(init.redirect).toBe("error");
    }
    await c.renewAuth();
    expect((seen.at(-1)!.headers as Record<string, string>)["X-PyLoT-RuNtImE-CoNtRoL"]).toBe("private-control");
    await c.exec({ argv: ["id", "-un"], timeoutSeconds: 600 });
    expect(seen.at(-1)).toMatchObject({ method: "POST", body: JSON.stringify({ argv: ["id", "-un"], timeoutSeconds: 600 }) });
    expect((seen.at(-1)!.headers as Record<string, string>)["X-PyLoT-RuNtImE-CoNtRoL"]).toBe("private-control");
  });

  it("posts an abort to the turn's route with the control capability, which an exec's abort requires", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const c = httpRuntimeClient({ baseUrl: "https://vm.example/", headers: { "x-pylot-runtime-control": "private-control", authorization: "Bearer local" } }, (async (url, init) => {
      seen.push({ url: String(url), init: init! });
      return Response.json({ turnId: "t 1", status: "running" });
    }) as typeof fetch);
    expect(await c.abort("t 1")).toEqual({ turnId: "t 1", status: "running" });
    expect(seen[0]!.url).toBe("https://vm.example/v1/turns/t%201/abort");
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.body).toBeUndefined();
    expect((seen[0]!.init.headers as Record<string, string>)["x-pylot-runtime-control"]).toBe("private-control");
    await c.abort("t 1", "superseded");
    expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ reason: "superseded" });
    // A runtime from before reasons ignores the body, so the client must refuse a wrong one itself.
    await expect(c.abort("t 1", "because" as never)).rejects.toThrow("reason must be one of caller_cancel, superseded, client_timeout, operator_stop, other");
    expect(seen).toHaveLength(2);
  });

  it("resumes a turn stream with Last-Event-ID, reports event ids and the open connection, and carries the endpoint expiry", async () => {
    const seen: RequestInit[] = [];
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: { authorization: "Bearer t" }, expiresAt: "2026-10-16T13:00:00.000Z" }, (async (_url, init) => {
      seen.push(init!);
      return new Response('id: 4\ndata: {"type":"text","text":"e4"}\n\nevent: end\ndata: {"turnId":"t1","status":"done"}\n\n');
    }) as typeof fetch);
    expect(c.expiresAt).toBe("2026-10-16T13:00:00.000Z");
    const signal = new AbortController().signal;
    expect(await collect(c.events("t1", { lastEventId: 3, signal }))).toEqual([
      { kind: "open" },
      { kind: "event", id: 4, event: { type: "text", text: "e4" } },
      { kind: "end", end: { turnId: "t1", status: "done" } },
    ]);
    expect(seen[0]!.headers).toEqual({ authorization: "Bearer t", accept: "text/event-stream", "last-event-id": "3" });
    expect(seen[0]!.signal).toBe(signal);
    await collect(c.events("t1"));
    expect(Object.keys(seen[1]!.headers!)).not.toContain("last-event-id");
  });

  it("reads the devbox stream: frames with their seq, gap and idle, resuming with Last-Event-ID and no control header (U6)", async () => {
    const seen: Array<[string, RequestInit]> = [];
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: { authorization: "Bearer t", "x-pylot-runtime-control": "private" } }, (async (url, init) => {
      seen.push([String(url), init!]);
      return new Response(
        'event: gap\ndata: {"after":2,"oldest":7,"turnIds":["t1"]}\n\n' +
          'id: 7\ndata: {"seq":7,"at":"2026-10-17T12:00:00.000Z","type":"turn.event","turnId":"t1","index":3,"event":{"type":"text","text":"x"}}\n\n' +
          'id: 8\ndata: {"seq":8,"at":"2026-10-17T12:00:01.000Z","type":"bogus","turnId":"t1"}\n\n' +
          ": keep-alive\n\n" +
          'event: idle\ndata: {"seq":8}\n\n',
      );
    }) as typeof fetch);
    expect(await collect(c.stream({ lastEventId: 2 }))).toEqual([
      { kind: "open" },
      { kind: "gap", gap: { after: 2, oldest: 7, turnIds: ["t1"] } },
      { kind: "frame", frame: { seq: 7, at: "2026-10-17T12:00:00.000Z", type: "turn.event", turnId: "t1", index: 3, event: { type: "text", text: "x" } } },
      { kind: "keepalive" },
      { kind: "idle", idle: { seq: 8 } },
    ]);
    expect(seen[0]![0]).toBe("https://vm.example/v1/stream");
    expect(seen[0]![1].headers).toEqual({ authorization: "Bearer t", accept: "text/event-stream", "last-event-id": "2" });
  });

  it("surfaces SSE keep-alive comments as keepalive items so a caller can tell a quiet stream from a dead one", async () => {
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: {} }, (async () =>
      new Response(': keep-alive\n\nid: 0\ndata: {"type":"text","text":"e0"}\n\n: keep-alive\n\nevent: end\ndata: {"turnId":"t1","status":"done"}\n\n')) as typeof fetch);
    expect(await collect(c.events("t1"))).toEqual([
      { kind: "open" },
      { kind: "keepalive" },
      { kind: "event", id: 0, event: { type: "text", text: "e0" } },
      { kind: "keepalive" },
      { kind: "end", end: { turnId: "t1", status: "done" } },
    ]);
  });

  it("refuses cross-origin redirects instead of leaking the renewal capability", async () => {
    let received = 0;
    const other = createServer((_req, res) => { received++; res.end("unexpected"); });
    const redirect = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/stolen` }); res.end(); });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => redirect.listen(0, "127.0.0.1", r));
    try {
      const c = httpRuntimeClient({ baseUrl: `http://127.0.0.1:${(redirect.address() as AddressInfo).port}`, headers: { "x-pylot-runtime-control": "private-control" } });
      await expect(c.renewAuth()).rejects.toThrow();
      expect(received).toBe(0);
    } finally {
      await Promise.all([new Promise<void>((r) => redirect.close(() => r())), new Promise<void>((r) => other.close(() => r()))]);
    }
  });

  it("posts an empty renewal request using only the endpoint authorization", async () => {
    const seen: RequestInit[] = [];
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: { authorization: "Bearer endpoint-only" } }, (async (url, init) => {
      expect(url).toBe("https://vm.example/v1/native-auth/renew");
      seen.push(init!);
      return Response.json({ turnId: "maintenance-1", status: "queued" }, { status: 202 });
    }) as typeof fetch);
    expect(await c.renewAuth()).toEqual({ turnId: "maintenance-1", status: "queued" });
    expect(seen[0]).toEqual({ method: "POST", redirect: "error", headers: { authorization: "Bearer endpoint-only", accept: "application/json" } });
  });

  it.each([400, 401, 403, 409, 503])("preserves renewal HTTP %i rejection", async (status) => {
    const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: {} }, (async () => new Response("renewal refused", { status })) as typeof fetch);
    await expect(c.renewAuth()).rejects.toMatchObject({ status, path: "/v1/native-auth/renew" });
  });

  it("sends endpoint headers and streams events", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url.endsWith("/events")) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"type":"text","te'));
            c.enqueue(new TextEncoder().encode('xt":"hi"}\n\nevent: end\ndata: {"turnId":"t1","status":"failed"}\n\n'));
            c.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      if (url.endsWith("/prompt")) return Response.json({ turnId: "t1", status: "queued" });
      if (url.endsWith("/turns")) return Response.json({ turns: [{ id: "t1" }] });
      return new Response("nope", { status: 503 });
    }) as unknown as typeof fetch;

    const c = httpRuntimeClient({ baseUrl: "https://vm.example/", headers: { "x-proxy-token": "fake" } }, fakeFetch);
    expect(await c.prompt({ prompt: "hi" })).toEqual({ turnId: "t1", status: "queued" });
    expect(seen[0]!.url).toBe("https://vm.example/v1/prompt");
    expect((seen[0]!.init.headers as Record<string, string>)["x-proxy-token"]).toBe("fake");
    expect(seen[0]!.init.body).toBe('{"prompt":"hi"}');
    expect(await c.turns()).toEqual([{ id: "t1" }]);
    expect(await collect(c.events("t1"))).toEqual([
      { kind: "open" },
      { kind: "event", event: { type: "text", text: "hi" } },
      { kind: "end", end: { turnId: "t1", status: "failed" } },
    ]);
    expect(seen.at(-1)!.url).toBe("https://vm.example/v1/turns/t1/events");
    await expect(c.status()).rejects.toBeInstanceOf(RuntimeHttpError);
  });

  describe("an abort ends the stream even when fetch has lost the signal (live check 6b)", () => {
    // Node's fetch can drop the caller's signal once GC takes its internal Request; these fetches ignore it outright.
    const quietBody = (cancelled: { at?: unknown }) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode(": open\n\n"));
        },
        cancel(reason) {
          cancelled.at = reason ?? "cancelled";
        },
      });

    for (const route of ["events", "stream"] as const) {
      it(`${route}: a pending body read rejects with the abort and the body is cancelled`, async () => {
        const cancelled: { at?: unknown } = {};
        const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: {} }, (async () => new Response(quietBody(cancelled))) as typeof fetch);
        const ac = new AbortController();
        const items: unknown[] = [];
        const read = (async () => {
          for await (const x of route === "events" ? c.events("t1", { signal: ac.signal }) : c.stream({ signal: ac.signal })) items.push(x);
        })();
        await new Promise((r) => setTimeout(r, 20));
        expect(items).toEqual([{ kind: "open" }, { kind: "keepalive" }]);
        ac.abort(new Error("deadline"));
        await expect(read).rejects.toThrow("deadline");
        expect(cancelled.at).toBeDefined();
      });

      it(`${route}: a request still waiting for its response rejects with the abort`, async () => {
        const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: {} }, (() => new Promise<Response>(() => undefined)) as typeof fetch);
        const ac = new AbortController();
        const it = (route === "events" ? c.events("t1", { signal: ac.signal }) : c.stream({ signal: ac.signal }))[Symbol.asyncIterator]();
        const first = it.next();
        ac.abort(new Error("deadline"));
        await expect(first).rejects.toThrow("deadline");
      });
    }

    it("a consumer that stops early cancels the body instead of leaving the connection open", async () => {
      const cancelled: { at?: unknown } = {};
      const c = httpRuntimeClient({ baseUrl: "https://vm.example", headers: {} }, (async () => new Response(quietBody(cancelled))) as typeof fetch);
      for await (const x of c.events("t1")) if (x.kind === "keepalive") break;
      expect(cancelled.at).toBeDefined();
    });
  });
});
