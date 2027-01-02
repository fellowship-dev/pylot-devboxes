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
//
// For a restore the object also keeps the deletion records from before it, where
// neither the restore nor the loss of the operator's computer can reach them. A
// deletion that was under way when the gate closed can still be written after the
// first look, so the copy is complete only with a look that began after the wait.
// `copy_complete` says so, and is stored in one step with that look. Without a
// complete copy no restore may be sent and its gate never opens. `sent` is the
// last restore that was sent and is not yet confirmed: its generation and second.
// Both outlive a take-over, so whoever comes next knows what is there and what is
// left to account for.

/** A hold whose work was never confirmed can be taken over after this long. A restore takes about two minutes. */
const ABANDONED_SECONDS = 600;
/** Work that had begun when the gate closed is over after this long. A D1 query may take 30 seconds. */
const DRAIN_SECONDS = 60;
/** How often the object removes expired records from the copy. */
const CLEANUP_MS = 3_600_000;

/**
 * The state after `change`, or undefined when the change is refused. `stored` says
 * whether the copy itself is there, and `complete` at which second the look for a
 * complete one began.
 */
function move(now, { open, hold, generation, ready, copied, complete, sending }, stored) {
  const current = generation === now.changes;
  const changes = now.changes + 1;
  const seconds = Math.floor(Date.now() / 1000);
  if (hold) {
    const free = now.hold
      ? current && (now.hold.ready || seconds - now.hold.since >= ABANDONED_SECONDS)
      : generation === undefined;
    const { copied: kept, copy_complete, sent } = now.hold ?? {};
    return free ? { open: false, changes, hold: { for: hold, ready: false, since: seconds, copied: kept, copy_complete, sent } } : undefined;
  }
  const held = changed => now.hold && current ? { ...now, hold: { ...now.hold, ...changed } } : undefined;
  if (complete !== undefined) {
    // A look after a restore cannot stand for the one before it.
    return now.hold && !now.hold.sent && complete - now.hold.since >= DRAIN_SECONDS ? held({ copied, copy_complete: true }) : undefined;
  }
  if (copied !== undefined) return held({ copied });
  const safe = stored && now.hold?.copy_complete;
  // Only a migration in which nobody began to restore can do without a copy.
  const sure = safe || now.hold?.for === "migration" && now.hold.copied === undefined;
  if (sending) return safe ? held({ sent: { generation, at: seconds }, ready: false }) : undefined;
  if (ready) return sure ? held({ ready: true, sent: undefined }) : undefined;
  if (now.hold) return open && current && now.hold.ready && sure ? { open, changes } : undefined;
  return generation === undefined || current ? { open, changes } : undefined;
}

/** The deletion records, `{ id: until }`, that are still in force. */
const inForce = records => Object.fromEntries(Object.entries(records).filter(([, until]) => until > Date.now() / 1000));

/** The one object that holds the gate. All it knows about any install is the copy of the deletion records. */
export class Gate {
  constructor(state) {
    this.storage = state.storage;
  }

  /** Removes the expired records from the copy. Returns how many are left. */
  clean() {
    const copy = this.storage.kv.get("copy");
    if (!copy) return 0;
    const left = inForce(copy);
    this.storage.kv.put("copy", left);
    return Object.keys(left).length;
  }

  /** The object's own clock, so an expired record goes whether or not D1, KV and the daily schedule work. */
  async alarm() {
    if (this.clean()) await this.storage.setAlarm(Date.now() + CLEANUP_MS);
  }

  async fetch(request) {
    const change = request.method === "PUT" ? await request.json() : undefined;
    // Before the copy is written, so that there is never one without an alarm.
    if (change?.records || change?.expire) await this.storage.setAlarm(Date.now() + CLEANUP_MS);
    // Nothing waits from here on, so no other request can come between reading and writing.
    const { kv } = this.storage;
    const now = kv.get("gate") ?? { open: true, changes: 0 };
    if (!change) return Response.json(now);
    if (change.expire) {
      this.clean();
      return Response.json(now);
    }
    const stored = kv.get("copy"), copy = inForce(stored ?? {});
    if (change.read) {
      return stored && change.generation === now.changes ? Response.json(copy) : new Response(null, { status: 409 });
    }
    if (change.records) {
      // Only ever added to: a later look at the database may come after the restore.
      for (const [id, until] of Object.entries(inForce(change.records))) copy[id] = Math.max(copy[id] ?? 0, until);
      change.copied = Object.keys(copy).length;
    }
    const next = move(now, change, stored !== undefined);
    if (!next) return new Response(null, { status: 409 });
    // All of it or nothing: the state never speaks of a copy that could not be written.
    this.storage.transactionSync(() => {
      kv.put("gate", next);
      if (change.records) kv.put("copy", copy);
      if (!next.hold) kv.delete("copy");
    });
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
