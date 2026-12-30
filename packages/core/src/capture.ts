import { z } from "zod";
import { truncateUtf8 } from "./telemetry.js";

/**
 * Capture settings and the content boundary (docs/adr/0008-telemetry.md,
 * "Amendment 2026-10-24"). Three operator-side categories, one wire object:
 *
 * - `metadata`: named execution metadata in the operator's own CloudWatch logs. Off by default.
 * - `context`: bounded task context (request, parent request, agent responses,
 *   skill definition evidence) in the operator's own bucket. Off by default.
 * - `debug`: full tool input/output excerpts for listed tools until an expiry. Off, per boot, never implied.
 *
 * None of these is consent to send anything to the Pylot maintainers; that is
 * a separate setting (analytics.ts).
 */

/** Bounds on every captured text. Sizes are bytes of UTF-8. */
export const CAPTURE_LIMITS = {
  /** One tool/skill/recipe name. */
  nameLength: 128,
  /** The user request driving the turn. */
  requestBytes: 4_096,
  /** The previous request of the same session. */
  parentBytes: 2_048,
  /** One agent response excerpt, and how many are kept (the most recent). */
  responseBytes: 2_048,
  responses: 5,
  /** A skill description. */
  skillDescriptionBytes: 1_024,
  /** A skill file is read up to this many bytes for hashing and its front matter. */
  skillFileBytes: 65_536,
  /** One debug input or output excerpt, and how many debug entries one turn keeps. */
  debugBytes: 4_096,
  debugEntries: 50,
  /** A whole context bundle; over this it is not submitted. */
  bundleBytes: 98_304,
  /** Child-agent output excerpts kept per turn, and their size. */
  childOutputs: 5,
  childOutputBytes: 2_048,
} as const;

export const DEBUG_MAX_HOURS = 24;

/** A stack namespace: what log group names (`/aws/lambda-microvms/<namespace>-<recipe>`) and resources are prefixed with. */
export const NAMESPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

export const CaptureSettingsSchema = z
  .object({
    v: z.literal(1),
    metadata: z.boolean(),
    context: z.boolean(),
    debug: z.object({ tools: z.array(z.string().max(CAPTURE_LIMITS.nameLength)).min(1).max(32), until: z.string().datetime() }).strict().optional(),
    /**
     * Extra directories whose children are skills (`<root>/<name>/SKILL.md`), absolute or relative to each
     * repository: for a repository that vendors its skills (e.g. `skills`). The standard roots (`.claude/skills`,
     * `.agents/skills`, `.codex/skills` in each repository and the agent home, and plugin directories) always apply.
     */
    skillRoots: z.array(z.string().min(1).max(200).refine((r) => !r.split("/").includes(".."), "no .. segments")).max(16).optional(),
    /** The AWS region the devbox runs in, as the operator's CLI knows it. */
    region: z.string().regex(/^[a-z0-9-]{3,32}$/).optional(),
    /** The stack namespace, written on every trace event so an export can tell this stack from one whose namespace starts with it. */
    namespace: z.string().regex(NAMESPACE_PATTERN).optional(),
  })
  .strict();
export type CaptureSettings = z.infer<typeof CaptureSettingsSchema>;

/** Whether debug capture applies to `tool` at `now`: listed, and before its expiry. */
export function debugCaptures(debug: CaptureSettings["debug"], tool: string, now: Date): boolean {
  if (!debug) return false;
  return debug.tools.includes(tool) && now.getTime() < Date.parse(debug.until);
}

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

/**
 * Best-effort credential filter, applied before anything is stored or
 * exported. It removes well-known token shapes, private key blocks, URL
 * userinfo, Authorization credentials, secret-named fields (plain or
 * JSON-quoted, `DB_PASS=`, `"password":"…"`), secret-taking command-line flags
 * (`--password x`, `curl -u user:pw`, `mysql -pPW`) and .netrc passwords. It
 * cannot recognise confidential prose or an opaque value with no name; the
 * runtime removes its own exact secret values separately. Task text can still
 * contain confidential data.
 */
export function filterCredentials(text: string): { text: string; redactions: number } {
  let redactions = 0;
  let out = text;
  for (const rule of CREDENTIAL_RULES) {
    out = out.replace(rule.re, (...args) => {
      const m = args.slice(0, -2).map((x) => (typeof x === "string" ? x : undefined)) as string[];
      const to = rule.to(m);
      if (to !== m[0]) redactions++;
      return to;
    });
  }
  return { text: out, redactions };
}

export type ExcerptAvailability = "present" | "missing" | "withheld";

export interface Excerpt {
  availability: ExcerptAvailability;
  text?: string;
  /** Bytes of the original text (before filtering and bounding). */
  bytes: number;
  truncated: boolean;
  redacted: boolean;
}

/**
 * Many `NAME=value` lines in a row is an environment dump (`env`, `printenv`, `export -p`, `declare -x`, a .env
 * file). Six lines, or four when one is named like a secret, are enough: a dump is withheld whole, never filtered
 * line by line, because the values that matter are the ones no pattern recognises.
 */
export function looksLikeEnvDump(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 4) return false;
  const assignments = lines.filter((l) => /^(?:(?:export|declare(?:\s+-[a-zA-Z]+)?)\s+)?[A-Za-z_][A-Za-z0-9_]*=/.test(l.trim()));
  if (assignments.length / lines.length < 0.7) return false;
  return assignments.length >= 6 || assignments.some((l) => /(?:key|secret|token|pass|pwd|cred|auth)/i.test(l.slice(0, l.indexOf("="))));
}

const CREDENTIAL_PATHS =
  /(?:\.aws\/(?:credentials|config|sso)|\.netrc|_netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker\/config\.json|\.ssh\/|\bid_(?:rsa|dsa|ecdsa|ed25519)\b|\.kube\/config|\.config\/(?:gh|gcloud|git\/credentials)|\.claude\/\.credentials\.json|\.codex\/auth\.json|\bauth\.json\b|\.gnupg|\.pem\b|\.p12\b|\.pfx\b|(?:^|[\s/="'])\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[\s"'|;&<>)])|\bcredentials?\.(?:json|ya?ml|txt|ini)\b|\bsecrets?\.(?:json|ya?ml|env|txt)\b|\/proc\/(?:self|\d+)\/environ)/i;
const CREDENTIAL_COMMANDS =
  /(?:^|[;&|(]\s*|\bsudo\s+|\bxargs\s+)(?:printenv|env|export\s+-p|declare\s+-[a-zA-Z]*[xp][a-zA-Z]*|set)(?=\s*(?:$|[|;&>)]))|\baws\s+(?:configure\s+(?:get|export-credentials)|sts\s+(?:get-session-token|assume-role)|secretsmanager\s+get-secret-value|ssm\s+get-parameters?\b[^\n|;&]*--with-decryption)|\bgh\s+auth\s+(?:token|status\s+(?:-t|--show-token))|\bgcloud\s+auth\s+(?:print-access-token|print-identity-token|application-default\s+print-access-token)|\bsecurity\s+find-(?:generic|internet)-password|\bkubectl\s+(?:get|describe)\s+secrets?\b|\bvault\s+(?:read|kv\s+get)\b|\bgit\s+credential\s+fill\b/i;

/**
 * Whether a tool input (a command, or a path argument) reads a credential store or dumps the environment, so its
 * output is a credential store's contents. Conservative on purpose: such output is withheld, not filtered. Matches
 * the text of the input only; it never inspects output.
 */
export function readsCredentialStore(input: string | undefined): boolean {
  if (typeof input !== "string" || input.length === 0) return false;
  const text = input.length > 8_192 ? input.slice(0, 8_192) : input;
  return CREDENTIAL_PATHS.test(text) || CREDENTIAL_COMMANDS.test(text);
}

/**
 * A bounded, filtered excerpt of `text`. Truncation and redaction are flagged
 * so downstream analysis can abstain. An environment dump is withheld whole.
 */
export function boundedExcerpt(text: string | undefined, maxBytes: number, opts: { withhold?: boolean } = {}): Excerpt {
  if (text === undefined) return { availability: "missing", bytes: 0, truncated: false, redacted: false };
  const bytes = Buffer.byteLength(text);
  if (opts.withhold || looksLikeEnvDump(text)) return { availability: "withheld", bytes, truncated: false, redacted: true };
  const filtered = filterCredentials(text);
  const bounded = truncateUtf8(filtered.text, maxBytes);
  return { availability: "present", text: bounded, bytes, truncated: bounded.length < filtered.text.length, redacted: filtered.redactions > 0 };
}

/**
 * A name that is safe to record verbatim in the operator's private metadata:
 * an ordinary tool, skill or recipe name. Credential-shaped values, paths,
 * URLs, control characters and oversized strings are not names.
 */
export function safeName(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0 || name.length > CAPTURE_LIMITS.nameLength) return undefined;
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.:@+-]*$/.test(name)) return undefined;
  if (filterCredentials(name).redactions > 0) return undefined;
  // Long unbroken high-entropy-looking strings are tokens, not names.
  if (/^[A-Za-z0-9_-]{40,}$/.test(name) && /\d/.test(name) && /[A-Za-z]/.test(name)) return undefined;
  return name;
}
