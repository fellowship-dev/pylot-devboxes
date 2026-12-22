import type { TelemetrySink, TelemetrySinkFactory, TurnRecord, UsageRecord } from "@pylot-devboxes/core";

/**
 * The default telemetry sink: one JSON line per record on stdout, where the
 * broker Lambda's log group (CloudWatch) picks it up. Every line carries
 * `telemetry: "usage" | "turn"`, so a metric filter or Logs Insights query
 * can select them:
 *
 *   fields @timestamp, devboxId, model, inputTokens, outputTokens
 *   | filter telemetry = "usage"
 */

export type LineWriter = (line: string) => void;

const stdout: LineWriter = (line) => void process.stdout.write(line);

export function createLogSink(write: LineWriter = stdout): TelemetrySink {
  return {
    name: "log",
    async usage(r: UsageRecord) {
      write(JSON.stringify({ telemetry: "usage", ...r }) + "\n");
    },
    async turn(r: TurnRecord) {
      write(JSON.stringify({ telemetry: "turn", ...r }) + "\n");
    },
  };
}

/** Takes no configuration. */
export const createSink: TelemetrySinkFactory = () => createLogSink();
