import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { DevboxEndpoint } from "@pylot-devboxes/core";
import { endpointCache, forwardedHeaders, localLocation, startForward, type ForwardHandle } from "./forward.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Fake devbox endpoint: records requests, has an echo route, an SSE route and a WebSocket-ish upgrade. */
async function upstream(): Promise<{ server: Server; origin: string; host: string; seen: Seen[]; release: () => void }> {
  const seen: Seen[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const sockets = new Set<Socket>();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/sse") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      await gate;
      res.end("data: two\n\n");
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `http://${req.headers.host}/next`, "set-cookie": [`s=1; Domain=${req.headers.host}; Path=/`] });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", "x-upstream": "yes" });
    res.end(`echo ${req.method} ${req.url} ${body}`);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: "" });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(`echo:${d}`));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanup.push(
    () =>
      new Promise((r) => {
        release();
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  );
  return { server, origin: `http://${host}`, host, seen, release };
}

async function forward(endpoint: () => Promise<DevboxEndpoint>, extra: { now?: () => Date } = {}): Promise<ForwardHandle> {
  const h = await startForward({ endpoint, localPort: 0, ...extra });
  cleanup.push(() => h.close());
  return h;
}

function get(url: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return fetch(url, { method, headers, redirect: "manual", ...(body ? { body } : {}) });
}

describe("forward proxy", () => {
  it.each([
    ["3000", "/v1/native-auth/renew"],
    ["8080", "/v1/native-auth/renew"],
    ["8080", "/v1/exec"],
  ])("never forwards a runtime control capability on port %s (%s)", async (port, path) => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: { "X-pylot-runtime-control": "private-control", "X-aws-proxy-port": port } }));
    await get(`${fwd.url}${path}`, { "x-pylot-runtime-control": "caller-supplied" }, "POST");
    expect(up.seen[0]!.headers).not.toHaveProperty("x-pylot-runtime-control");
    expect(up.seen[0]!.headers["x-aws-proxy-port"]).toBe(port);
  });

  it("injects provider headers, rewrites Host and Origin, and passes bodies", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: { "X-aws-proxy-auth": "tok-1", "X-aws-proxy-port": "3000" } }));
    const res = await get(`${fwd.url}/posts?x=1`, { origin: fwd.url, referer: `${fwd.url}/form`, "x-aws-proxy-auth": "spoofed" }, "POST", "a=b");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-upstream")).toBe("yes");
    expect(await res.text()).toBe("echo POST /posts?x=1 a=b");
    const s = up.seen[0]!;
    expect(s.headers.host).toBe(up.host);
    expect(s.headers["x-aws-proxy-auth"]).toBe("tok-1");
    expect(s.headers["x-aws-proxy-port"]).toBe("3000");
    expect(s.headers.origin).toBe(up.origin);
    expect(s.headers.referer).toBe(`${up.origin}/form`);
  });

  it("declares the endpoint scheme and host, replacing client forwarding headers", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    await get(`${fwd.url}/login`, {
      "x-forwarded-proto": "https",
      "x-forwarded-host": "evil.example",
      "x-forwarded-port": "8443",
      "x-forwarded-for": "10.0.0.1",
      "x-forwarded-ssl": "on",
      "x-forwarded-scheme": "http",
      "x-real-ip": "10.0.0.1",
      forwarded: "for=10.0.0.1;proto=https;host=evil.example",
    }, "POST", "a=b");
    const h = up.seen[0]!.headers;
    const port = up.host.split(":")[1];
    expect(h.forwarded).toBe(`proto=http;host="${up.host}"`);
    expect(h["x-forwarded-proto"]).toBe("http");
    expect(h["x-forwarded-host"]).toBe(up.host);
    expect(h["x-forwarded-port"]).toBe(port);
    for (const k of ["x-forwarded-for", "x-forwarded-scheme", "x-forwarded-ssl", "x-real-ip"]) expect(h).not.toHaveProperty(k);
  });

  it("sends the same forwarded headers on WebSocket upgrades", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    const sock = connect(fwd.port, "127.0.0.1");
    cleanup.push(async () => void sock.destroy());
    sock.write(`GET /cable HTTP/1.1\r\nHost: 127.0.0.1:${fwd.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Forwarded-Proto: https\r\n\r\n`);
    await new Promise<void>((resolve) => sock.on("data", (d) => String(d).startsWith("HTTP/1.1 101") && resolve()));
    const s = up.seen.find((x) => x.url === "/cable")!;
    expect(s.headers["x-forwarded-proto"]).toBe("http");
    expect(s.headers["x-forwarded-host"]).toBe(up.host);
  });

  it("passes a foreign Origin through unchanged", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    await get(`${fwd.url}/login`, { origin: "https://other.example", referer: "https://other.example/x" }, "POST", "a=b");
    expect(up.seen[0]!.headers.origin).toBe("https://other.example");
    expect(up.seen[0]!.headers.referer).toBe("https://other.example/x");
  });

  it("keeps cookie security attributes and drops only Domain", async () => {
    const up = await upstream();
    up.server.removeAllListeners("request");
    up.server.on("request", (_req, res) => {
      res.writeHead(200, { "set-cookie": ["__Host-s=1; Path=/; Secure; HttpOnly; SameSite=None", "t=2; Domain=example.com; Secure; SameSite=Lax"] });
      res.end();
    });
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    const res = await get(`${fwd.url}/`);
    expect(res.headers.getSetCookie()).toEqual(["__Host-s=1; Path=/; Secure; HttpOnly; SameSite=None", "t=2; Secure; SameSite=Lax"]);
  });

  it("translates Location and strips cookie Domain", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    const res = await get(`${fwd.url}/redirect`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${fwd.url}/next`);
    expect(res.headers.get("set-cookie")).toBe("s=1; Path=/");
  });

  it("refreshes the token before it expires", async () => {
    const up = await upstream();
    let now = new Date("2026-10-11T12:00:00Z").getTime();
    let n = 0;
    const fwd = await forward(
      async () => {
        n++;
        return { baseUrl: up.origin, headers: { "X-aws-proxy-auth": `tok-${n}` }, expiresAt: new Date(now + 10 * 60_000).toISOString() };
      },
      { now: () => new Date(now) },
    );
    await (await get(`${fwd.url}/a`)).text();
    await (await get(`${fwd.url}/b`)).text();
    now += 9 * 60_000 + 45_000; // inside the 30s refresh margin
    await (await get(`${fwd.url}/c`)).text();
    expect(up.seen.map((s) => s.headers["x-aws-proxy-auth"])).toEqual(["tok-1", "tok-1", "tok-2"]);
    expect(n).toBe(2);
  });

  it("streams responses as they arrive (SSE)", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    const res = await get(`${fwd.url}/sse`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe("data: one\n\n"); // arrived before the upstream finished
    up.release();
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += new TextDecoder().decode(r.value);
    expect(rest).toBe("data: two\n\n");
  });

  it("returns 502 when the endpoint cannot be obtained", async () => {
    const errors: string[] = [];
    const h = await startForward({ endpoint: async () => Promise.reject(new Error("devbox suspended")), localPort: 0, onError: (m) => errors.push(m) });
    cleanup.push(() => h.close());
    const res = await get(`${h.url}/`);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("devbox suspended");
    expect(errors[0]).toContain("devbox suspended");
  });

  it("pipes WebSocket upgrades with auth injected", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: { "X-aws-proxy-auth": "tok-ws", "X-pylot-runtime-control": "private-control" } }));
    const sock = connect(fwd.port, "127.0.0.1");
    cleanup.push(async () => void sock.destroy());
    sock.write(`GET /cable HTTP/1.1\r\nHost: 127.0.0.1:${fwd.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
    let buf = "";
    await new Promise<void>((resolve) => {
      sock.on("data", (d) => {
        buf += d;
        if (buf.includes("\r\n\r\n") && !buf.includes("echo:")) sock.write("ping");
        if (buf.includes("echo:ping")) resolve();
      });
    });
    expect(buf.startsWith("HTTP/1.1 101")).toBe(true);
    const s = up.seen.find((x) => x.url === "/cable")!;
    expect(s.headers["x-aws-proxy-auth"]).toBe("tok-ws");
    expect(s.headers).not.toHaveProperty("x-pylot-runtime-control");
    expect(s.headers.host).toBe(up.host);
  });

  it("keeps working for plain node:http clients (keep-alive)", async () => {
    const up = await upstream();
    const fwd = await forward(async () => ({ baseUrl: up.origin, headers: {} }));
    const body = await new Promise<string>((resolve, reject) => {
      request(`${fwd.url}/x`, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve(b));
      })
        .on("error", reject)
        .end();
    });
    expect(body).toBe("echo GET /x ");
  });
});

describe("forwardedHeaders", () => {
  it("derives scheme, host and port from the endpoint base URL", () => {
    expect(forwardedHeaders(new URL("https://abc.lambda-microvm.us-east-2.on.aws/"))).toEqual({
      forwarded: "proto=https;host=abc.lambda-microvm.us-east-2.on.aws",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "abc.lambda-microvm.us-east-2.on.aws",
      "x-forwarded-port": "443",
    });
    expect(forwardedHeaders(new URL("http://box.test:8080/p"))).toMatchObject({ forwarded: 'proto=http;host="box.test:8080"', "x-forwarded-port": "8080" });
  });
});

describe("localLocation", () => {
  const base = new URL("https://abc.lambda-microvm.us-east-2.on.aws");
  const local = "http://127.0.0.1:38917";
  it.each([
    ["https://abc.lambda-microvm.us-east-2.on.aws/after", `${local}/after`],
    ["http://abc.lambda-microvm.us-east-2.on.aws/after", `${local}/after`],
    ["https://abc.lambda-microvm.us-east-2.on.aws/after?x=1#y", `${local}/after?x=1#y`],
    ["http://abc.lambda-microvm.us-east-2.on.aws:443/a", `${local}/a`],
    ["https://abc.lambda-microvm.us-east-2.on.aws:8443/a", "https://abc.lambda-microvm.us-east-2.on.aws:8443/a"],
    ["https://other.example/", "https://other.example/"],
    ["/relative?q=1", "/relative?q=1"],
    ["mailto:x@abc.lambda-microvm.us-east-2.on.aws", "mailto:x@abc.lambda-microvm.us-east-2.on.aws"],
  ])("%s -> %s", (loc, want) => expect(localLocation(loc, base, local)).toBe(want));
});

describe("endpointCache", () => {
  it("shares one in-flight refresh between concurrent callers and retries after failure", async () => {
    let calls = 0;
    let fail = true;
    const get = endpointCache(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new Error("nope");
      return { baseUrl: "http://x", headers: {} };
    });
    await expect(Promise.all([get(), get()])).rejects.toThrow("nope");
    expect(calls).toBe(1);
    fail = false;
    await Promise.all([get(), get()]);
    expect(calls).toBe(2);
    await get();
    expect(calls).toBe(2); // no expiresAt: cached
  });
});
