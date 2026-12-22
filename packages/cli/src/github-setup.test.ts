import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { appManifest, checkTokenFormat, convertManifest, createAppFromManifest, defaultAppName, parseRepos, verifyToken, type GithubEnv } from "./github-setup.js";

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nfake-key-do-not-print\n-----END RSA PRIVATE KEY-----\n";

/** A fake api.github.com: the manifest conversion and GET /user. */
async function fakeGithub(opts: { conversionStatus?: number; userStatus?: number } = {}) {
  const seen: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined> }> = [];
  const server: Server = createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    const m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(req.url ?? "");
    if (req.method === "POST" && m) {
      const status = opts.conversionStatus ?? 201;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        status === 201
          ? JSON.stringify({ id: 4242, slug: "pylot-devboxes-ab12", name: "pylot-devboxes-ab12", node_id: "x", html_url: "https://github.com/apps/pylot-devboxes-ab12", owner: { login: "acme" }, client_id: "c", client_secret: "s", webhook_secret: null, pem: PEM })
          : JSON.stringify({ message: "Not Found" }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/user") {
      const ok = (opts.userStatus ?? 200) === 200;
      res.writeHead(opts.userStatus ?? 200, { "content-type": "application/json", ...(ok ? { "github-authentication-token-expiration": "2026-11-11 00:00:00 UTC" } : {}) });
      res.end(ok ? JSON.stringify({ login: "octo" }) : JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/**
 * Plays the browser and github.com: loads the local start page, checks the
 * form and manifest, then follows GitHub's redirect to the callback.
 */
function fakeBrowser(over: { state?: (s: string) => string; code?: string; skip?: boolean } = {}) {
  const visits: string[] = [];
  const forms: Array<{ action: string; manifest: Record<string, unknown> }> = [];
  const callbacks: number[] = [];
  const open = async (url: string) => {
    visits.push(url);
    if (over.skip || !url.startsWith("http://127.0.0.1")) return true;
    const html = await (await fetch(url)).text();
    const action = /action="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, "&");
    const raw = /name="manifest" value="([^"]+)"/.exec(html)![1]!;
    const manifest = JSON.parse(raw.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")) as Record<string, unknown>;
    forms.push({ action, manifest });
    const state = new URL(action).searchParams.get("state")!;
    const redirect = new URL(String(manifest.redirect_url));
    // A stray request with the wrong state is ignored, then the real redirect.
    callbacks.push((await fetch(`${redirect}?code=bad&state=wrong`)).status);
    redirect.searchParams.set("code", over.code ?? "temp-code-1");
    redirect.searchParams.set("state", over.state ? over.state(state) : state);
    callbacks.push((await fetch(redirect)).status);
    return true;
  };
  return { open, visits, forms, callbacks };
}

function githubEnv(base: string, browser: { open(u: string): Promise<boolean> }, over: Partial<GithubEnv> = {}): GithubEnv {
  let n = 0;
  return {
    fetch: (...a) => fetch(...a),
    openBrowser: (u) => browser.open(u),
    random: (bytes) => (n++ === 0 ? "5".repeat(bytes * 2) : "ab12".slice(0, bytes * 2)),
    timeoutMs: 5_000,
    readStdin: async () => "",
    readFile: () => "",
    webBase: "https://github.example",
    apiBase: base,
    ...over,
  };
}

describe("manifest", () => {
  it("names the App within GitHub's limit", () => {
    expect(defaultAppName("pylot-devboxes", "ab12")).toBe("pylot-devboxes-ab12");
    expect(defaultAppName("team", "ab12")).toBe("pylot-devboxes-team-ab12");
    const long = defaultAppName("a-very-long-namespace-name", "ab12");
    expect(long.length).toBeLessThanOrEqual(34);
    expect(long.endsWith("-ab12")).toBe(true);
  });

  it("asks for exactly contents, pull requests and metadata, no webhook", () => {
    const m = appManifest("x", "http://127.0.0.1:1/callback");
    expect(m).toMatchObject({
      public: false,
      default_events: [],
      hook_attributes: { active: false },
      default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
      redirect_url: "http://127.0.0.1:1/callback",
    });
  });
});

describe("createAppFromManifest", () => {
  let gh: Awaited<ReturnType<typeof fakeGithub>> | undefined;
  afterEach(async () => {
    await gh?.close();
    gh = undefined;
  });

  it("runs the flow: form POST to GitHub with state, callback, conversion", async () => {
    gh = await fakeGithub();
    const browser = fakeBrowser();
    const logs: string[] = [];
    const r = await createAppFromManifest({ namespace: "team", log: (s) => logs.push(s) }, githubEnv(gh.base, browser));
    expect(r).toEqual({ ok: true, value: { id: 4242, slug: "pylot-devboxes-ab12", name: "pylot-devboxes-ab12", htmlUrl: "https://github.com/apps/pylot-devboxes-ab12", owner: "acme", pem: PEM } });
    const form = browser.forms[0]!;
    expect(form.action).toBe(`https://github.example/settings/apps/new?state=${"5".repeat(32)}`);
    expect(form.manifest).toMatchObject({ name: "pylot-devboxes-team-ab12", public: false, default_events: [] });
    expect(String(form.manifest.redirect_url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(browser.callbacks).toEqual([400, 200]);
    expect(gh.seen).toEqual([expect.objectContaining({ method: "POST", url: "/app-manifests/temp-code-1/conversions" })]);
    expect(gh.seen[0]!.headers.authorization).toBeUndefined();
    expect(logs.join("")).not.toContain("fake-key");
  });

  it("uses the organization URL and a given name", async () => {
    gh = await fakeGithub();
    const browser = fakeBrowser();
    await createAppFromManifest({ namespace: "team", org: "acme", appName: "acme-devboxes", log: () => {} }, githubEnv(gh.base, browser));
    expect(browser.forms[0]!.action).toMatch(/^https:\/\/github\.example\/organizations\/acme\/settings\/apps\/new\?state=/);
    expect(browser.forms[0]!.manifest.name).toBe("acme-devboxes");
  });

  it("times out when GitHub never redirects back, and says where to go", async () => {
    gh = await fakeGithub();
    const browser = fakeBrowser({ skip: true });
    const logs: string[] = [];
    const r = await createAppFromManifest({ namespace: "team", log: (s) => logs.push(s) }, githubEnv(gh.base, browser, { timeoutMs: 50 }));
    expect(r).toEqual({ ok: false, message: "no response from GitHub within 0s" });
    expect(logs.join("")).toMatch(/opened: http:\/\/127\.0\.0\.1:\d+\//);
  });

  it("reports a failed conversion", async () => {
    gh = await fakeGithub({ conversionStatus: 404 });
    const r = await convertManifest("expired", githubEnv(gh.base, fakeBrowser()));
    expect(r).toEqual({ ok: false, message: "manifest conversion failed: HTTP 404 Not Found" });
  });
});

describe("tokens", () => {
  it("checks the format", () => {
    expect(checkTokenFormat(`github_pat_${"A".repeat(30)}`)).toEqual({ ok: true, classic: false });
    expect(checkTokenFormat(`ghp_${"a".repeat(36)}`)).toEqual({ ok: true, classic: true });
    expect(checkTokenFormat(`gho_${"a".repeat(36)}`).ok).toBe(false);
    expect(checkTokenFormat("").ok).toBe(false);
  });

  it("parses the repo allowlist", () => {
    expect(parseRepos("acme/web, acme/api,acme/web")).toEqual({ ok: true, value: ["acme/web", "acme/api"] });
    expect(parseRepos("acme")).toMatchObject({ ok: false });
  });

  it("verifies against GET /user with a bearer token", async () => {
    const gh = await fakeGithub();
    try {
      const env = githubEnv(gh.base, fakeBrowser());
      expect(await verifyToken("github_pat_x", env)).toEqual({ ok: true, value: { login: "octo", expires: "2026-11-11 00:00:00 UTC" } });
      expect(gh.seen[0]!.headers.authorization).toBe("Bearer github_pat_x");
    } finally {
      await gh.close();
    }
    const bad = await fakeGithub({ userStatus: 401 });
    try {
      expect(await verifyToken("github_pat_x", githubEnv(bad.base, fakeBrowser()))).toEqual({ ok: false, message: "GitHub rejected the token: HTTP 401 Bad credentials" });
    } finally {
      await bad.close();
    }
  });
});
