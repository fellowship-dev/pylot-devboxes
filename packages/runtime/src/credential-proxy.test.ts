import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitCredentialResponse, PullRequestRequest } from "@pylot-devboxes/core";
import { BrokerError } from "./broker-client.js";
import { CredentialProxy, forwardHeaders, type ProxiedSecret, type ProxyBroker } from "./credential-proxy.js";

const T0 = Date.parse("2026-10-11T12:00:00Z");
const GH_TOKEN = "ghs_fake_installation_token_0123456789";
const SECRETS: Record<string, ProxiedSecret> = {
  STRIPE_KEY: { host: "api.stripe.com", header: "authorization", scheme: "Bearer", value: "sk_fake_stripe_value" },
  ANTHROPIC_KEY: { host: "api.anthropic.com", header: "x-api-key", scheme: "", value: "sk-ant-fake-value" },
};

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  bytes: number;
  sha: string;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A local stand-in for github.com and the secret hosts. `onRequest` may answer itself. */
async function upstreamServer(onRequest?: (seen: Seen, res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage) => boolean | void) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, bytes: 0, sha: "" };
    if (onRequest?.(s, res, req)) {
      seen.push(s);
      return;
    }
    const hash = createHash("sha256");
    req.on("data", (c: Buffer) => {
      s.bytes += c.length;
      hash.update(c);
    });
    req.on("end", () => {
      s.sha = hash.digest("hex");
      seen.push(s);
      const body = JSON.stringify({ ok: true, bytes: s.bytes, sha: s.sha });
      res.writeHead(200, { "content-type": "application/json", "x-upstream": "1", connection: "keep-alive" });
      res.end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

function fakeBroker(over: Partial<ProxyBroker> = {}) {
  let n = 0;
  const broker = {
    gitCredential: vi.fn(async ({ repo }: { repo: string }): Promise<GitCredentialResponse> => ({
      username: "x-access-token",
      token: `${GH_TOKEN}-${++n}`,
      expiresAt: new Date(T0 + 3_600_000).toISOString(),
      repos: repo.toLowerCase().startsWith("acme/") ? ["acme/web", "acme/api"] : [repo],
    })),
    createPullRequest: vi.fn(async (_req: PullRequestRequest) => ({ number: 7, url: "https://github.com/acme/web/pull/7" })),
    ...over,
  };
  return broker;
}

async function setup(opts: { github?: "proxy" | "helper"; broker?: ReturnType<typeof fakeBroker>; now?: () => number; onRequest?: Parameters<typeof upstreamServer>[0] } = {}) {
  const up = await upstreamServer(opts.onRequest);
  const broker = opts.broker ?? fakeBroker();
  const lines: string[] = [];
  const log = (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ msg, ...fields }));
  const proxy = new CredentialProxy({
    broker,
    repos: ["acme/web", "acme/api", "beta/lib"],
    github: opts.github ?? "proxy",
    upstream: () => up.origin,
    now: opts.now ?? (() => T0),
    logger: { info: log, error: log },
  });
  const url = await proxy.start({ secrets: SECRETS });
  closers.push(() => proxy.close());
  return { proxy, url, up, broker, lines };
}

const basic = (token: string) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;

describe("credential proxy: listener", () => {
  it("binds 127.0.0.1 on a random port and is idempotent", async () => {
    const { proxy, url } = await setup();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await proxy.start({ secrets: {} })).toBe(url);
  });

  it("refuses absolute-form requests, CONNECT and foreign Host headers", async () => {
    const { url, up } = await setup();
    const port = Number(new URL(url).port);
    const raw = (text: string) =>
      new Promise<string>((resolve) => {
        const sock = connect(port, "127.0.0.1", () => sock.write(text));
        let out = "";
        sock.on("data", (d) => (out += d.toString()));
        sock.on("end", () => resolve(out));
        sock.on("close", () => resolve(out));
      });
    expect(await raw(`GET http://evil.example/github.com/acme/web/info/refs?service=git-upload-pack HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nconnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw(`CONNECT evil.example:443 HTTP/1.1\r\nhost: evil.example:443\r\n\r\n`)).toMatch(/^HTTP\/1\.1 405/);
    expect(await raw(`GET //evil.example/x HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nconnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400/);
    expect(await raw(`GET /s/STRIPE_KEY/v1/charges HTTP/1.1\r\nhost: evil.example\r\nconnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/);
    expect(up.seen).toHaveLength(0);
  });
});

describe("credential proxy: git smart HTTP", () => {
  it("forwards info/refs to github.com with Basic x-access-token auth, dropping the client's auth", async () => {
    const { url, up, broker } = await setup();
    const res = await fetch(`${url}/github.com/acme/web.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: "Basic ZXZpbDpldmls", "x-api-key": "client-key", "git-protocol": "version=2", cookie: "c=1" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-upstream")).toBe("1");
    const [s] = up.seen;
    expect(s!.url).toBe("/acme/web.git/info/refs?service=git-upload-pack");
    expect(s!.headers.authorization).toBe(basic(`${GH_TOKEN}-1`));
    expect(s!.headers["x-api-key"]).toBeUndefined();
    expect(s!.headers.cookie).toBeUndefined();
    expect(s!.headers["git-protocol"]).toBe("version=2");
    expect(s!.headers.host).toBe(new URL(up.origin).host);
    expect(broker.gitCredential).toHaveBeenCalledWith({ repo: "acme/web" });
  });

  it("caches one token per owner until 5 minutes before expiry; a 401 drops it", async () => {
    let now = T0;
    let status = 200;
    const { url, broker } = await setup({
      now: () => now,
      onRequest: (_s, res) => {
        res.writeHead(status).end();
        return true;
      },
    });
    const get = (repo: string) => fetch(`${url}/github.com/${repo}/info/refs?service=git-upload-pack`);
    await get("acme/web");
    await get("ACME/api");
    expect(broker.gitCredential).toHaveBeenCalledTimes(1);
    await get("beta/lib");
    expect(broker.gitCredential).toHaveBeenCalledTimes(2);
    status = 401;
    await get("acme/web"); // cached token rejected upstream: dropped
    expect(broker.gitCredential).toHaveBeenCalledTimes(2);
    status = 200;
    await get("acme/web");
    expect(broker.gitCredential).toHaveBeenCalledTimes(3);
    now = T0 + 54 * 60_000;
    await get("acme/api");
    expect(broker.gitCredential).toHaveBeenCalledTimes(3);
    now = T0 + 55 * 60_000 + 1; // inside the 5-minute margin
    await get("acme/web");
    expect(broker.gitCredential).toHaveBeenCalledTimes(4);
  });

  it("allows only claimed repos and the three smart-HTTP endpoints", async () => {
    const { url, up, broker } = await setup();
    const cases: [string, string, number][] = [
      ["GET", "/github.com/other/repo/info/refs?service=git-upload-pack", 403],
      ["GET", "/github.com/acme/secret.git/info/refs?service=git-receive-pack", 403],
      ["GET", "/github.com/acme/web/objects/info/packs", 404],
      ["GET", "/github.com/acme/web/info/refs?service=evil", 400],
      ["GET", "/github.com/acme/web/info/refs", 400],
      ["POST", "/github.com/acme/web/info/refs?service=git-upload-pack", 405],
      ["GET", "/github.com/acme/web/git-upload-pack", 405],
      ["POST", "/github.com/acme/web/git-upload-pack?x=1", 400],
      ["GET", "/github.com/acme/%2e%2e/info/refs?service=git-upload-pack", 404],
      ["GET", "/github.com/../acme/web/info/refs?service=git-upload-pack", 404],
      ["GET", "/github.com/acme/web/../../x/info/refs?service=git-upload-pack", 404],
      ["GET", "/api.github.com/repos/acme/web", 404],
      ["GET", "/broker/v1/credentials/git", 404],
      ["POST", "/git-credential", 404],
    ];
    for (const [method, path, status] of cases) {
      const res = await fetch(`${url}${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
      expect(res.status, `${method} ${path}`).toBe(status);
    }
    expect(up.seen).toHaveLength(0);
    expect(broker.gitCredential).not.toHaveBeenCalled();
  });

  it("streams a large push both ways without buffering it", async () => {
    // The upstream answers as soon as it has seen the first chunk; a buffering proxy would deadlock here.
    let firstChunk!: () => void;
    const gotFirst = new Promise<void>((r) => (firstChunk = r));
    const SIZE = 24 * 1024 * 1024;
    const { url, up } = await setup({
      onRequest: (s, res, req) => {
        const hash = createHash("sha256");
        req.on("data", (c: Buffer) => {
          if (s.bytes === 0) firstChunk();
          s.bytes += c.length;
          hash.update(c);
        });
        req.on("end", () => {
          s.sha = hash.digest("hex");
          // A large response, also streamed.
          res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
          const chunk = Buffer.alloc(1024 * 1024, 7);
          for (let i = 0; i < 16; i++) res.write(chunk);
          res.end();
        });
        return true;
      },
    });
    const part = Buffer.alloc(1024 * 1024, 1);
    const expected = createHash("sha256");
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (sent === part.length) await gotFirst; // hold the rest until upstream has the start
        if (sent >= SIZE) return ctrl.close();
        expected.update(part);
        sent += part.length;
        ctrl.enqueue(part);
      },
    });
    const res = await fetch(`${url}/github.com/acme/web.git/git-receive-pack`, {
      method: "POST",
      headers: { "content-type": "application/x-git-receive-pack-request" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(16 * 1024 * 1024);
    expect(up.seen[0]).toMatchObject({ method: "POST", url: "/acme/web.git/git-receive-pack", bytes: SIZE, sha: expected.digest("hex") });
    expect(up.seen[0]!.headers.authorization).toBe(basic(`${GH_TOKEN}-1`));
  }, 30_000);

  it("maps broker refusals and unreachable upstreams to JSON errors without token values", async () => {
    const refusing = fakeBroker({ gitCredential: vi.fn(async () => Promise.reject(new BrokerError("/v1/credentials/git", 409, { code: "github_app_not_installed", message: "the GitHub App is not installed" }))) });
    const { url } = await setup({ broker: refusing });
    const res = await fetch(`${url}/github.com/acme/web/info/refs?service=git-upload-pack`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: "github_app_not_installed", message: "the GitHub App is not installed" } });

    const dead = new CredentialProxy({ broker: fakeBroker(), repos: ["acme/web"], github: "proxy", upstream: () => "http://127.0.0.1:1" });
    const deadUrl = await dead.start({ secrets: {} });
    closers.push(() => dead.close());
    const r2 = await fetch(`${deadUrl}/github.com/acme/web/info/refs?service=git-upload-pack`);
    expect(r2.status).toBe(502);
    expect(await r2.text()).not.toContain(GH_TOKEN);
  });
});

describe("credential proxy: Git LFS", () => {
  const LFS = "application/vnd.git-lfs+json";
  const OID = "7514545dc673641f0f6935ee2fe030bce829034cbb5d859668f6f04e7a2e4168";
  /** What github.com answers to a batch: transfer hrefs on other hosts, each with its own short-lived header. */
  const batchAnswer = {
    transfer: "basic",
    objects: [
      {
        oid: OID,
        size: 5,
        actions: {
          upload: { href: `https://github-cloud.s3.amazonaws.com/alambic/media/1/${OID}?X-Amz-Signature=abc`, header: { Authorization: "AWS4-HMAC-SHA256 Credential=fake" }, expires_in: 900 },
          verify: { href: `https://lfs.github.com/acme/web/objects/${OID}/verify`, header: { Authorization: "RemoteAuth fake-remote-auth" } },
        },
      },
    ],
  };

  async function lfsSetup() {
    const hosts: string[] = [];
    const up = await upstreamServer((s, res, req) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": LFS });
        res.end(JSON.stringify(s.url.endsWith("/locks/verify") ? { ours: [], theirs: [] } : batchAnswer));
      });
      return true;
    });
    const broker = fakeBroker();
    const proxy = new CredentialProxy({
      broker,
      repos: ["acme/web", "beta/lib"],
      github: "proxy",
      upstream: (h) => (hosts.push(h), up.origin),
      now: () => T0,
    });
    const url = await proxy.start({ secrets: {} });
    closers.push(() => proxy.close());
    return { url, up, broker, hosts };
  }

  it("forwards objects/batch and locks/verify to github.com with the installation token, for claimed repos", async () => {
    const { url, up, broker, hosts } = await lfsSetup();
    const batch = await fetch(`${url}/github.com/acme/web.git/info/lfs/objects/batch`, {
      method: "POST",
      headers: { accept: LFS, "content-type": `${LFS}; charset=utf-8`, authorization: "Basic ZXZpbDpldmls" },
      body: JSON.stringify({ operation: "upload", transfers: ["basic"], objects: [{ oid: OID, size: 5 }] }),
    });
    expect(batch.status).toBe(200);
    // The pre-signed hrefs and their headers reach git-lfs unchanged; git-lfs calls those hosts itself.
    const text = await batch.text();
    expect(JSON.parse(text)).toEqual(batchAnswer);
    expect(text).not.toContain(GH_TOKEN);
    const verify = await fetch(`${url}/github.com/acme/web/info/lfs/locks/verify`, { method: "POST", headers: { accept: LFS, "content-type": LFS }, body: JSON.stringify({ ref: { name: "refs/heads/main" } }) });
    expect(await verify.json()).toEqual({ ours: [], theirs: [] });
    expect(up.seen.map((s) => [s.method, s.url])).toEqual([
      ["POST", "/acme/web.git/info/lfs/objects/batch"],
      ["POST", "/acme/web/info/lfs/locks/verify"],
    ]);
    for (const s of up.seen) {
      expect(s.headers.authorization).toBe(basic(`${GH_TOKEN}-1`));
      expect(s.headers.accept).toBe(LFS);
    }
    expect(up.seen[0]!.headers["content-type"]).toBe(`${LFS}; charset=utf-8`);
    // Regression guard: the only upstream the proxy resolves is github.com (it never reads the body, so hrefs cannot redirect it).
    expect(new Set(hosts)).toEqual(new Set(["github.com"]));
    expect(broker.gitCredential).toHaveBeenCalledTimes(1);
  });

  it("refuses unclaimed repos, wrong methods, queries and every other LFS endpoint", async () => {
    const { url, up, broker } = await lfsSetup();
    const cases: [string, string, number][] = [
      ["POST", "/github.com/other/repo.git/info/lfs/objects/batch", 403],
      ["POST", "/github.com/acme/secret.git/info/lfs/locks/verify", 403],
      ["GET", "/github.com/acme/web.git/info/lfs/objects/batch", 405],
      ["PUT", "/github.com/acme/web.git/info/lfs/objects/batch", 405],
      ["GET", "/github.com/acme/web.git/info/lfs/locks/verify", 405],
      ["POST", "/github.com/acme/web.git/info/lfs/objects/batch?x=1", 400],
      ["POST", "/github.com/acme/web.git/info/lfs/locks/verify?cursor=a", 400],
      ["GET", "/github.com/acme/web.git/info/lfs/locks", 404],
      ["POST", "/github.com/acme/web.git/info/lfs/locks", 404],
      ["POST", "/github.com/acme/web.git/info/lfs/locks/1/unlock", 404],
      ["GET", `/github.com/acme/web.git/info/lfs/objects/${OID}`, 404],
      ["POST", "/github.com/acme/web.git/info/lfs/objects", 404],
      ["POST", "/github.com/acme/web.git/info/lfs/objects/batch/", 404],
      ["POST", "/github.com/acme/web.git/info/lfs", 404],
      ["POST", "/lfs.github.com/acme/web/objects/batch", 404],
    ];
    for (const [method, path, status] of cases) {
      const res = await fetch(`${url}${path}`, { method, ...(method === "POST" || method === "PUT" ? { body: "{}" } : {}) });
      expect(res.status, `${method} ${path}`).toBe(status);
    }
    expect(up.seen).toHaveLength(0);
    expect(broker.gitCredential).not.toHaveBeenCalled();
  });

  it("refuses path traversal and encoded or doubled separators sent verbatim (no client-side normalization)", async () => {
    const { url, up, broker } = await lfsSetup();
    const port = Number(new URL(url).port);
    const raw = (path: string) =>
      new Promise<string>((resolve) => {
        const sock = connect(port, "127.0.0.1", () => sock.write(`POST ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`));
        let out = "";
        sock.on("data", (d) => (out += d.toString()));
        sock.on("close", () => resolve(out));
      });
    const cases: [string, RegExp][] = [
      ["/github.com/acme/web.git/info/lfs/../../../other/repo.git/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com/other/repo/../../acme/web.git/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com/acme/web.git/info/lfs/objects/batch/../../locks/verify", /^HTTP\/1\.1 404/],
      ["/github.com/acme/../info/lfs/objects/batch", /^HTTP\/1\.1 400/],
      ["/github.com/acme/...git/info/lfs/objects/batch", /^HTTP\/1\.1 400/],
      ["/github.com/../web.git/info/lfs/objects/batch", /^HTTP\/1\.1 400/],
      ["/github.com/acme/%2e%2e/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com/acme/web.git%2F..%2F..%2Fother%2Frepo.git/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com/other%2Frepo/web.git/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com//acme/web.git/info/lfs/objects/batch", /^HTTP\/1\.1 404/],
      ["/github.com/acme/web.git//info/lfs/objects/batch", /^HTTP\/1\.1 404/],
    ];
    for (const [path, want] of cases) expect(await raw(path), path).toMatch(want);
    expect(up.seen).toHaveLength(0);
    expect(broker.gitCredential).not.toHaveBeenCalled();
  });

  it("drops a token github.com rejects on an LFS call", async () => {
    let status = 401;
    const { url, broker } = await setup({
      onRequest: (_s, res) => {
        res.writeHead(status).end();
        return true;
      },
    });
    const post = () => fetch(`${url}/github.com/acme/web.git/info/lfs/objects/batch`, { method: "POST", body: "{}" });
    expect((await post()).status).toBe(401);
    status = 200;
    expect((await post()).status).toBe(200);
    expect(broker.gitCredential).toHaveBeenCalledTimes(2);
  });
});

describe("credential proxy: secrets", () => {
  it("injects a bearer secret and passes method, path, query and body through", async () => {
    const { url, up } = await setup();
    const res = await fetch(`${url}/s/STRIPE_KEY/v1/charges?limit=3`, {
      method: "POST",
      headers: { authorization: "Bearer client-supplied", "x-api-key": "client-key", "content-type": "application/x-www-form-urlencoded" },
      body: "amount=100",
    });
    expect(await res.json()).toMatchObject({ ok: true, bytes: 10 });
    const [s] = up.seen;
    expect(s).toMatchObject({ method: "POST", url: "/v1/charges?limit=3" });
    expect(s!.headers.authorization).toBe("Bearer sk_fake_stripe_value");
    expect(s!.headers["x-api-key"]).toBeUndefined();
    expect(s!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
  });

  it("injects an x-api-key secret with no scheme and strips client auth", async () => {
    const { url, up } = await setup();
    await fetch(`${url}/s/ANTHROPIC_KEY/v1/messages`, { method: "DELETE", headers: { authorization: "Bearer x", "x-api-key": "client" } });
    const [s] = up.seen;
    expect(s).toMatchObject({ method: "DELETE", url: "/v1/messages" });
    expect(s!.headers["x-api-key"]).toBe("sk-ant-fake-value");
    expect(s!.headers.authorization).toBeUndefined();
  });

  it("404s unknown secrets; values never reach logs or error bodies", async () => {
    const { url, up, lines } = await setup();
    expect((await fetch(`${url}/s/OTHER/x`)).status).toBe(404);
    expect((await fetch(`${url}/s/stripe_key/x`)).status).toBe(404);
    await fetch(`${url}/s/STRIPE_KEY/`);
    await fetch(`${url}/github.com/acme/web/info/refs?service=git-upload-pack`);
    expect(up.seen.map((s) => s.url)).toEqual(["/", "/acme/web/info/refs?service=git-upload-pack"]);
    const all = lines.join("\n");
    for (const v of ["sk_fake_stripe_value", "sk-ant-fake-value", GH_TOKEN]) expect(all).not.toContain(v);
  });
});

describe("credential proxy: broker relay and helper mode", () => {
  it("relays devbox-pr's pull request to the broker (which holds the GitHub credential)", async () => {
    const { url, broker } = await setup();
    const body = { repo: "acme/web", head: "feat", title: "T" };
    const res = await fetch(`${url}/broker/v1/github/pulls`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ number: 7, url: "https://github.com/acme/web/pull/7" });
    expect(broker.createPullRequest).toHaveBeenCalledWith(body);
    expect((await fetch(`${url}/broker/v1/github/pulls`)).status).toBe(405);
  });

  it("passes the broker's error status and message through", async () => {
    const broker = fakeBroker({ createPullRequest: vi.fn(async () => Promise.reject(new BrokerError("/v1/github/pulls", 403, { code: "forbidden", message: "repository is not in this session's claims" }))) });
    const { url } = await setup({ broker });
    const res = await fetch(`${url}/broker/v1/github/pulls`, { method: "POST", body: JSON.stringify({ repo: "other/x", head: "h", title: "t" }) });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "forbidden", message: "repository is not in this session's claims" } });
  });

  it("serves /git-credential only in helper mode, for claimed repos", async () => {
    const { url } = await setup({ github: "helper" });
    const post = (repo: string) => fetch(`${url}/git-credential`, { method: "POST", body: JSON.stringify({ repo }) });
    const ok = await post("acme/web");
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ username: "x-access-token", token: `${GH_TOKEN}-1` });
    expect((await post("other/x")).status).toBe(403);
    expect((await post("nope")).status).toBe(400);
  });
});

describe("forwardHeaders", () => {
  it("drops hop-by-hop, client auth, proxy-* and Connection-listed headers", () => {
    expect(
      forwardHeaders(
        { host: "h", connection: "keep-alive, x-secret-hop", "x-secret-hop": "1", "proxy-authorization": "p", authorization: "a", "x-api-key": "k", te: "trailers", expect: "100-continue", accept: "*/*", "transfer-encoding": "chunked" },
        ["x-custom"],
      ),
    ).toEqual({ accept: "*/*" });
  });
});
