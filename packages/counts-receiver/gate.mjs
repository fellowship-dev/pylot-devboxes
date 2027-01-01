// The gate an operator closes while the database is being restored. A restore
// brings deleted rows back, so nothing may be stored or counted until the
// deletions are in place again. It is a Durable Object because it must be
// outside D1, which the restore overwrites, and because every request must see
// it closed at once: KV can answer with an old value for a minute or more.
//
// A restore, or a migration of the tables, holds the gate. `changes` goes up
// with every change, and its value when a hold begins is that hold's generation.
// Only the operator who presents it can open the gate, and only once the work in
// the database is confirmed.

/** A hold whose work was never confirmed can be taken over after this long. A restore takes about two minutes. */
const ABANDONED_SECONDS = 600;

/** The state after `change`, or undefined when the change is refused. */
function move(now, { open, hold, generation, ready }) {
  const current = generation === now.changes;
  const changes = now.changes + 1;
  const seconds = Math.floor(Date.now() / 1000);
  if (hold) {
    const free = now.hold
      ? current && (now.hold.ready || seconds - now.hold.since >= ABANDONED_SECONDS)
      : generation === undefined;
    return free ? { open: false, changes, hold: { for: hold, ready: false, since: seconds } } : undefined;
  }
  if (ready) return now.hold && current ? { ...now, hold: { ...now.hold, ready: true } } : undefined;
  if (now.hold) return open && current && now.hold.ready ? { open, changes } : undefined;
  return generation === undefined || current ? { open, changes } : undefined;
}

/** The one object that holds the gate. It knows nothing about any install. */
export class Gate {
  constructor(state) {
    this.storage = state.storage.kv;
  }

  async fetch(request) {
    const change = request.method === "PUT" ? await request.json() : undefined;
    // Nothing waits from here on, so no other request can come between reading and writing.
    const now = this.storage.get("gate") ?? { open: true, changes: 0 };
    if (!change) return Response.json(now);
    const next = move(now, change);
    if (!next) return new Response(null, { status: 409 });
    this.storage.put("gate", next);
    return Response.json(next);
  }
}

/**
 * The gate's state, after making `change` when it is given. Undefined when the
 * gate refuses the change. Throws if the object does not answer.
 */
export async function gate(env, change) {
  const object = env.GATE.get(env.GATE.idFromName("gate"));
  const answer = await object.fetch("https://gate/", change && { method: "PUT", body: JSON.stringify(change) });
  if (answer.status === 409) return undefined;
  if (!answer.ok) throw new Error("The gate did not answer");
  return answer.json();
}

/**
 * Runs `work` only while the gate is open, and passes its answer on only if the
 * gate was not touched meanwhile. Otherwise the answer is 503, "not done".
 */
export async function whileOpen(env, work) {
  const before = await gate(env);
  if (!before.open) return 503;
  const answer = await work();
  return (await gate(env)).changes === before.changes ? answer : 503;
}
