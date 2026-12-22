import { readFileSync } from "node:fs";
import type { HarnessEvent, Spawner } from "@pylot-devboxes/core";

export interface FakeScript {
  stdout?: string[];
  stderr?: string[];
  exitCode?: number;
  /** Keep stdout open until kill() is called, then exit 143 (SIGTERM). */
  hang?: boolean;
}

export interface SpawnCall {
  command: string;
  args: string[];
  options: { cwd: string; env: Record<string, string> };
}

/** In-memory Spawner: no real processes. */
export function fakeSpawner(script: FakeScript): { spawner: Spawner; calls: SpawnCall[]; kills: string[] } {
  const calls: SpawnCall[] = [];
  const kills: string[] = [];
  const spawner: Spawner = (command, args, options) => {
    calls.push({ command, args, options });
    let release = (): void => {};
    const killed = new Promise<void>((resolve) => (release = resolve));
    async function* stdout(): AsyncGenerator<string> {
      for (const chunk of script.stdout ?? []) yield chunk;
      if (script.hang) await killed;
    }
    async function* stderr(): AsyncGenerator<string> {
      for (const chunk of script.stderr ?? []) yield chunk;
    }
    const exit = script.hang ? killed.then(() => 143) : Promise.resolve(script.exitCode ?? 0);
    return {
      stdout: stdout(),
      stderr: stderr(),
      exit,
      kill(signal) {
        kills.push(signal ?? "SIGTERM");
        release();
      },
    };
  };
  return { spawner, calls, kills };
}

export async function collect(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/** Re-chunk text at a fixed width so lines straddle chunk boundaries. */
export function chunked(text: string, width: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += width) chunks.push(text.slice(i, i + width));
  return chunks;
}

/** Reads `<dir>/__fixtures__/<name>` relative to the calling test's URL. */
export function fixtureReader(testUrl: string): (name: string) => string {
  return (name) => readFileSync(new URL(`./__fixtures__/${name}`, testUrl), "utf8");
}
