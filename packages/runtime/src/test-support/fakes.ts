import type { AgentHarness, BootPayload, HarnessAccess, HarnessContext, HarnessCredentials, HarnessEvent, TurnRequest } from "@pylot-devboxes/core";
import type { CredentialProxyLike, ProxiedSecret } from "../credential-proxy.js";
import type { ObjectStore, PersistObject } from "../store.js";
import type { AgentUser, Exec, ExecOptions, ExecResult, Fs } from "../system.js";

/** The runtime's full-scope token: must never reach the agent's env, args or files. */
export const TOKEN = "fake-session-token";
/** The harness's llm-scoped token. */
export const LLM_TOKEN = "fake-llm-token";
export const PROXY_URL = "http://127.0.0.1:47000";

/** Records what the supervisor hands the proxy; answers with PROXY_URL. */
export class FakeProxy implements CredentialProxyLike {
  starts: Record<string, ProxiedSecret>[] = [];
  async start(opts: { secrets: Record<string, ProxiedSecret> }) {
    this.starts.push(opts.secrets);
    return PROXY_URL;
  }
}

export class FakeFs implements Fs {
  files = new Map<string, { data: Uint8Array; mode?: number; owner?: AgentUser }>();
  async exists(path: string) {
    return [...this.files.keys()].some((k) => k === path || k.startsWith(`${path}/`));
  }
  async readFile(path: string) {
    const f = this.files.get(path);
    if (!f) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return f.data;
  }
  async writeFile(path: string, data: string | Uint8Array, mode?: number, owner?: AgentUser) {
    this.files.set(path, { data: typeof data === "string" ? new TextEncoder().encode(data) : data, mode, owner });
  }
  async rm(path: string) {
    for (const k of [...this.files.keys()]) if (k === path || k.startsWith(`${path}/`)) this.files.delete(k);
  }
  text(path: string) {
    return new TextDecoder().decode(this.files.get(path)?.data);
  }
}

export interface ExecCall {
  command: string;
  args: string[];
  options: ExecOptions;
}

export type ExecHandler = (call: ExecCall) => Partial<ExecResult> | undefined | Promise<Partial<ExecResult> | undefined>;

export class FakeExec {
  calls: ExecCall[] = [];
  constructor(public handler: ExecHandler = () => undefined) {}
  exec: Exec = async (command, args, options = {}) => {
    const call = { command, args, options };
    this.calls.push(call);
    const r = (await this.handler(call)) ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  lines(): string[] {
    return this.calls.map((c) => [c.command, ...c.args].join(" "));
  }
}

/** Keys are `<devboxId>/<object>`; puts go to `devboxId`. */
export class MemoryStore implements ObjectStore {
  objects = new Map<string, Uint8Array>();
  failPut = false;
  constructor(readonly devboxId = DEVBOX_ID) {}
  async put(object: PersistObject, body: Uint8Array) {
    if (this.failPut) throw new Error("store unavailable");
    this.objects.set(`${this.devboxId}/${object}`, body);
  }
  async get(object: PersistObject, devboxId: string) {
    return this.objects.get(`${devboxId}/${object}`);
  }
}

/** Scripted harness: each runTurn yields the next script (or a default success). */
export class FakeHarness implements AgentHarness {
  readonly id = "claude" as const;
  requests: TurnRequest[] = [];
  scripts: Array<(req: TurnRequest) => AsyncIterable<HarnessEvent>> = [];
  accesses: HarnessAccess[] = [];
  environment(access: HarnessAccess, ctx: HarnessContext): Record<string, string> {
    this.accesses.push(access);
    const cred: Record<string, string> = access.mode === "proxy" ? { LLM_BASE: access.baseUrl, LLM_TOKEN: access.token } : { ANTHROPIC_API_KEY: access.credentials.anthropicApiKey ?? "" };
    return { ...ctx.base, HOME: ctx.home, ...cred };
  }
  files(access: HarnessAccess, ctx: HarnessContext): Record<string, string> {
    return { [`${ctx.home}/.fake/access.json`]: JSON.stringify(access) };
  }
  sessionDirs(home: string) {
    return [`${home}/.fake/sessions`];
  }
  runTurn(request: TurnRequest): AsyncIterable<HarnessEvent> {
    this.requests.push(request);
    const script = this.scripts.shift();
    if (script) return script(request);
    const n = this.requests.length;
    return (async function* () {
      yield { type: "session", sessionId: request.sessionId ?? `sess-${n}` } as HarnessEvent;
      yield { type: "text", text: `reply ${n}` } as HarnessEvent;
      yield { type: "done", exitCode: 0, result: `result ${n}` } as HarnessEvent;
    })();
  }
}

/** A harness turn that blocks until released or aborted. */
export function gate(): { release: () => void; script: (req: TurnRequest) => AsyncIterable<HarnessEvent> } {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  return {
    release,
    script: (req) =>
      (async function* () {
        yield { type: "text", text: "working" } as HarnessEvent;
        await Promise.race([released,new Promise<void>(resolve=>{if(req.signal?.aborted)resolve();else req.signal?.addEventListener("abort",()=>resolve(),{once:true});})]);
        yield { type: "done", exitCode: 0 } as HarnessEvent;
      })(),
  };
}

export const DEVBOX_ID = "11111111-2222-4333-8444-555555555555";

export function payload(over: Partial<BootPayload> = {}): BootPayload {
  return {
    devboxId: DEVBOX_ID,
    recipe: "web-app",
    harness: "claude",
    harnessAccess: "direct",
    repos: [{ repo: "acme/web", ref: "main" }, { repo: "acme/api", path: "backend" }],
    gitAuthor: { name: "Dev Bot", email: "dev@example.com" },
    services: ["redis"],
    setupHook: ".devbox/setup.sh",
    startHook: ".devbox/start.sh",
    brokerUrl: "https://broker.example.com/",
    sessionToken: TOKEN,
    llmToken: LLM_TOKEN,
    ...over,
  };
}

export function fakeBroker(over: { creds?: () => HarnessCredentials; env?: Record<string, string>; failEnv?: boolean } = {}) {
  const broker = {
    harnessCalls: 0,
    harnessCredentials: async () => {
      broker.harnessCalls++;
      return over.creds?.() ?? { claudeOauthToken: "fake-claude-oauth" };
    },
    env: async () => {
      if (over.failEnv) throw new Error("broker /v1/credentials/env returned HTTP 403");
      return over.env ?? { DATABASE_URL: "postgres://localhost/app" };
    },
  };
  return broker;
}

/** Default exec behaviour for a healthy boot: rev-parse returns a sha, ls-remote finds nothing. */
export const healthyGit: ExecHandler = ({ command, args }) => {
  if (command === "git" && args[0] === "rev-parse") return { stdout: "abc123\n" };
  if (command === "git" && args[0] === "ls-remote") return { code: 2 };
  return undefined;
};
