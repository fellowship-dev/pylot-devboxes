import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { DevboxEndpoint } from "@pylot-devboxes/core";

/**
 * `pylot devbox forward`: a local HTTP proxy on 127.0.0.1 that forwards every
 * request to a devbox endpoint, injecting the provider's auth headers. The
 * upstream sees its own Host (so framework host allowlists pass); Origin,
 * Referer and Location are translated between the two origins, and forwarded
 * headers say the request arrived over the endpoint's scheme, so an app behind
 * an HTTPS endpoint agrees with the translated Origin. Bodies stream
 * both ways (SSE included). WebSocket upgrades are piped after the same
 * header injection.
 */

export interface ForwardOptions {
  /** Fresh endpoint credentials for the forwarded port. Called again before they expire. */
  endpoint: () => Promise<DevboxEndpoint>;
  /** Local port; 0 picks a free one. */
  localPort: number;
  host?: string;
  now?: () => Date;
  /** Refresh this long before endpoint.expiresAt. Default 30s. */
  refreshMarginMs?: number;
  onError?: (message: string) => void;
}

export interface ForwardHandle {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "x-pylot-runtime-control",
]);

/** Client-sent forwarding metadata; forward replaces it with its own (forwardedHeaders). */
const FORWARDING = new Set(["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto", "x-forwarded-scheme", "x-forwarded-ssl", "x-real-ip"]);

const DEFAULT_PORTS: Record<string, string> = { "http:": "80", "https:": "443" };

/**
 * What the upstream app should believe about the request: it came in over the
 * endpoint's scheme, at the endpoint's host. Both header families, since Rack
 * prefers `Forwarded` and most other stacks read only `X-Forwarded-*`.
 */
export function forwardedHeaders(base: URL): Record<string, string> {
  const proto = base.protocol.replace(/:$/, "");
  const host = /^[\w.-]+$/.test(base.host) ? base.host : `"${base.host}"`;
  return {
    forwarded: `proto=${proto};host=${host}`,
    "x-forwarded-proto": proto,
    "x-forwarded-host": base.host,
    "x-forwarded-port": base.port || DEFAULT_PORTS[base.protocol] || "",
  };
}

/**
 * Maps a redirect to the endpoint host, over http or https, back to the local
 * origin. An app that does not trust forwarded headers builds http:// URLs for
 * itself, so both schemes count. Relative and foreign Locations are unchanged.
 */
export function localLocation(location: string, base: URL, localOrigin: string): string {
  let u: URL;
  try {
    u = new URL(location);
  } catch {
    return location;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return location;
  const basePort = base.port || DEFAULT_PORTS[base.protocol];
  if (u.hostname !== base.hostname || (u.port !== "" && u.port !== basePort)) return location;
  return localOrigin + u.pathname + u.search + u.hash;
}

/** Caches the endpoint and refreshes it before expiry; concurrent callers share one refresh. */
export function endpointCache(load: () => Promise<DevboxEndpoint>, now: () => Date = () => new Date(), marginMs = 30_000) {
  let current: DevboxEndpoint | undefined;
  let inflight: Promise<DevboxEndpoint> | undefined;
  const fresh = (e: DevboxEndpoint) => !e.expiresAt || new Date(e.expiresAt).getTime() - marginMs > now().getTime();
  /** refresh: mint new credentials even if the cached ones look fresh (e.g. after a 403). */
  return async (refresh = false): Promise<DevboxEndpoint> => {
    if (refresh && current && !inflight) current = undefined;
    if (current && fresh(current)) return current;
    inflight ??= load().then(
      (e) => {
        current = e;
        inflight = undefined;
        return e;
      },
      (err) => {
        inflight = undefined;
        throw err;
      },
    );
    return inflight;
  };
}

export async function startForward(opts: ForwardOptions): Promise<ForwardHandle> {
  const host = opts.host ?? "127.0.0.1";
  const getEndpoint = endpointCache(opts.endpoint, opts.now, opts.refreshMarginMs);
  const onError = opts.onError ?? (() => {});
  let localOrigin = "";
  const sockets = new Set<Socket | Duplex>();

  async function upstream(req: IncomingMessage) {
    const ep = await getEndpoint();
    const base = new URL(ep.baseUrl);
    const target = new URL(req.url ?? "/", base);
    // Keep any base path prefix the provider uses.
    if (base.pathname !== "/") target.pathname = base.pathname.replace(/\/+$/, "") + (req.url ?? "/").split("?")[0];
    const headers = outgoingHeaders(req.headers, base, localOrigin);
    for (const [k, v] of Object.entries(ep.headers)) if (k.toLowerCase() !== "x-pylot-runtime-control") headers[k.toLowerCase()] = v;
    headers.host = base.host;
    return { base, target, headers };
  }

  function send(target: URL, init: { method: string; headers: Record<string, string | string[]> }) {
    const fn = target.protocol === "https:" ? httpsRequest : httpRequest;
    return fn(target, { method: init.method, headers: init.headers });
  }

  const server = createServer(async (req, res) => {
    let up;
    try {
      up = await upstream(req);
    } catch (err) {
      onError(`endpoint: ${(err as Error).message}`);
      res.writeHead(502, { "content-type": "text/plain" }).end(`pylot forward: ${(err as Error).message}\n`);
      return;
    }
    const preq = send(up.target, { method: req.method ?? "GET", headers: up.headers });
    preq.on("response", (pres) => {
      res.writeHead(pres.statusCode ?? 502, pres.statusMessage, incomingHeaders(pres.headers, up.base, localOrigin));
      res.flushHeaders();
      pres.pipe(res);
      pres.on("error", () => res.destroy());
    });
    preq.on("error", (err) => {
      onError(`${req.method} ${req.url}: ${err.message}`);
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" }).end(`pylot forward: ${err.message}\n`);
      else res.destroy();
    });
    res.on("close", () => {
      if (!res.writableFinished) preq.destroy();
    });
    req.pipe(preq);
  });

  server.on("upgrade", async (req, socket, head) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let up;
    try {
      up = await upstream(req);
    } catch (err) {
      socket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n`);
      onError(`endpoint: ${(err as Error).message}`);
      return;
    }
    up.headers.connection = "Upgrade";
    up.headers.upgrade = String(req.headers.upgrade ?? "websocket");
    const preq = send(up.target, { method: req.method ?? "GET", headers: up.headers });
    preq.on("upgrade", (pres, psocket, phead) => {
      sockets.add(psocket);
      psocket.on("close", () => sockets.delete(psocket));
      const lines = [`HTTP/1.1 ${pres.statusCode ?? 101} ${pres.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < pres.rawHeaders.length; i += 2) lines.push(`${pres.rawHeaders[i]}: ${pres.rawHeaders[i + 1]}`);
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (phead.length) socket.write(phead);
      if (head.length) psocket.write(head);
      psocket.pipe(socket).pipe(psocket);
      psocket.on("error", () => socket.destroy());
      socket.on("error", () => psocket.destroy());
    });
    preq.on("response", (pres) => {
      // Upstream refused the upgrade: relay its plain response.
      socket.write(`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage ?? ""}\r\nconnection: close\r\n\r\n`);
      pres.pipe(socket);
    });
    preq.on("error", (err) => {
      onError(`upgrade ${req.url}: ${err.message}`);
      socket.destroy();
    });
    preq.end();
  });

  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.localPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  localOrigin = `http://${host}:${port}`;
  return {
    server,
    port,
    url: localOrigin,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function outgoingHeaders(h: IncomingHttpHeaders, base: URL, localOrigin: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k) || FORWARDING.has(k)) continue;
    out[k] = v;
  }
  Object.assign(out, forwardedHeaders(base));
  const upOrigin = base.origin;
  if (typeof out.origin === "string" && out.origin === localOrigin) out.origin = upOrigin;
  if (typeof out.referer === "string" && out.referer.startsWith(localOrigin)) out.referer = upOrigin + out.referer.slice(localOrigin.length);
  return out;
}

function incomingHeaders(h: IncomingHttpHeaders, base: URL, localOrigin: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k)) continue;
    out[k] = v;
  }
  if (typeof out.location === "string") out.location = localLocation(out.location, base, localOrigin);
  const cookies = out["set-cookie"];
  if (Array.isArray(cookies)) out["set-cookie"] = cookies.map((c) => c.replace(/;\s*domain=[^;]*/i, ""));
  return out;
}
