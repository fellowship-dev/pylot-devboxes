import { join } from "node:path";

/**
 * The AWS shared credentials and config files, as far as init's operator
 * handoff needs them: read one profile, and add one to the credentials
 * file. Other profiles, comments and layout stay byte for byte.
 *
 * The SDKs' INI parser is internal to them (and reads the disk through a
 * cache), and they ship no writer, so this module reads one section the way
 * that parser does, and only ever appends.
 */

/** The files the AWS CLI and SDKs read: AWS_SHARED_CREDENTIALS_FILE and AWS_CONFIG_FILE, else ~/.aws/. */
export function awsProfilePaths(env: Record<string, string | undefined>, home: string): { credentials: string; config: string } {
  const expand = (p: string) => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p);
  return {
    credentials: expand(env.AWS_SHARED_CREDENTIALS_FILE || join(home, ".aws", "credentials")),
    config: expand(env.AWS_CONFIG_FILE || join(home, ".aws", "config")),
  };
}

/** `[profile name]`-style headers, as the SDKs' parser matches them. */
const PREFIXED = /^([\w-]+)\s(["'])?([\w-@+.%:/]+)\2$/;
const SECTION_TYPES = new Set(["profile", "sso-session", "services"]);

/**
 * One section's keys, read as the SDKs read them: comments cut at `#` or `;`
 * (line start or after whitespace), repeated sections merged with the later
 * value winning, an empty value opening a sub-section whose indented keys
 * come back as `<sub>.<key>`. In the config file a named profile is the
 * section `profile <name>`. Undefined when the section holds no key (the
 * SDKs ignore it then too).
 */
export function iniSection(text: string | undefined, section: string): Record<string, string> | undefined {
  if (text === undefined) return undefined;
  const want = PREFIXED.exec(section);
  const target = want ? `${want[1]}.${want[3]}` : section;
  let found: Record<string, string> | undefined;
  let current: string | undefined;
  let sub: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.split(/(^|\s)[;#]/)[0]!.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const name = trimmed.slice(1, -1);
      const m = PREFIXED.exec(name);
      current = m ? (SECTION_TYPES.has(m[1]!) ? `${m[1]}.${m[3]}` : undefined) : name;
      sub = undefined;
      continue;
    }
    if (current === undefined || current !== target) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (value === "") {
      sub = key;
      continue;
    }
    if (sub && line.trimStart() === line) sub = undefined;
    (found ??= {})[sub ? `${sub}.${key}` : key] = value;
  }
  return found;
}

/** The credentials file with a new `[name]` section holding a long-term key pair, appended after everything else. */
export function appendCredentialsProfile(text: string | undefined, name: string, key: { accessKeyId: string; secretAccessKey: string }): string {
  const before = !text ? "" : text.endsWith("\n") ? `${text}\n` : `${text}\n\n`;
  return `${before}[${name}]\naws_access_key_id = ${key.accessKeyId}\naws_secret_access_key = ${key.secretAccessKey}\n`;
}
