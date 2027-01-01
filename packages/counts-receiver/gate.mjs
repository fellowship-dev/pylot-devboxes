// The gate an operator closes while the database is being restored. A restore
// brings deleted rows back, so nothing may be stored or counted until the
// deletions are in place again. It is a Durable Object because it must be
// outside D1, which the restore overwrites, and because every request must see
// it closed at once: KV can answer with an old value for a minute or more.

/** The one object that holds the gate. It knows nothing about any install. */
export class Gate {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const open = request.method === "PUT" ? await request.json() : undefined;
    const now = await this.storage.get("gate") ?? { open: true, changes: 0 };
    if (open === undefined) return Response.json(now);
    const next = { open, changes: now.changes + 1 };
    await this.storage.put("gate", next);
    return Response.json(next);
  }
}

/** The gate's state, after setting it when `open` is given. Throws if the object does not answer. */
export async function gate(env, open) {
  const object = env.GATE.get(env.GATE.idFromName("gate"));
  const answer = await object.fetch("https://gate/", open === undefined ? {} : { method: "PUT", body: JSON.stringify(open) });
  if (!answer.ok) throw new Error("The gate did not answer");
  return answer.json();
}

/**
 * Runs `work` only while the gate is open, and passes its answer on only if the
 * gate was not touched meanwhile. Otherwise the answer is 503, which a client
 * treats as not done: a report is lost, and a deletion can be repeated.
 */
export async function whileOpen(env, work) {
  const before = await gate(env);
  if (!before.open) return 503;
  const answer = await work();
  return (await gate(env)).changes === before.changes ? answer : 503;
}
