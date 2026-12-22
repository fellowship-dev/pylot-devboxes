import type { BootFailure, PhaseTiming, RerunStatus } from "@pylot-devboxes/core";
import { shortId } from "./format.js";
import { failureClass, rerunStageFor } from "./ops/index.js";

/**
 * Human-readable boot diagnosis for the CLI (#7, #17): phase durations, the
 * retained failure (stage, command, exit, redacted log tail, identity) and the
 * manual recovery path. Remote text (messages, commands, log tails) is printed
 * as data; MCP carries it under untrusted instead.
 */

/** Milliseconds, as "850ms", "3.2s" or "2m05s". */
export function ms(n: number): string {
  if (n < 1000) return `${Math.max(0, Math.round(n))}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  const s = Math.round(n / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export interface PhaseDuration {
  phase: string;
  /** null while the phase is still running and no clock was given. */
  durationMs: number | null;
  running: boolean;
  error?: string;
}

/** Each boot phase's duration; the terminal ready/failed markers are left out. A running phase counts up to now. */
export function phaseDurations(phases: PhaseTiming[] | undefined, now?: Date): PhaseDuration[] {
  return (phases ?? [])
    .filter((p) => p.phase !== "ready" && p.phase !== "failed")
    .map((p) => {
      const start = Date.parse(p.startedAt);
      const end = p.finishedAt ? Date.parse(p.finishedAt) : now?.getTime();
      const durationMs = Number.isFinite(start) && end !== undefined && Number.isFinite(end) ? Math.max(0, end - start) : null;
      return { phase: p.phase, durationMs, running: !p.finishedAt, ...(p.error ? { error: p.error } : {}) };
    });
}

/** "credentials 0.8s, clone 3.1s, services 1.2s, start-hook 12.0s (failed)". */
export function phaseLine(phases: PhaseTiming[] | undefined, now?: Date): string | undefined {
  const d = phaseDurations(phases, now);
  if (!d.length) return undefined;
  return d.map((p) => `${p.phase} ${p.durationMs === null ? "?" : ms(p.durationMs)}${p.error ? " (failed)" : p.running ? " (running)" : ""}`).join(", ");
}

/** "build web-app@4, image arn:…, acme/web@main abc1234". */
export function identityLine(f: BootFailure): string {
  const parts: string[] = [];
  if (f.identity.build) parts.push(`build ${f.identity.build}`);
  if (f.identity.image) parts.push(`image ${f.identity.image}`);
  for (const r of f.identity.repos) parts.push(`${r.repo}${r.ref ? `@${r.ref}` : ""}${r.sha ? ` ${r.sha.slice(0, 7)}` : ""}`);
  return parts.join(", ");
}

/** The failure block and recovery path, as lines (no trailing newline). */
export function describeFailure(f: BootFailure, devboxId: string, opts: { rerun?: RerunStatus } = {}): string[] {
  const lines = [`failure: ${failureClass(f)}`, `  stage    ${f.stage} (${f.at})`, `  reason   ${f.message}`];
  if (f.command) lines.push(`  command  ${f.command}`);
  if (f.exitCode !== undefined) lines.push(`  exit     ${f.exitCode}`);
  const ident = identityLine(f);
  if (ident) lines.push(`  source   ${ident}`);
  if (f.logTail) lines.push("  log tail (redacted):", ...f.logTail.split("\n").map((l) => `    ${l}`));
  if (opts.rerun) lines.push(`  rerun    ${opts.rerun.stage}: ${opts.rerun.state}`);
  lines.push(...recoverySteps(f, devboxId).map((l, i) => (i === 0 ? `next: ${l}` : `      ${l}`)));
  return lines;
}

/** The manual recovery path for a failure (#17): inspect, repair, rerun, verify; or, when there is no control runtime, the logs and down. */
export function recoverySteps(f: Pick<BootFailure, "stage" | "kind" | "diagnosable">, devboxId: string): string[] {
  const id = shortId(devboxId);
  if (!f.diagnosable) {
    return [
      `no shell or exec: ${f.kind === "control" ? "the control runtime never came up" : "the repos were never in place"}. Read the retained logs: pylot devbox logs ${id}`,
      `fix the recipe or credentials, then terminate: pylot devbox down ${devboxId}`,
    ];
  }
  const stage = rerunStageFor(f as BootFailure);
  return [
    `inspect: pylot devbox exec ${id} -- <command>   (or ask the agent: pylot devbox prompt ${id} --wait "...")`,
    `repair it in place (nothing is reset or migrated for you), then rerun: pylot devbox rerun ${id} ${stage} --wait`,
    `ready only after the readiness check passes; or terminate: pylot devbox down ${devboxId}`,
  ];
}

/** The runtime's "bake failed" record, as logged to the build log (packages/runtime bake.ts). */
export interface BakeFailureRecord {
  error: string;
  failure?: { step?: string; command?: string; exitCode?: number; logTail?: string };
}

/** The last "bake failed" JSON line among build log events, if any. */
export function findBakeFailure(events: { message: string }[]): BakeFailureRecord | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const m = events[i]!.message;
    const start = m.indexOf("{");
    if (start < 0 || !m.includes("bake failed")) continue;
    try {
      const rec = JSON.parse(m.slice(start)) as { msg?: unknown; error?: unknown; failure?: unknown };
      if (rec.msg !== "bake failed" || typeof rec.error !== "string") continue;
      const f = rec.failure && typeof rec.failure === "object" ? (rec.failure as Record<string, unknown>) : undefined;
      return {
        error: rec.error,
        ...(f
          ? {
              failure: {
                ...(typeof f.step === "string" ? { step: f.step } : {}),
                ...(typeof f.command === "string" ? { command: f.command } : {}),
                ...(typeof f.exitCode === "number" ? { exitCode: f.exitCode } : {}),
                ...(typeof f.logTail === "string" ? { logTail: f.logTail } : {}),
              },
            }
          : {}),
      };
    } catch {
      // not a runtime JSON line
    }
  }
  return undefined;
}

// ---- MCP: validated, trust-split views of runtime status fields ---------------

const KINDS = ["control", "setup", "app"] as const;
const STAGES = ["credentials", "clone", "services", "setup-hook", "start-hook", "ready-check"] as const;
const PHASES = ["waiting", "credentials", "clone", "services", "start-hook", "ready-check", "ready", "failed"] as const;
const APPS = ["verified", "unchecked", "failed"] as const;
const RERUNS = ["setup", "start", "ready"] as const;
const RERUN_STATES = ["running", "succeeded", "failed"] as const;
const pick = <T extends string>(list: readonly T[], v: unknown): T | undefined => list.find((x) => x === v);

/** The trusted, enum-validated part of a runtime BootFailure (KTD15): no remote text. */
export interface FailureFields {
  kind: (typeof KINDS)[number];
  stage: (typeof STAGES)[number];
  exit_code: number | null;
  diagnosable: boolean;
  /** The stage to pass to rerun once repaired; null when there is nothing to rerun in. */
  rerun_stage: (typeof RERUNS)[number] | null;
  /** A failure a rerun has since repaired: history, not the box's current state. */
  recovered: boolean;
}

export function failureFields(v: unknown, recovered = false): FailureFields | undefined {
  const f = v as Partial<BootFailure> | null | undefined;
  if (!f || typeof f !== "object") return undefined;
  const kind = pick(KINDS, f.kind);
  const stage = pick(STAGES, f.stage);
  if (!kind || !stage) return undefined;
  const diagnosable = f.diagnosable === true;
  return {
    kind,
    stage,
    exit_code: typeof f.exitCode === "number" && Number.isInteger(f.exitCode) ? f.exitCode : null,
    diagnosable,
    rerun_stage: diagnosable && !recovered ? rerunStageFor({ stage }) : null,
    recovered,
  };
}

/** The remote text of a failure (message, command, log tail, source identity), for an untrusted block. */
export function failureText(v: unknown): { message?: string; command?: string; logTail?: string; source?: string } {
  const f = v as Partial<BootFailure> | null | undefined;
  if (!f || typeof f !== "object") return {};
  const str = (x: unknown) => (typeof x === "string" && x ? x : undefined);
  const ident = f.identity && typeof f.identity === "object" && Array.isArray(f.identity.repos) ? identityLine(f as BootFailure) : undefined;
  return {
    ...(str(f.message) ? { message: str(f.message)! } : {}),
    ...(str(f.command) ? { command: str(f.command)! } : {}),
    ...(str(f.logTail) ? { logTail: str(f.logTail)! } : {}),
    ...(ident ? { source: ident } : {}),
  };
}

/** Boot phases with durations, phase names validated. */
export function phaseFields(v: unknown, now?: Date): { phase: string; duration_ms: number | null; failed: boolean }[] | null {
  if (!Array.isArray(v)) return null;
  const valid = (v as PhaseTiming[]).filter((p) => p && typeof p === "object" && pick(PHASES, p.phase) && typeof p.startedAt === "string");
  return phaseDurations(valid, now).map((p) => ({ phase: p.phase, duration_ms: p.durationMs, failed: Boolean(p.error) }));
}

export function appField(v: unknown): (typeof APPS)[number] | null {
  return pick(APPS, v) ?? null;
}

export function rerunFields(v: unknown): { stage: (typeof RERUNS)[number]; state: (typeof RERUN_STATES)[number] } | null {
  const r = v as Partial<RerunStatus> | null | undefined;
  const stage = pick(RERUNS, r?.stage);
  const state = pick(RERUN_STATES, r?.state);
  return stage && state ? { stage, state } : null;
}
