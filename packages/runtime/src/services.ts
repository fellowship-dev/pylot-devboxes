/**
 * Recipe services → start commands. Recipes name services ("postgres",
 * "redis"); the image must already contain the binaries (via the recipe's
 * `dockerfile` lines). Each command runs through `sh -c` with the recipe's
 * secrets in the environment and must return once the service accepts work.
 * Commands are idempotent so a resume or re-run never double-starts.
 *
 * Extend by passing your own table to the supervisor (`services` option);
 * entries there override these defaults by name.
 */
export interface ServiceDefinition {
  /** Shell command run with `sh -c`. Must exit 0 once the service is up. */
  start: string;
  timeoutMs?: number;
}

export type ServiceTable = Record<string, ServiceDefinition>;

/** Role created for the agent user so apps and hooks (which run as it) can use the default socket. */
export const POSTGRES_AGENT_ROLE = "devbox";

/**
 * Distro-aware and idempotent:
 * - Debian/Ubuntu (`pg_ctlcluster` present): start every cluster `pg_lsclusters`
 *   lists that is not already running (e.g. `/etc/postgresql/15/main`).
 * - Otherwise `pg_ctl -D ${PGDATA:-/var/lib/pgsql/data}` (Amazon Linux layout),
 *   via `runuser -u postgres` when root.
 * Then, as root, make sure a superuser role for the agent user exists.
 */
const POSTGRES: ServiceDefinition = {
  start: [
    "set -e",
    "AS=; [ \"$(id -u)\" = 0 ] && AS=\"runuser -u postgres --\"",
    "if command -v pg_ctlcluster >/dev/null 2>&1; then",
    "  CLUSTERS=$(pg_lsclusters --no-header | awk 'NF {print $1\" \"$2}')",
    "  [ -n \"$CLUSTERS\" ] || { echo 'no postgres cluster found (pg_lsclusters)' >&2; exit 1; }",
    "  echo \"$CLUSTERS\" | while read -r V N; do pg_ctlcluster \"$V\" \"$N\" status >/dev/null 2>&1 || pg_ctlcluster \"$V\" \"$N\" start; done",
    "else",
    "  D=\"${PGDATA:-/var/lib/pgsql/data}\"",
    "  $AS pg_ctl -D \"$D\" status >/dev/null 2>&1 || $AS pg_ctl -D \"$D\" -l /tmp/postgresql.log -w start",
    "fi",
    `if [ -n "$AS" ] && id -u ${POSTGRES_AGENT_ROLE} >/dev/null 2>&1; then`,
    `  $AS psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = '${POSTGRES_AGENT_ROLE}'" | grep -q 1 || $AS createuser --superuser ${POSTGRES_AGENT_ROLE}`,
    "fi",
  ].join("\n"),
  timeoutMs: 60_000,
};

export const DEFAULT_SERVICES: ServiceTable = {
  postgres: POSTGRES,
  postgresql: POSTGRES,
  redis: {
    start: "redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes",
    timeoutMs: 30_000,
  },
};
