import { DatabaseSync } from "node:sqlite";

// Test stand-in for a SQLite-backed Durable Object's storage. A transaction
// that throws rolls back the SQL and the key-value writes together.
export function sqlFacade(db, hook = () => {}) {
  const result = rows => ({ toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() });
  return {
    exec(query, ...args) {
      hook(query, args);
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) return result(statement.all(...args));
      statement.run(...args);
      return result([]);
    },
  };
}

// `snapshot` captures the key-value state, `restore` puts it back.
export function savepoints(db, snapshot = () => {}, restore = () => {}) {
  let depth = 0;
  const begin = () => {
    const name = "sp" + depth++;
    db.exec("SAVEPOINT " + name);
    return { name, saved: snapshot() };
  };
  const end = ({ name, saved }, ok) => {
    depth--;
    if (!ok) { db.exec("ROLLBACK TO " + name); restore(saved); }
    db.exec("RELEASE " + name);
  };
  return {
    sync(fn) {
      const mark = begin();
      let ok = false;
      try {
        const result = fn();
        if (typeof result?.then === "function") throw new Error("transactionSync callback must not be async");
        ok = true;
        return result;
      } finally { end(mark, ok); }
    },
    async async(fn) {
      const mark = begin();
      let ok = false;
      try {
        const result = await fn();
        ok = true;
        return result;
      } finally { end(mark, ok); }
    },
  };
}

export function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  const data = new Map();
  const storage = { db, data, failSql: null };
  const marks = savepoints(db, () => structuredClone(data), saved => {
    data.clear();
    for (const [key, value] of saved) data.set(key, value);
  });
  const kv = {
    get: key => structuredClone(data.get(key)),
    put: (key, value) => { data.set(key, structuredClone(value)); },
    delete: key => data.delete(key),
  };
  let tail = Promise.resolve();
  Object.assign(storage, {
    sql: sqlFacade(db, (query, args) => storage.failSql?.(query, args)),
    kv,
    transactionSync: marks.sync,
    get: async key => kv.get(key),
    put: async (key, value) => kv.put(key, value),
    delete: async key => kv.delete(key),
    setAlarm() {}, deleteAlarm() {},
    transaction(fn) {
      const run = tail.then(() => marks.async(() => fn({
        get: async key => kv.get(key), put: async (key, value) => kv.put(key, value),
        delete: async key => kv.delete(key), setAlarm() {},
      })));
      tail = run.catch(() => {});
      return run;
    },
  });
  return storage;
}
