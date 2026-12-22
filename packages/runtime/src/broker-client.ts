import {
  BROKER_ROUTES,
  type ContextBundle,
  type DebugBundle,
  type EnvCredentialResponse,
  type GitCredentialRequest,
  type GitCredentialResponse,
  type HarnessCredentialResponse,
  type PersistUrlRequest,
  type PersistUrlResponse,
  type PullRequestRequest,
  type PullRequestResponse,
  type TraceEventV2,
  type TurnRecord,
} from "@pylot-devboxes/core";

/**
 * Devbox-side client for the broker (docs/adr/0003-broker-trust-model.md).
 * The runtime authenticates with the boot payload's full-scope session token.
 * `devbox-pr` uses the same client, without a token, against the runtime's
 * credential proxy (`<proxy>/broker`), which adds it. Error messages carry
 * the path and status only, never the token or response bodies with secrets.
 */

export type FetchLike = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

export class BrokerError extends Error {
  /** "code: message", capped; the broker's own error, which by contract never carries secrets. */
  readonly detail?: string;
  constructor(
    readonly path: string,
    readonly status: number,
    readonly body?: { code?: string; message: string },
  ) {
    const detail = body ? `${body.code ? `${body.code}: ` : ""}${body.message}`.slice(0, 300) : undefined;
    super(`broker ${path} returned HTTP ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "BrokerError";
    this.detail = detail;
  }
}

export interface BrokerClientOptions {
  brokerUrl: string;
  /** Omitted only when talking to the runtime's credential proxy, which authenticates for the caller. */
  sessionToken?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export class BrokerClient {
  private readonly base: string;
  private readonly fetchImpl: FetchLike;

  constructor(private readonly opts: BrokerClientOptions) {
    this.base = opts.brokerUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  gitCredential(request: GitCredentialRequest): Promise<GitCredentialResponse> {
    return this.post(BROKER_ROUTES.git, request);
  }

  harnessCredentials(nativeAuth?: { streamId: string; from: string; accountId: string }): Promise<HarnessCredentialResponse> {
    return this.post(BROKER_ROUTES.harness, nativeAuth ? { nativeAuth } : {});
  }

  async env(): Promise<Record<string, string>> {
    return (await this.post<EnvCredentialResponse>(BROKER_ROUTES.env, {})).env ?? {};
  }

  persistUrl(request: PersistUrlRequest): Promise<PersistUrlResponse> {
    return this.post(BROKER_ROUTES.persist, request);
  }

  createPullRequest(request: PullRequestRequest): Promise<PullRequestResponse> {
    return this.post(BROKER_ROUTES.pulls, request);
  }

  /** Turn telemetry: stored under usage/ and fanned out to the broker's sinks. */
  reportTurn(record: TurnRecord): Promise<{ stored: boolean; key?: string }> {
    return this.post(BROKER_ROUTES.telemetryTurn, record);
  }

  /** A lost acknowledgement is safe to retry only against the idempotent durable sink. */
  reportDurableTurn(record: TurnRecord): Promise<void> {
    return this.confirmStorage(() => this.reportTurn(record));
  }

  reportSkills(events: TraceEventV2[]): Promise<void> {
    return this.confirmStorage(() => this.post(BROKER_ROUTES.telemetrySkills, { events }));
  }

  private async confirmStorage(report: () => Promise<{ stored: boolean }>): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if ((await report()).stored === true) return;
        throw new Error("telemetry storage unconfirmed");
      } catch (error) {
        if (attempt || (error instanceof BrokerError && error.status < 500)) throw error;
      }
    }
  }

  /** Private context bundle: stored under context/ in the operator's bucket and never fanned out to a sink. */
  reportContext(bundle: ContextBundle): Promise<{ stored: boolean; key?: string }> {
    return this.post(BROKER_ROUTES.telemetryContext, bundle);
  }

  /** Targeted debug excerpts (tool input and output): stored under debug/, a separate grant from context. */
  reportDebug(bundle: DebugBundle): Promise<{ stored: boolean; key?: string }> {
    return this.post(BROKER_ROUTES.telemetryDebug, bundle);
  }

  private async post<T>(path: string, body: object): Promise<T> {
    let res;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method: "POST",
        headers: { ...(this.opts.sessionToken ? { authorization: `Bearer ${this.opts.sessionToken}` } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15_000),
      });
    } catch (err) {
      throw new Error(`broker ${path} unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) throw new BrokerError(path, res.status, await errorDetail(res));
    return (await res.json()) as T;
  }
}

/** `{"error": {"code", "message"}}`; undefined if the body is not that shape. */
async function errorDetail(res: { json(): Promise<unknown> }): Promise<{ code?: string; message: string } | undefined> {
  try {
    const e = ((await res.json()) as { error?: { code?: unknown; message?: unknown } })?.error;
    if (typeof e?.message !== "string") return undefined;
    return { ...(typeof e.code === "string" ? { code: e.code } : {}), message: e.message.slice(0, 300) };
  } catch {
    return undefined;
  }
}
