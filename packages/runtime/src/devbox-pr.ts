import type { PullRequestRequest } from "@pylot-devboxes/core";
import { BrokerClient, type FetchLike } from "./broker-client.js";
import { PROXY_BROKER_PREFIX } from "./credential-proxy.js";

/** Non-secret file (under the agent's HOME) holding the credential proxy URL, for shells without DEVBOX_PROXY_URL. */
export const PROXY_URL_FILE = ".config/devbox/proxy-url";

/**
 * `devbox-pr`: lets the agent open a pull request without holding a GitHub
 * token or the session token. It posts to the runtime's credential proxy
 * (DEVBOX_PROXY_URL), which forwards to the broker's pulls route with the
 * runtime's session token; the broker uses its GitHub credential and talks
 * to GitHub (ADR 0003).
 *
 *   devbox-pr create --repo owner/name --head branch --title "..." [--base b] [--body-file f|-] [--draft]
 */

export const PR_USAGE = `usage: devbox-pr create --repo owner/name --head <branch> --title "<title>" [--base <branch>] [--body-file <file>|-] [--body <text>] [--draft]

Opens a pull request through the devbox broker (no GitHub token needed) and prints its URL.
Push the branch first (git push -u origin <branch>). If an open PR for the branch exists, prints that one.
`;

export class PrUsageError extends Error {}

export interface PrArgs {
  repo: string;
  head: string;
  title: string;
  base?: string;
  body?: string;
  bodyFile?: string;
  draft: boolean;
}

const VALUE_FLAGS = new Set(["--repo", "--head", "--title", "--base", "--body", "--body-file"]);

export function parsePrArgs(argv: string[]): PrArgs | "help" {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") return "help";
  const [cmd, ...rest] = argv;
  if (cmd !== "create") throw new PrUsageError(`unknown command "${cmd}"`);
  const v: Record<string, string> = {};
  let draft = false;
  for (let i = 0; i < rest.length; i++) {
    let a = rest[i]!;
    if (a === "-h" || a === "--help") return "help";
    if (a === "--draft") {
      draft = true;
      continue;
    }
    let value: string | undefined;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      value = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    if (!VALUE_FLAGS.has(a)) throw new PrUsageError(`unknown option "${a}"`);
    if (value === undefined) {
      value = rest[++i];
      if (value === undefined) throw new PrUsageError(`${a} needs a value`);
    }
    v[a.slice(2)] = value;
  }
  for (const req of ["repo", "head", "title"]) if (!v[req]) throw new PrUsageError(`--${req} is required`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v.repo!)) throw new PrUsageError("--repo must be owner/name");
  if (v.body !== undefined && v["body-file"] !== undefined) throw new PrUsageError("use --body or --body-file, not both");
  return {
    repo: v.repo!,
    head: v.head!.replace(/^refs\/heads\//, ""),
    title: v.title!,
    ...(v.base ? { base: v.base.replace(/^refs\/heads\//, "") } : {}),
    ...(v.body !== undefined ? { body: v.body } : {}),
    ...(v["body-file"] !== undefined ? { bodyFile: v["body-file"] } : {}),
    draft,
  };
}

export interface PrCliDeps {
  /** DEVBOX_PROXY_URL; when unset, read from `<home>/${PROXY_URL_FILE}`. */
  proxyUrl?: string;
  home?: string;
  readFile?: (path: string) => Promise<string>;
  fetch?: FetchLike;
  /** Reads a --body-file path (or stdin for "-"). */
  readBody: (file: string) => Promise<string>;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
}

/** Returns the exit code. */
export async function runPrCli(argv: string[], deps: PrCliDeps): Promise<number> {
  let args: PrArgs | "help";
  try {
    args = parsePrArgs(argv);
  } catch (err) {
    if (!(err instanceof PrUsageError)) throw err;
    deps.stderr(`devbox-pr: ${err.message}\n${PR_USAGE}`);
    return 2;
  }
  if (args === "help") {
    deps.stdout(PR_USAGE);
    return 0;
  }
  const body = args.bodyFile !== undefined ? await deps.readBody(args.bodyFile) : args.body;
  let proxyUrl = deps.proxyUrl;
  if (!proxyUrl && deps.home && deps.readFile) proxyUrl = (await deps.readFile(`${deps.home}/${PROXY_URL_FILE}`).catch(() => "")).trim();
  if (!proxyUrl) {
    deps.stderr("devbox-pr: DEVBOX_PROXY_URL is not set; is this a devbox?\n");
    return 1;
  }
  const req: PullRequestRequest = {
    repo: args.repo,
    head: args.head,
    title: args.title,
    ...(args.base ? { base: args.base } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(args.draft ? { draft: true } : {}),
  };
  // The proxy serves the broker's pulls route under /broker and adds the session token itself.
  const brokerUrl = `${proxyUrl.replace(/\/+$/, "")}${PROXY_BROKER_PREFIX}`;
  const pr = await new BrokerClient({ brokerUrl, fetch: deps.fetch, timeoutMs: 60_000 }).createPullRequest(req);
  if (pr.existing) deps.stderr(`devbox-pr: an open pull request for ${args.head} already exists (#${pr.number})\n`);
  deps.stdout(`${pr.url}\n`);
  return 0;
}
