import type { GitCredentialResponse } from "@pylot-devboxes/core";
import type { FetchLike } from "./broker-client.js";

/**
 * Legacy git credential helper, used only with the recipe's `github: helper`
 * (https://git-scm.com/docs/git-credential). The default `github: proxy`
 * needs no helper: git talks to the runtime's credential proxy, which adds
 * the token, so the agent never sees it.
 *
 * In helper mode git runs `git-credential-devbox get|store|erase` as the
 * agent user; the helper asks the runtime's credential proxy
 * (`POST <DEVBOX_PROXY_URL>/git-credential`) for the repo's token and prints
 * it, so in this mode the agent CAN read a GitHub token. The proxy caches
 * per owner and holds the session token; the helper holds nothing.
 */

export function parseCredentialInput(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of input.split("\n")) {
    if (!line) continue;
    const i = line.indexOf("=");
    if (i <= 0) continue;
    out[line.slice(0, i)] = line.slice(i + 1).replace(/\r$/, "");
  }
  return out;
}

/** git's `path` attribute ("owner/name.git") → "owner/name". */
export function repoFromPath(path: string | undefined): string | undefined {
  const m = /^\/?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(path ?? "");
  return m ? `${m[1]}/${m[2]}` : undefined;
}

export function formatCredentialOutput(cred: GitCredentialResponse): string {
  const expiry = Math.floor(new Date(cred.expiresAt).getTime() / 1000);
  const lines = [`username=${cred.username}`, `password=${cred.token}`];
  // Understood by git >= 2.41; older versions ignore unknown attributes.
  if (Number.isFinite(expiry)) lines.push(`password_expiry_utc=${expiry}`);
  return `${lines.join("\n")}\n`;
}

export interface HelperDeps {
  /** The runtime's credential proxy, e.g. http://127.0.0.1:41234 (the supervisor puts it in the helper command). */
  proxyUrl: string | undefined;
  fetch?: FetchLike;
  /** Hosts the helper answers for; anything else gets no output so git falls through. */
  hosts?: string[];
}

/**
 * Entry point logic: given argv operation and stdin, return what to print.
 * Returns "" for hosts we do not serve and for store/erase.
 */
export async function runCredentialHelper(operation: string | undefined, stdin: string, deps: HelperDeps): Promise<string> {
  const request = parseCredentialInput(stdin);
  const hosts = deps.hosts ?? ["github.com"];
  if (request.host && !hosts.includes(request.host)) return "";
  if (request.protocol && request.protocol !== "https") return "";
  if (operation !== "get") return ""; // store/erase: the proxy is the source of truth and re-asks the broker on expiry.
  const repo = repoFromPath(request.path);
  if (!repo) throw new Error("git sent no repository path; set credential.useHttpPath=true");
  if (!deps.proxyUrl) throw new Error("DEVBOX_PROXY_URL is not set; is this a devbox?");
  const fetchImpl = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const res = await fetchImpl(`${deps.proxyUrl.replace(/\/+$/, "")}/git-credential`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`credential proxy returned HTTP ${res.status} for ${repo}`);
  return formatCredentialOutput((await res.json()) as GitCredentialResponse);
}
