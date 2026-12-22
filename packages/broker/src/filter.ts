/**
 * Best-effort credential filter applied again by the broker before it stores a private bundle, whatever the
 * runtime did. The broker bundle has no runtime import of core, so these rules are a local copy of core's
 * `filterCredentials` and `looksLikeEnvDump` (capture.ts); a test pins the two to the same result on a shared corpus.
 */

/** Names whose value is a credential: the key, quoted or not, in `name=value`, `name: value` and JSON `"name":"value"`. */
const SECRET_KEY =
  "[A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|passwd|pwd|credential|private[_-]?key|access[_-]?key|auth[_-]?key)[A-Za-z0-9_.-]*|(?:[A-Za-z0-9_.-]*[_.-])?pass|auth";
const SECRET_FLAG = "password|passwd|pass|pwd|token|secret|api-?key|access-?key|auth-?token|client-?secret|private-?key";

interface CredentialRule {
  re: RegExp;
  /** The replacement for one match. */
  to: (m: string[]) => string;
}

/** Password-named fields, including the short `pw`/`pass` spellings. */
const PASSWORD_KEY = "[A-Za-z0-9_.-]*(?:passw(?:or)?d|passwd|pwd)[A-Za-z0-9_.-]*|(?:[A-Za-z0-9_.-]*[_.-])?(?:pw|pass)";
const PLACEHOLDER = /^(?:true|false|null|nil|none|no|yes|required|empty|prompt|undefined|string|unset|optional|hidden|masked|todo|n\/a)$/i;

const R = "[redacted]";
const CREDENTIAL_RULES: CredentialRule[] = [
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, to: () => R },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, to: () => R },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, to: () => R },
  { re: /\bsk-[A-Za-z0-9_-]{20,}\b/g, to: () => R },
  // GitLab personal access tokens, Google API keys (AIza + 35), Stripe live/test secret and restricted keys
  { re: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g, to: () => R },
  { re: /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, to: () => R },
  { re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, to: () => R },
  // npm and Hugging Face access tokens (a long unbroken alphanumeric body; npm_config_registry, hf_hub and the like are too short or contain underscores)
  { re: /\bnpm_[A-Za-z0-9]{30,}\b/g, to: () => R },
  { re: /\bhf_[A-Za-z0-9]{30,}\b/g, to: () => R },
  { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, to: () => R },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, to: () => R },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, to: () => R },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, to: () => R },
  // userinfo in a URL
  { re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, to: (m) => `${m[1]}${R}@` },
  // an Authorization header's credentials, and a bare `Basic <base64>` (not the word: after its first character the value has a capital, digit or base64 symbol)
  { re: /(\bauthorization["']?\s*[:=]\s*["']?)(?:basic|bearer|token|digest|negotiate)\s+[^\s"',;]+/gi, to: (m) => `${m[1]}${R}` },
  { re: /\bBasic\s+[A-Za-z0-9+/](?=[a-z]*[A-Z0-9+/=])[A-Za-z0-9+/]{7,}={0,2}/g, to: () => R },
  // a command-line flag that takes a secret: --password x, --token=x
  { re: new RegExp(`(--(?:${SECRET_FLAG})(?:=|\\s+))("[^"]*"|'[^']*'|[^\\s"']+)`, "gi"), to: (m) => `${m[1]}${R}` },
  // curl -u user:password, --user user:password
  { re: /((?:^|\s)(?:-u|--user|--proxy-user)(?:=|\s+))(?!\d+:\d+(?:\s|$))("[^"\s]*:[^"]*"|'[^'\s]*:[^']*'|[^\s:"']+:[^\s"']+)/g, to: (m) => `${m[1]}${R}` },
  // mysql -pPASSWORD (attached, as the client requires)
  { re: /(\bmysql(?:dump|admin)?\b[^\n|;&]*?\s-p)\S+/g, to: (m) => `${m[1]}${R}` },
  // .netrc: `machine h login u password p` on one line, or `login u` and `password p` on consecutive lines
  { re: /\b((?:machine[ \t]+\S+[ \t]+(?:login[ \t]+\S+[ \t]+)?|login[ \t]+\S+[ \t]+)password[ \t]+)\S+/gi, to: (m) => `${m[1]}${R}` },
  { re: /\b(login[ \t]+\S+[ \t]*\r?\n[ \t]*password[ \t]+)\S+/gi, to: (m) => `${m[1]}${R}` },
  // a secret-named field, plain or JSON-quoted: the value is replaced, the name and the quoting stay
  {
    re: new RegExp(`((["']?)\\b(${SECRET_KEY})\\2\\s*[:=]\\s*)(?:"((?:[^"\\\\\\n]|\\\\.){4,})"|'([^'\\n]{4,})'|(?!\\[redacted\\])([^\\s"',;}\\]]{8,}))`, "gi"),
    to: (m) => {
      // A count (max_tokens=4096, "inputTokens": 120000000) is not a credential.
      if (m[6] !== undefined && /^\d+$/.test(m[6]) && /tokens$/i.test(m[3]!)) return m[0]!;
      return m[4] !== undefined ? `${m[1]}"${R}"` : m[5] !== undefined ? `${m[1]}'${R}'` : `${m[1]}${R}`;
    },
  },
  // A password-named field with a short value (PASSWORD=hunter2, pw: hunter2, "pw":"abcd1234"): the main rule above wants
  // eight characters, a short unquoted value is taken here when it reads as a value rather than prose.
  {
    re: new RegExp(`((["']?)\\b(${PASSWORD_KEY})\\2\\s*([:=])\\s*)(?:"((?:[^"\\\\\\n]|\\\\.){4,})"|'([^'\\n]{4,})'|(?!\\[redacted\\])([^\\s"',;}\\]]{4,}))`, "gi"),
    to: (m) => {
      if (m[5] !== undefined) return `${m[1]}"${R}"`;
      if (m[6] !== undefined) return `${m[1]}'${R}'`;
      const value = m[7]!;
      // Prose and flags: a plain word after a colon, or a boolean/placeholder word, is not a password.
      if (PLACEHOLDER.test(value) || (m[4] === ":" && /^[A-Za-z]+$/.test(value))) return m[0]!;
      return `${m[1]}${R}`;
    },
  },
  // The same fields with their quotes JSON-escaped (a command or message that holds JSON, serialized once or more): \"password\":\"value\"
  {
    re: new RegExp(`((\\\\{1,4}["'])(?:${SECRET_KEY}|${PASSWORD_KEY})\\2\\s*[:=]\\s*\\\\{1,4}")([^"\\\\\\n]{4,})(\\\\{1,4}")`, "gi"),
    to: (m) => `${m[1]}${R}${m[4]}`,
  },
];

export function filterText(text: string): string {
  let out = text;
  for (const rule of CREDENTIAL_RULES) {
    out = out.replace(rule.re, (...args) => rule.to(args.slice(0, -2).map((x) => (typeof x === "string" ? x : undefined)) as string[]));
  }
  return out;
}

export function looksLikeEnvDump(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 4) return false;
  const assignments = lines.filter((l) => /^(?:(?:export|declare(?:\s+-[a-zA-Z]+)?)\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(l.trim()));
  if (assignments.length / lines.length < 0.7) return false;
  return assignments.length >= 6 || assignments.some((l) => /(?:key|secret|token|pass|pwd|cred|auth)/i.test(l.slice(0, l.indexOf("="))));
}

/** Every string in a JSON value, filtered; a string that is an environment dump is withheld whole. Depth is bounded by the caller's schema. */
export function filterDeep<T>(v: T, depth = 0): T {
  if (depth > 12) return (v !== null && typeof v === "object" ? "[withheld: nested too deep]" : v) as T;
  if (typeof v === "string") return (looksLikeEnvDump(v) ? "[withheld: environment dump]" : filterText(v)) as T;
  if (Array.isArray(v)) return v.map((x) => filterDeep(x, depth + 1)) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, filterDeep(x, depth + 1)])) as T;
  return v;
}
