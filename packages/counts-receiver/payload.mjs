// The one body that POST /v1/day accepts, and how it is stored.

export const SCHEMA = 3;
export const BOOLEANS = ["create_attempted", "ready", "useful_command", "useful_turn", "artifact", "cleanup"];
const USEFUL = ["useful_command", "useful_turn", "artifact"];
export const ENUMS = {
  start: ["enrollment", "reset", "rotation"],
  install: ["new_profile", "existing_profile", "unknown"],
  route: ["cloudflare", "aws", "local", "mixed", "unknown"],
  surface: ["cli", "mcp", "both"],
  fail_stage: ["none", "setup", "auth", "quota", "create", "boot", "ready_timeout", "command", "turn", "artifact", "cleanup", "unknown"],
  // These two are ordered: a later value includes the earlier ones.
  mcp_ops: ["0", "1", "2_5", "6_20", "21_plus"],
  ttfu: ["none", "le2m", "le5m", "le15m", "le1h", "le1d", "gt1d"],
};
const KEYS = ["v", "id", "day", ...Object.keys(ENUMS), ...BOOLEANS];

const ROUTE_BITS = { unknown: 0, cloudflare: 1, aws: 2, local: 4, mixed: 7 };
const SURFACE_BITS = { cli: 1, mcp: 2, both: 3 };
export const routeName = bits => Object.keys(ROUTE_BITS).find(name => ROUTE_BITS[name] === bits) ?? "mixed";
export const surfaceName = bits => Object.keys(SURFACE_BITS).find(name => SURFACE_BITS[name] === bits) ?? "both";

/** The UTC day `offset` days from now, as YYYY-MM-DD. */
export const utcDay = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
/** True when `value` is an object with exactly these keys. */
export const hasExactly = (value, keys) =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export const isHex = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);

/**
 * What Pylot itself keeps true in every report: a useful result needs a devbox
 * that was ready, and the time to the first one is reported with it. Rows stored
 * before this rule may not keep it, so the readout does not rely on it.
 */
function consistent(body) {
  const useful = USEFUL.some(key => body[key]);
  return useful ? body.ready : body.ttfu === "none";
}

export function validDay(body) {
  return hasExactly(body, KEYS) &&
    body.v === SCHEMA &&
    isHex(body.id, 32) &&
    (body.day === utcDay() || body.day === utcDay(-1)) &&
    Object.entries(ENUMS).every(([key, values]) => values.includes(body[key])) &&
    BOOLEANS.every(key => typeof body[key] === "boolean") &&
    consistent(body);
}

/** The stored columns of a valid body, in storage form. */
export const toRow = body => ({
  id: body.id, day: body.day, start: body.start, install: body.install,
  route: ROUTE_BITS[body.route], surface: SURFACE_BITS[body.surface],
  ...Object.fromEntries(BOOLEANS.map(key => [key, Number(body[key])])),
  fail_stage: body.fail_stage,
  mcp_ops: ENUMS.mcp_ops.indexOf(body.mcp_ops), ttfu: ENUMS.ttfu.indexOf(body.ttfu),
});

/** SHA-256 of a string, as 32 bytes. */
export const sha256 = text => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

/** The public identifier of a client's secret, which is hashed as its 64 hex characters. */
export async function idOf(secret) {
  const digest = new Uint8Array(await sha256("pylot-counts-id:" + secret));
  return Array.from(digest.subarray(0, 16), byte => byte.toString(16).padStart(2, "0")).join("");
}
