import { signRequest, type CredentialProvider } from "./broker-client.js";

/**
 * Minimal CloudWatch Logs client: FilterLogEvents and DescribeLogStreams over
 * the JSON 1.1 protocol, signed with SigV4, enough for `pylot devbox logs`
 * and `builds --logs` without another AWS SDK client; plus DescribeLogGroups
 * and PutRetentionPolicy for the log retention `build` and `up` set (retention.ts).
 */

export interface LogEvent {
  timestamp: number;
  message: string;
  logStreamName?: string;
  eventId?: string;
}

export interface FilterLogEventsRequest {
  logGroupName: string;
  logStreamNames?: string[];
  logStreamNamePrefix?: string;
  startTime?: number;
  /** Exclusive. */
  endTime?: number;
  /** CloudWatch Logs filter pattern (e.g. a JSON filter). */
  filterPattern?: string;
  nextToken?: string;
  limit?: number;
}

export interface LogStream {
  logStreamName: string;
  lastEventTimestamp?: number;
  creationTime?: number;
}

export interface DescribeLogStreamsRequest {
  logGroupName: string;
  logStreamNamePrefix?: string;
  orderBy?: "LogStreamName" | "LastEventTime";
  descending?: boolean;
  nextToken?: string;
  limit?: number;
}

export interface LogsClient {
  filterLogEvents(req: FilterLogEventsRequest): Promise<{ events?: LogEvent[]; nextToken?: string }>;
  describeLogStreams(req: DescribeLogStreamsRequest): Promise<{ logStreams?: LogStream[]; nextToken?: string }>;
  /** Idempotent. Optional (like describeLogGroups) so read-only clients need not implement it. */
  putRetentionPolicy?(req: { logGroupName: string; retentionInDays: number }): Promise<unknown>;
  /** Log group metadata; retentionInDays is absent for a group that never expires. */
  describeLogGroups?(req: { logGroupNamePrefix: string; limit?: number; nextToken?: string }): Promise<{ logGroups?: { logGroupName: string; retentionInDays?: number }[]; nextToken?: string }>;
}

export type LogsClientFactory = (region: string) => LogsClient;

/** Where to read: what a provider's logSource()/buildLogSource() returns. */
export interface LogSource {
  region: string;
  logGroupName: string;
  logStreamNamePrefix?: string;
  /** Only streams whose name contains this (e.g. a MicroVM id). */
  streamContains?: string;
  startTime?: number;
}

export class LogsError extends Error {
  constructor(
    readonly status: number,
    readonly type: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "LogsError";
  }
}

export function sigv4LogsClient(opts: { region: string; credentials: CredentialProvider; fetch?: typeof fetch; endpoint?: string }): LogsClient {
  const fetchImpl = opts.fetch ?? fetch;
  const url = opts.endpoint ?? `https://logs.${opts.region}.amazonaws.com/`;
  async function call<T>(action: string, input: object): Promise<T> {
    const body = JSON.stringify(input);
    const signed = await signRequest(
      { url, method: "POST", headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `Logs_20140328.${action}` }, body },
      { region: opts.region, credentials: opts.credentials, service: "logs" },
    );
    const headers = { ...signed.headers };
    delete headers.host;
    const res = await fetchImpl(url, { method: "POST", headers, body });
    const text = await res.text();
    if (!res.ok) {
      let type: string | undefined;
      let message = "";
      try {
        const e = JSON.parse(text) as { __type?: string; message?: string; Message?: string };
        type = e.__type?.split("#").pop();
        message = e.message ?? e.Message ?? "";
      } catch {
        // not JSON
      }
      throw new LogsError(res.status, type, `CloudWatch Logs ${action}: HTTP ${res.status}${type ? ` ${type}` : ""}${message ? `: ${message.slice(0, 300)}` : ""}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }
  return {
    filterLogEvents: (req) => call("FilterLogEvents", req),
    describeLogStreams: (req) => call("DescribeLogStreams", req),
    putRetentionPolicy: (req) => call("PutRetentionPolicy", req),
    describeLogGroups: (req) => call("DescribeLogGroups", req),
  };
}

/** Pages of recent streams scanned when looking for a devbox's streams. */
export const STREAM_SCAN_PAGES = 20;
const MAX_STREAMS = 100;
const MAX_EVENT_PAGES = 50;

/**
 * Streams to read for a source: the ones whose names contain `streamContains`
 * (newest first, bounded scan), or undefined to filter by prefix/group alone.
 */
export async function findStreams(client: LogsClient, source: LogSource): Promise<string[] | undefined> {
  if (!source.streamContains) return undefined;
  const found: string[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < STREAM_SCAN_PAGES; page++) {
    const res = await client.describeLogStreams({
      logGroupName: source.logGroupName,
      orderBy: "LastEventTime",
      descending: true,
      limit: 50,
      ...(nextToken ? { nextToken } : {}),
    });
    const streams = res.logStreams ?? [];
    for (const s of streams) if (s.logStreamName.includes(source.streamContains)) found.push(s.logStreamName);
    // Streams are newest first; once they end before the devbox started, stop.
    const oldest = streams.at(-1)?.lastEventTimestamp;
    nextToken = res.nextToken;
    if (!nextToken || found.length >= MAX_STREAMS || (source.startTime && oldest !== undefined && oldest < source.startTime)) break;
  }
  return found.slice(0, MAX_STREAMS).sort();
}

/** All events since `startTime` (inclusive), oldest first, skipping ids in `seen` (which is updated). */
export async function readEvents(client: LogsClient, source: LogSource, streams: string[] | undefined, startTime: number | undefined, seen: Set<string>): Promise<LogEvent[]> {
  if (streams && streams.length === 0) return [];
  const out: LogEvent[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page++) {
    const res = await client.filterLogEvents({
      logGroupName: source.logGroupName,
      ...(streams ? { logStreamNames: streams } : source.logStreamNamePrefix ? { logStreamNamePrefix: source.logStreamNamePrefix } : {}),
      ...(startTime !== undefined ? { startTime } : {}),
      ...(nextToken ? { nextToken } : {}),
    });
    for (const e of res.events ?? []) {
      const key = e.eventId ?? `${e.logStreamName}|${e.timestamp}|${e.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(e);
    }
    nextToken = res.nextToken;
    if (!nextToken) break;
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

export function formatLogEvent(e: LogEvent): string {
  return `${new Date(e.timestamp).toISOString()} ${e.message.replace(/\s+$/, "")}\n`;
}
