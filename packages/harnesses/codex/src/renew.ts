import type { Spawner } from "@pylot-devboxes/core";

// Neither protocol output nor child errors are safe to surface: account/read
// includes private account data, and native errors may contain credentials.
const failure = (): Error => new Error("codex: native renewal failed");
const MAX_OUTPUT = 1024 * 1024;
const MAX_LINE = 64 * 1024;

/** Runs only the native management RPC. The caller must prove and persist renewal. */
export async function renewCodexAuth(
  spawn: Spawner, bin: string,
  request: { cwd: string; signal?: AbortSignal }, env: Record<string, string>,
): Promise<void> {
  if (request.signal?.aborted) throw failure();
  let proc: ReturnType<Spawner>;
  try { proc = spawn(bin, ["app-server"], { cwd: request.cwd, env, stdin: "pipe" }); }
  catch { throw failure(); }
  let failed = false;
  let acknowledged = false;
  let stage = 1;
  let bytes = 0;
  let closed = false;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    if (failed) return;
    failed = true;
    if (closed) return;
    try { proc.stdin?.end(); } catch { /* suppress child errors */ }
    try { proc.kill("SIGTERM"); } catch { /* still await close */ }
    escalation = setTimeout(() => {
      if (!closed) { try { proc.kill("SIGKILL"); } catch { /* still await close */ } }
    }, 250);
  };
  const timeout = setTimeout(stop, 30_000);
  request.signal?.addEventListener("abort", stop, { once: true });
  if (request.signal?.aborted) stop();
  const send = (message: unknown): void => {
    if (failed) return;
    try {
      if (!proc.stdin) { stop(); return; }
      proc.stdin.write(`${JSON.stringify(message)}\n`);
    } catch { stop(); }
  };
  const account = (line: string): void => {
    if (failed) return;
    let response: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { stop(); return; }
      response = parsed as Record<string, unknown>;
    } catch { stop(); return; }
    if (!("id" in response)) {
      if (typeof response.method !== "string") stop();
      return; // Bounded native notifications are discarded, never logged.
    }
    if (acknowledged || response.id !== stage || "error" in response || "method" in response ||
        !response.result || typeof response.result !== "object" || Array.isArray(response.result)) {
      stop(); return;
    }
    if (stage === 1) {
      stage = 2;
      send({ method: "initialized", params: {} });
      send({ id: 2, method: "account/read", params: { refreshToken: true } });
    } else {
      acknowledged = true;
      try { proc.stdin?.end(); } catch { stop(); }
    }
  };
  const stdout = (async () => {
    let pending = "";
    try {
      for await (const chunk of proc.stdout) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_OUTPUT) { stop(); continue; }
        if (failed) continue;
        pending += chunk;
        let newline: number;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (Buffer.byteLength(line) > MAX_LINE) { stop(); break; }
          if (line.trim()) account(line);
        }
        if (Buffer.byteLength(pending) > MAX_LINE) { pending = ""; stop(); }
      }
      if (pending.trim()) stop();
    } catch { stop(); }
  })();
  const stderr = (async () => {
    try {
      for await (const chunk of proc.stderr) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > MAX_OUTPUT) stop();
      }
    } catch { stop(); }
  })();
  send({ id: 1, method: "initialize", params: { clientInfo: { name: "pylot-native-renewal", version: "2.0.0" } } });
  let code = 1;
  try { code = await proc.exit; } catch { failed = true; }
  closed = true;
  clearTimeout(timeout);
  if (escalation) clearTimeout(escalation);
  request.signal?.removeEventListener("abort", stop);
  await Promise.all([stdout, stderr]);
  if (failed || !acknowledged || code !== 0) throw failure();
}
