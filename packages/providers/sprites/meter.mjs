// Rebuild a view from immutable attempts and attributable operator readings.
// Raw Fly totals are per Sprite, never implicitly per attempt.
function lines(text) {
  return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
}

function key(row) {
  return JSON.stringify([row.provider, row.account, row.namespace, row.recipe, row.boxId, row.attemptId]);
}

export function reconcile(cfg, history, readings) {
  const attempts = new Map();
  for (const row of lines(history)) {
    const id = key(row);
    if (attempts.has(id)) throw new Error("Duplicate lifecycle attempt");
    attempts.set(id, { row, samples: [], active: false, final: null });
  }
  for (const sample of lines(readings)) {
    const attempt = attempts.get(key(sample));
    if (!attempt || sample.provider !== "sprites" ||
        !["account", "namespace", "recipe"].every(k => typeof sample[k] === "string" && sample[k] && sample[k] === cfg[k]) ||
        !sample.boxId || !sample.attemptId || typeof sample.partial !== "boolean")
      throw new Error("Unmatched meter scope");
    const { cpuSeconds, ramGBSeconds, guestCpuSeconds, costUsd, partial } = sample;
    const counters = [cpuSeconds, ramGBSeconds, guestCpuSeconds];
    const valid = n => Number.isFinite(n) && n >= 0;
    if (!counters.every(valid) || !(valid(costUsd) || (partial && costUsd === null)))
      throw new Error("Invalid meter counters or cost");
    const reading = { cpuSeconds, ramGBSeconds, guestCpuSeconds, costUsd, partial };
    const token = JSON.stringify(reading);
    if (attempt.samples.some(item => JSON.stringify(item) === token)) continue;
    attempt.samples.push(reading);
    attempt.active ||= counters.some(n => n > 0);
    if (partial) continue;
    if (attempt.final) throw new Error("Conflicting final meter readings");
    attempt.final = reading;
  }
  return Array.from(attempts.values(), ({ row, samples, active, final }) => {
    if (!samples.length) return row;
    const complete = !!final && (!active || (final.cpuSeconds > 0 && final.ramGBSeconds > 0));
    return { ...row, samples, meterComplete: complete, costUsd: complete ? final.costUsd : null,
      costSource: complete ? "operator-attributed" : null };
  });
}
