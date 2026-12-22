import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * GitHub credentials for `pylot devbox init`:
 *
 *   --github        registers a GitHub App with the manifest flow
 *                   (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest)
 *   --github-token  takes a fine-grained personal access token from stdin or a file
 *
 * Neither prints a credential. Storing them is init's job (Secrets Manager).
 */

export const PROJECT_URL = "https://github.com/fellowship-dev/pylot-devboxes-public";
export const GITHUB_WEB = "https://github.com";
export const GITHUB_API = "https://api.github.com";
export const TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";
/** GitHub rejects App names longer than this. */
export const APP_NAME_MAX = 34;
export const MANIFEST_TIMEOUT_MS = 10 * 60 * 1000;
const USER_AGENT = "pylot-devboxes-cli";

/** Seams for the GitHub side of init. Injectable for tests. */
export interface GithubEnv {
  /** For api.github.com (the manifest conversion and token verification). */
  fetch: typeof fetch;
  /** Opens a URL in the user's browser; false when it could not. */
  openBrowser(url: string): Promise<boolean>;
  /** Random hex string of `bytes` bytes (state and app name suffix). */
  random(bytes: number): string;
  /** How long to wait for GitHub to redirect back. */
  timeoutMs: number;
  /** Reads the token from stdin (no echo on a TTY). */
  readStdin(): Promise<string>;
  readFile(path: string): string;
  webBase: string;
  apiBase: string;
}

export function nodeGithubEnv(): GithubEnv {
  return {
    fetch: (...a) => fetch(...a),
    openBrowser,
    random: (n) => randomBytes(n).toString("hex"),
    timeoutMs: MANIFEST_TIMEOUT_MS,
    readStdin,
    readFile: (p) => readFileSync(p, "utf8"),
    webBase: GITHUB_WEB,
    apiBase: GITHUB_API,
  };
}

// ---- GitHub App (manifest flow) -----------------------------------------

export interface AppManifest {
  name: string;
  url: string;
  description: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  public: boolean;
  default_permissions: Record<string, "read" | "write">;
  default_events: string[];
}

/** `pylot-devboxes[-<ns>]-<suffix>`, at most 34 characters (App names are global on GitHub). */
export function defaultAppName(namespace: string, suffix: string): string {
  const base = namespace === "pylot-devboxes" || namespace.startsWith("pylot-devboxes-") ? namespace : `pylot-devboxes-${namespace}`;
  return `${base.slice(0, APP_NAME_MAX - suffix.length - 1).replace(/-+$/, "")}-${suffix}`;
}

export function appManifest(name: string, redirectUrl: string): AppManifest {
  return {
    name,
    url: PROJECT_URL,
    description: "Mints short-lived, repo-scoped tokens for pylot devboxes (no webhooks).",
    // The docs mark hook_attributes.url as required; the hook stays inactive.
    hook_attributes: { url: PROJECT_URL, active: false },
    redirect_url: redirectUrl,
    public: false,
    default_permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    default_events: [],
  };
}

export interface CreatedApp {
  id: number;
  slug: string;
  name: string;
  htmlUrl: string;
  owner?: string;
  /** The App's private key. Never print it. */
  pem: string;
}

export type GithubResult<T> = { ok: true; value: T } | { ok: false; message: string };

export interface ManifestOptions {
  namespace: string;
  org?: string;
  appName?: string;
  /** Progress lines (URLs and instructions, never credentials). */
  log(s: string): void;
}

/**
 * Runs the manifest flow end to end: a one-shot server on 127.0.0.1 serves a
 * page that POSTs the manifest to GitHub, waits for `/callback?code&state`,
 * then exchanges the code (valid for one hour, no auth) for the App's id and key.
 */
export async function createAppFromManifest(opts: ManifestOptions, env: GithubEnv): Promise<GithubResult<CreatedApp>> {
  const state = env.random(16);
  const name = opts.appName ?? defaultAppName(opts.namespace, env.random(2));
  const target = opts.org ? `${env.webBase}/organizations/${encodeURIComponent(opts.org)}/settings/apps/new` : `${env.webBase}/settings/apps/new`;

  let settle!: (r: GithubResult<string>) => void;
  const codeP = new Promise<GithubResult<string>>((resolve) => (settle = resolve));
  let manifestJson = "";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
      res.end(body);
    };
    if (req.method === "GET" && url.pathname === "/") {
      // State goes on the form action: GitHub echoes it back on the redirect.
      send(200, startPage(`${target}?state=${encodeURIComponent(state)}`, manifestJson, name));
      return;
    }
    if (req.method === "GET" && url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      if (url.searchParams.get("state") !== state || !code) {
        send(400, page("pylot devbox init", "<p>This callback does not match the running <code>pylot devbox init</code>. Ignored.</p>"));
        return;
      }
      send(200, page("GitHub App created", "<p>GitHub App created. Return to your terminal.</p>"));
      settle({ ok: true, value: code });
      return;
    }
    send(404, page("not found", "<p>not found</p>"));
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
  manifestJson = JSON.stringify(appManifest(name, `http://127.0.0.1:${port}/callback`));
  const timer = setTimeout(() => settle({ ok: false, message: `no response from GitHub within ${Math.round(env.timeoutMs / 1000)}s` }), env.timeoutMs);

  try {
    const local = `http://127.0.0.1:${port}/`;
    opts.log(`Registering GitHub App "${name}"${opts.org ? ` under ${opts.org}` : " on your account"}. In the browser, check the name and click "Create GitHub App".\n`);
    opts.log(`  (you may rename it there; App names are global on GitHub)\n`);
    const opened = await env.openBrowser(local);
    opts.log(`  ${opened ? "opened" : "open this URL in a browser on this machine"}: ${local}\n`);
    const got = await codeP;
    if (!got.ok) return got;
    return await convertManifest(got.value, env);
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** POST /app-manifests/{code}/conversions (no authentication; 201 on success). */
export async function convertManifest(code: string, env: GithubEnv): Promise<GithubResult<CreatedApp>> {
  let res: Response;
  try {
    res = await env.fetch(`${env.apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": USER_AGENT },
    });
  } catch (err) {
    return { ok: false, message: `GitHub unreachable: ${(err as Error).message}` };
  }
  const text = await res.text();
  if (res.status !== 201 && res.status !== 200) return { ok: false, message: `manifest conversion failed: HTTP ${res.status} ${githubMessage(text)}` };
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, message: "manifest conversion returned non-JSON" };
  }
  const id = j.id;
  const pem = j.pem;
  const slug = j.slug;
  if (typeof id !== "number" || typeof pem !== "string" || !pem || typeof slug !== "string") return { ok: false, message: "manifest conversion response lacks id, slug or pem" };
  const owner = (j.owner as { login?: unknown } | undefined)?.login;
  return {
    ok: true,
    value: { id, slug, pem, name: typeof j.name === "string" ? j.name : slug, htmlUrl: typeof j.html_url === "string" ? j.html_url : `${env.webBase}/apps/${slug}`, ...(typeof owner === "string" ? { owner } : {}) },
  };
}

export function installUrl(slug: string, env: Pick<GithubEnv, "webBase">): string {
  return `${env.webBase}/apps/${encodeURIComponent(slug)}/installations/new`;
}

function startPage(action: string, manifest: string, name: string): string {
  return page(
    "Create the pylot devboxes GitHub App",
    `<p>Sending you to GitHub to create <b>${esc(name)}</b> (Contents and Pull requests read/write, Metadata read, no webhook)…</p>
<form id="f" action="${esc(action)}" method="post">
<input type="hidden" name="manifest" value="${esc(manifest)}">
<button type="submit">Continue to GitHub</button>
</form>
<script>document.getElementById("f").submit()</script>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---- personal access token ----------------------------------------------

export type TokenCheck = { ok: true; classic: boolean } | { ok: false; message: string };

/** Fine-grained tokens start with github_pat_; classic ones (ghp_) work but are not repo-scoped. */
export function checkTokenFormat(token: string): TokenCheck {
  if (/^github_pat_[A-Za-z0-9_]{20,}$/.test(token)) return { ok: true, classic: false };
  if (/^ghp_[A-Za-z0-9]{20,}$/.test(token)) return { ok: true, classic: true };
  if (!token) return { ok: false, message: "empty token" };
  return { ok: false, message: "not a GitHub personal access token (expected github_pat_… or ghp_…)" };
}

/** owner/repo list from --github-repos. */
export function parseRepos(list: string): GithubResult<string[]> {
  const repos = list
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const bad = repos.filter((r) => !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r));
  if (!repos.length) return { ok: false, message: "--github-repos is empty" };
  if (bad.length) return { ok: false, message: `--github-repos: not owner/repo: ${bad.join(", ")}` };
  return { ok: true, value: [...new Set(repos)] };
}

/** GET /user with the token: who it belongs to and, for fine-grained tokens, when it expires. */
export async function verifyToken(token: string, env: GithubEnv): Promise<GithubResult<{ login: string; expires?: string }>> {
  let res: Response;
  try {
    res = await env.fetch(`${env.apiBase}/user`, {
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
    });
  } catch (err) {
    return { ok: false, message: `GitHub unreachable: ${(err as Error).message}` };
  }
  const text = await res.text();
  if (res.status !== 200) return { ok: false, message: `GitHub rejected the token: HTTP ${res.status} ${githubMessage(text)}` };
  let login = "?";
  try {
    login = String((JSON.parse(text) as { login?: unknown }).login ?? "?");
  } catch {
    // keep "?"
  }
  const expires = res.headers.get("github-authentication-token-expiration") ?? undefined;
  return { ok: true, value: { login, ...(expires ? { expires } : {}) } };
}

function githubMessage(text: string): string {
  try {
    return String((JSON.parse(text) as { message?: unknown }).message ?? "").slice(0, 200);
  } catch {
    return text.replace(/\s+/g, " ").slice(0, 200);
  }
}

// ---- node implementations -----------------------------------------------

async function openBrowser(url: string): Promise<boolean> {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (!cmd) return false;
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, [url], { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}

/** Piped stdin is read whole; on a TTY it prompts on stderr and reads one line without echo. */
async function readStdin(): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  process.stderr.write("GitHub token (input hidden): ");
  return new Promise((resolve, reject) => {
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = (s: string) => {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003" || ch === "\u0004") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
    };
    stdin.on("data", onData);
  });
}
