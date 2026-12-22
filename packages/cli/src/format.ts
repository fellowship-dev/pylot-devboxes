import type { HarnessEvent } from "@pylot-devboxes/core";

/** Plain left-aligned table with two-space gutters. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(headers), ...rows.map(line)].join("\n") + "\n";
}

/** Compact duration: 45s, 12m, 3h05m, 2d4h. Negative values clamp to 0s. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24}h`;
}

export function age(iso: string, now: Date): string {
  return duration((now.getTime() - new Date(iso).getTime()) / 1000);
}

/** Time until `iso`, or "expired". */
export function until(iso: string | undefined, now: Date): string {
  if (!iso) return "-";
  const s = (new Date(iso).getTime() - now.getTime()) / 1000;
  return s <= 0 ? "expired" : duration(s);
}

export function shortId(id: string, n = 8): string {
  return id.slice(0, n);
}

export function shortShas(shas: Record<string, string> | undefined): string {
  if (!shas) return "-";
  const parts = Object.entries(shas).map(([repo, sha]) => `${repo}@${sha.slice(0, 7)}`);
  return parts.length ? parts.join(",") : "-";
}

export interface Style {
  red(s: string): string;
  dim(s: string): string;
}

export function style(color: boolean): Style {
  const wrap = (code: number) => (s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { red: wrap(31), dim: wrap(2) };
}

/**
 * Render one harness event for the terminal. Text is printed as-is so the
 * agent's prose reads naturally; everything else is a compact marker line.
 * Returns "" for events that are not shown.
 */
/** A tool call's input as one readable string: the command for shell tools, else compact JSON. */
export function toolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object") {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "cmd", "argv"]) {
      const v = o[k];
      if (typeof v === "string") return v;
      if (Array.isArray(v) && v.every((a) => typeof a === "string")) return v.join(" ");
    }
  }
  return JSON.stringify(input);
}

function indent(text: string): string {
  return text.replace(/\n$/, "").split("\n").map((l) => `    ${l}`).join("\n") + "\n";
}

export interface RenderOptions {
  /** Show each tool call's input (the command) and its output (#7). */
  tools?: boolean;
}

export function renderEvent(e: HarnessEvent, st: Style, opts: RenderOptions = {}): string {
  switch (e.type) {
    case "text":
      return e.text.endsWith("\n") ? e.text : e.text + "\n";
    case "tool_use": {
      if (!opts.tools) return st.dim(`› tool ${e.name}`) + "\n";
      const input = toolInput(e.input);
      return st.dim(`› tool ${e.name}${input ? ":" : ""}`) + (input ? `\n${indent(input)}` : "\n");
    }
    case "tool_result": {
      const head = e.isError ? st.red(`› tool ${e.name ?? ""} failed`.replace("  ", " ")) + "\n" : "";
      if (!opts.tools || !e.output) return head;
      return (head || st.dim(`› ${e.name ? `${e.name} ` : ""}output:`) + "\n") + indent(e.output);
    }
    case "warning":
      return st.dim(`warning: ${e.message}`) + "\n";
    case "error":
      return st.red(`error: ${e.message}`) + "\n";
    case "usage": {
      const parts: string[] = [];
      if (e.inputTokens != null) parts.push(`in ${e.inputTokens}`);
      if (e.outputTokens != null) parts.push(`out ${e.outputTokens}`);
      if (e.costUsd != null) parts.push(`$${e.costUsd.toFixed(4)}`);
      return parts.length ? st.dim(`› usage ${parts.join(" ")}`) + "\n" : "";
    }
    case "done":
      return e.exitCode === 0 ? st.dim("› done") + "\n" : st.red(`› done (exit ${e.exitCode})`) + "\n";
    case "session":
    // Trace-only; a runtime never streams them.
    case "model_call":
    case "harness_info":
    case "child_tool_use":
    case "child_tool_result":
    case "child_text":
      return "";
  }
}
