import { ANALYTICS_DISCLOSURE, CaptureSettingsSchema, DEBUG_MAX_HOURS, evaluateAnalyticsConsent, NAMESPACE_PATTERN, type AnalyticsConsent, type AnalyticsDisclosure, type CaptureSettings } from "@pylot-devboxes/core";
import { DEFAULT_LOG_RETENTION_DAYS, type CliConfig, type ConfigSource, type LoadedConfig } from "./config.js";
import { UsageError } from "./ops/context.js";

export { DEBUG_MAX_HOURS };

/** Must match DEFAULT_NAMESPACE in init.ts and @pylot-devboxes/infra. */
const DEFAULT_STACK_NAMESPACE = "pylot-devboxes";

/**
 * What a devbox is asked to capture, and the plain description of it
 * (`pylot devbox capture`, onboarding). Three operator-side categories and one
 * separate maintainer-side setting; none implies another (docs/adr/0008-telemetry.md).
 */

/** A debug request: `--capture-debug <tools> --capture-debug-hours <n>`. */
export function parseDebugRequest(opts: { tools?: string; forHours?: string }, now: Date): NonNullable<CaptureSettings["debug"]> {
  const tools = (opts.tools ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (tools.length === 0) throw new UsageError("--capture-debug needs at least one tool name (e.g. Bash,Read)");
  if (tools.length > 32 || tools.some((t) => !/^[A-Za-z0-9_.:@+-]{1,128}$/.test(t))) throw new UsageError("--capture-debug takes up to 32 plain tool names");
  if (opts.forHours === undefined) throw new UsageError("--capture-debug needs --capture-debug-hours <1-24>: debug capture always expires");
  const hours = Number(opts.forHours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > DEBUG_MAX_HOURS) throw new UsageError(`--capture-debug-hours must be above 0 and at most ${DEBUG_MAX_HOURS} hours (got "${opts.forHours}")`);
  return { tools, until: new Date(now.getTime() + hours * 3_600_000).toISOString() };
}

/** The stack namespace the CLI addresses: configured, else the default. */
export function namespaceOf(config: Pick<CliConfig, "namespace">): string {
  const ns = config.namespace ?? DEFAULT_STACK_NAMESPACE;
  if (!NAMESPACE_PATTERN.test(ns)) throw new UsageError(`namespace "${ns}" is not a valid stack namespace (letters, digits, - and _, at most 63 characters)`);
  return ns;
}

export function captureFlags(config: Pick<CliConfig, "telemetry" | "captureContext">) {
  const metadata = config.telemetry === true;
  return { metadata, context: metadata && config.captureContext === true };
}

/**
 * The capture settings for a boot. Ordinary metadata requires explicit `telemetry: true`; private context needs the operator's explicit `captureContext`
 * and metadata; debug is only ever what this boot asked for.
 */
export function captureSettingsFor(config: Pick<CliConfig, "telemetry" | "captureContext" | "region" | "skillRoots" | "namespace">, opts: { now: Date; debug?: CaptureSettings["debug"] }): CaptureSettings {
  const { metadata, context } = captureFlags(config);
  const skillRoots = (config.skillRoots ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  if (skillRoots.some((r) => r.split("/").includes("..") || r.length > 200) || skillRoots.length > 16) throw new UsageError("skillRoots must be up to 16 directories without .. segments (comma separated)");
  const settings: CaptureSettings = {
    v: 1,
    metadata,
    context,
    ...(metadata && opts.debug ? { debug: opts.debug } : {}),
    ...(skillRoots.length ? { skillRoots } : {}),
    ...(config.region && /^[a-z0-9-]{3,32}$/.test(config.region) ? { region: config.region } : {}),
    namespace: namespaceOf(config),
  };
  return CaptureSettingsSchema.parse(settings);
}

export interface CaptureRow {
  setting: "metadata" | "context" | "debug" | "analytics";
  value: boolean;
  source: ConfigSource | "flag";
  /** The config key or flag that controls it. */
  control: string;
  destination: string;
  scope: string;
  retention: string;
  note?: string;
}

/** Retention of context objects is the stack's `contextRetentionDays` (default 30), set at deploy time. */
export const CONTEXT_RETENTION_DEFAULT_DAYS = 30;
/** Retention of turn records is the stack's `usageRetentionDays` (default 90), set at deploy time. */
export const USAGE_RETENTION_DEFAULT_DAYS = 90;

export function describeCapture(loaded: LoadedConfig, opts: { now: Date; debug?: CaptureSettings["debug"]; analyticsConsent?: AnalyticsConsent; analyticsDisclosure?: AnalyticsDisclosure }): CaptureRow[] {
  const disclosure = opts.analyticsDisclosure ?? ANALYTICS_DISCLOSURE;
  const consentState = evaluateAnalyticsConsent(opts.analyticsConsent, disclosure);
  const recipient = disclosure.recipient && disclosure.endpoint ? { name: disclosure.recipient, endpoint: disclosure.endpoint } : undefined;
  const { config, sources } = loaded;
  const effective = captureSettingsFor(config, opts);
  const logDays = config.logRetentionDays === undefined ? `${DEFAULT_LOG_RETENTION_DAYS} days, applied only to a log group with no retention yet` : config.logRetentionDays === 0 ? "unmanaged: whatever the log group has" : `${config.logRetentionDays} days (logRetentionDays)`;
  const contextOnWithoutMetadata = config.captureContext === true && !effective.metadata;
  return [
    {
      setting: "metadata",
      value: effective.metadata,
      source: sources.telemetry ?? "default",
      control: "telemetry",
      destination: "CloudWatch Logs group of each recipe's devboxes (/aws/lambda-microvms/<namespace>-<recipe>) in your AWS account",
      scope: "ids (devbox, turn, native session, tool invocation), tool and skill names, outcomes, timings, token counts, harness-reported cost, capture health; no task text",
      retention: `CloudWatch log retention: ${logDays}`,
    },
    {
      setting: "context",
      value: effective.context,
      source: sources.captureContext ?? "default",
      control: "captureContext",
      destination: "the stack's S3 bucket in your AWS account, under context/ (written by your broker; read only with the optional OperatorContextPolicy, which the main operator policy does not include)",
      scope: "the user request, the previous request, up to 5 bounded agent responses and loaded skills' descriptions and versions; credential-filtered on a best-effort basis, so task text can still hold confidential data; never environment dumps, tool payloads or file bodies",
      retention: `bucket lifecycle rule for context/ (stack setting contextRetentionDays, default ${CONTEXT_RETENTION_DEFAULT_DAYS} days; turn records under usage/ keep ${USAGE_RETENTION_DEFAULT_DAYS})`,
      ...(contextOnWithoutMetadata ? { note: "requires metadata capture (telemetry); it is off, so no context is captured" } : {}),
    },
    {
      setting: "debug",
      value: effective.debug !== undefined,
      source: opts.debug ? "flag" : "default",
      control: "up --capture-debug <tools> --capture-debug-hours <n>",
      destination: "the stack's S3 bucket in your AWS account, under debug/ (its own objects, lifecycle rule and optional read policy, separate from context/)",
      scope: "bounded input and output excerpts of the listed tools only, until the expiry (at most 24 hours); per boot, never implied by context capture. Tool output can include file bodies",
      retention: "bucket lifecycle rule for debug/ (stack setting debugRetentionDays, default 7 days)",
      ...(opts.debug ? { note: `tools ${opts.debug.tools.join(",")} until ${opts.debug.until}` } : {}),
    },
    {
      setting: "analytics",
      value: consentState.state === "active",
      source: opts.analyticsConsent ? "file" : "default",
      control: "pylot devbox analytics enable",
      destination: recipient ? `${recipient.name} (${recipient.endpoint}): only when you run \`pylot devbox analytics send\`, never automatically` : "none: no recipient is designated in this release, so nothing can be sent",
      scope: "an allowlisted aggregate (version, harness kind, outcome and duration counts, which captures are switched on); no names, ids, paths or text; see `pylot devbox analytics preview`",
      retention: recipient ? (disclosure.retention ?? "not stated by the recipient") : "not applicable until a recipient states one",
      ...(consentState.state === "renewal_required" ? { note: `consent must be renewed (${consentState.reason} changed); nothing is sent until you accept again` } : {}),
    },
  ];
}

export function renderCapture(rows: CaptureRow[]): string {
  return rows
    .map((r) => [`${r.setting}: ${r.value ? "ON" : "off"} (${r.source}; control: ${r.control})`, `  destination: ${r.destination}`, `  scope: ${r.scope}`, `  retention: ${r.retention}`, ...(r.note ? [`  note: ${r.note}`] : [])].join("\n"))
    .join("\n") + "\n";
}
