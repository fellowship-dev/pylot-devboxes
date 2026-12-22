import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SERVICES } from "./services.js";

/**
 * Runs the real postgres start command under `sh` against stub binaries that
 * log their arguments, so the distro branches and idempotence are exercised
 * without a database.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

interface Opts {
  debian: boolean;
  root?: boolean;
  running?: boolean;
  roleExists?: boolean;
  clusters?: string;
}

function runPostgres(o: Opts): { code: number; log: string[] } {
  dir = mkdtempSync(join(tmpdir(), "pg-stubs-"));
  const log = join(dir, "log");
  writeFileSync(log, "");
  const stub = (name: string, body: string) => {
    const p = join(dir!, name);
    writeFileSync(p, `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
    chmodSync(p, 0o755);
  };
  const running = o.running ? "exit 0" : "exit 3";
  stub("id", `[ "$1" = -u ] && [ -z "$2" ] && { echo ${o.root === false ? 1000 : 0}; exit 0; }; [ "$2" = devbox ] && { echo 1000; exit 0; }; exit 1`);
  stub("runuser", 'shift 3; exec "$@"');
  stub("psql", o.roleExists ? "echo 1" : "exit 0");
  stub("createuser", "exit 0");
  if (o.debian) {
    stub("pg_lsclusters", `printf '%s\\n' "${o.clusters ?? "15 main 5432 down postgres /var/lib/postgresql/15/main /var/log/postgresql/postgresql-15-main.log"}"`);
    stub("pg_ctlcluster", `[ "$3" = status ] && ${running}; exit 0`);
  }
  stub("pg_ctl", `[ "$3" = status ] && ${running}; exit 0`);
  let code = 0;
  try {
    // Isolated PATH: only our stubs plus the two real tools the script needs, so a
    // host with real Postgres tooling (e.g. CI runners) can't change the branch taken.
    for (const tool of ["awk", "grep"]) {
      const real = execFileSync("/bin/sh", ["-c", `command -v ${tool}`]).toString().trim();
      if (!existsSync(join(dir, tool))) symlinkSync(real, join(dir, tool));
    }
    execFileSync("/bin/sh", ["-c", DEFAULT_SERVICES.postgres!.start], { env: { PATH: dir }, stdio: "pipe" });
  } catch (err) {
    code = (err as { status: number }).status;
  }
  return { code, log: readFileSync(log, "utf8").trim().split("\n").filter((l) => l && !l.startsWith("id ")) };
}

describe("postgres service", () => {
  it("Debian: starts the cluster pg_lsclusters lists, then creates the devbox superuser as postgres", () => {
    const { code, log } = runPostgres({ debian: true });
    expect(code).toBe(0);
    expect(log).toEqual([
      "pg_lsclusters --no-header",
      "pg_ctlcluster 15 main status",
      "pg_ctlcluster 15 main start",
      "runuser -u postgres -- psql -tAc SELECT 1 FROM pg_roles WHERE rolname = 'devbox'",
      "psql -tAc SELECT 1 FROM pg_roles WHERE rolname = 'devbox'",
      "runuser -u postgres -- createuser --superuser devbox",
      "createuser --superuser devbox",
    ]);
  });

  it("Debian: idempotent when the cluster runs and the role exists", () => {
    const { code, log } = runPostgres({ debian: true, running: true, roleExists: true });
    expect(code).toBe(0);
    expect(log.some((l) => l.endsWith(" start"))).toBe(false);
    expect(log.some((l) => l.includes("createuser"))).toBe(false);
  });

  it("Debian: fails when there is no cluster", () => {
    expect(runPostgres({ debian: true, clusters: "" }).code).not.toBe(0);
  });

  it("Amazon Linux: pg_ctl on the default PGDATA via runuser when root", () => {
    const { code, log } = runPostgres({ debian: false });
    expect(code).toBe(0);
    expect(log).toContain("runuser -u postgres -- pg_ctl -D /var/lib/pgsql/data -l /tmp/postgresql.log -w start");
    expect(log).toContain("runuser -u postgres -- createuser --superuser devbox");
  });

  it("not root: pg_ctl directly and no role management", () => {
    const { code, log } = runPostgres({ debian: false, root: false });
    expect(code).toBe(0);
    expect(log).toEqual(["pg_ctl -D /var/lib/pgsql/data status", "pg_ctl -D /var/lib/pgsql/data -l /tmp/postgresql.log -w start"]);
  });
});
