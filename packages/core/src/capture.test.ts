import { describe, expect, it } from "vitest";
import { boundedExcerpt, CAPTURE_LIMITS, debugCaptures, filterCredentials, looksLikeEnvDump, readsCredentialStore, safeName } from "./capture.js";

/** Credential forms the filter must remove (the secret part is the second item), and text it must leave alone. Shared with the broker's copy. */
export const CREDENTIAL_CORPUS: [string, string][] = [
  ['{"accessToken":"abc123def456ghi789"}', "abc123def456ghi789"],
  ['{"password":"hunter2x"}', "hunter2x"],
  ['{ "db_pass" : "s3cr3t pass!!" }', "s3cr3t pass"],
  ["curl --password hunter22 https://x.example", "hunter22"],
  ["tool --token=abcdefgh1234", "abcdefgh1234"],
  ["DB_PASS=hunter2hunter2", "hunter2hunter2"],
  ["PGPASSWORD=abcdef12 psql -h db", "abcdef12"],
  ["curl -u admin:s3cretpw https://x.example", "s3cretpw"],
  ['curl --user "admin:pw with space" x', "pw with space"],
  ["Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA"],
  ['-H "Authorization: Bearer abc.def"', "abc.def"],
  ["header was Basic dXNlcjpwYXNz here", "dXNlcjpwYXNz"],
  ["machine example.com login bob password hunter22", "hunter22"],
  ["login bob\npassword hunter22", "hunter22"],
  ["//registry.example/:_authToken=abcd1234efgh", "abcd1234efgh"],
  ['{"auths":{"r.example":{"auth":"dXNlcjpwYXNz"}}}', "dXNlcjpwYXNz"],
  ["mysql -u root -pSecret123 db", "Secret123"],
  ["password=12345678", "12345678"],
  ["token: 12345678", "12345678"],
  // short and abbreviated password fields, and bare vendor tokens (synthetic canaries)
  ["PASSWORD=hunter2", "hunter2"],
  ["password: hunter2", "hunter2"],
  ["pw: hunter2", "hunter2"],
  ["pw=canary7x", "canary7x"],
  ['{"pw":"canary7x"}', "canary7x"],
  ["DB_PW=canary7x", "canary7x"],
  ["token glpat-AbCdEfGhIjKlMnOpQrSt1234", "glpat-AbCdEfGhIjKlMnOpQrSt1234"],
  ["key AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"],
  ["pay sk_live_AbCdEfGhIjKlMnOp1234", "sk_live_AbCdEfGhIjKlMnOp1234"],
  ["pay rk_test_AbCdEfGhIjKlMnOp1234", "rk_test_AbCdEfGhIjKlMnOp1234"],
  // JSON-escaped (a command holding JSON, then serialized once or twice)
  ["echo \"{\\\"password\\\":\\\"hunter2hunter2\\\"}\"", "hunter2hunter2"],
  ["{\"command\":\"echo \\\"{\\\\\\\"token\\\\\\\":\\\\\\\"abcd1234efgh\\\\\\\"}\\\"\"}", "abcd1234efgh"],
  ["{\\\"pw\\\":\\\"canary7x\\\",\\\"user\\\":\\\"bob\\\"}", "canary7x"],
  ["{\\\\\\\"api_key\\\\\\\":\\\\\\\"Zm9vYmFyYmF6cXV4\\\\\\\"}", "Zm9vYmFyYmF6cXV4"],
  ["publish with npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 now", "npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
  ["login hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 now", "hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
];
export const BENIGN_CORPUS = ["max_tokens=4096", '{"inputTokens": 123456789}', "git push -u origin main", "docker run -u 1000:1000 img", "password reset flow", "Basic authentication is used", "the author: Bob", "plain words only", "pass: true", "pw: none", "password=false", "PASSWORD_FIELD=", "glpat is a prefix", "AIza is a prefix", "sk_live_ keys are secret", "the pw: key", 'echo "{\\"name\\":\\"alice\\",\\"note\\":\\"password reset\\"}"', '{"command":"echo \\"{\\\\\\"status\\\\\\":\\\\\\"ok\\\\\\"}\\""}', 'say \\"hello\\" to the author', "npm_config_registry=https://r.example", "export HF_HOME=/cache; from hf_hub import x", "npm_ and hf_ are prefixes", "hf_hub_download", "npm_package_version"];

/** Synthetic credential-shaped fixtures; none is a real secret. */
const FIXTURES = {
  github: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  anthropic: "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
  aws: "AKIAABCDEFGHIJKLMNOP",
  slack: "xoxb-1234567890-abcdefghijkl",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ",
  bearer: "Bearer abcdefghijklmnopqrstuvwxyz012345",
  url: "https://user:hunter2hunter2@example.com/path",
  assign: "api_key=Zm9vYmFyYmF6cXV4MTIzNDU2",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu\n-----END RSA PRIVATE KEY-----",
};

describe("filterCredentials", () => {
  /** The part of each fixture that must not survive filtering. */
  const SECRET_PART: Record<string, string> = { url: "hunter2hunter2", assign: "Zm9vYmFyYmF6cXV4MTIzNDU2", bearer: "abcdefghijklmnopqrstuvwxyz012345", pem: "MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu" };

  it.each(Object.entries(FIXTURES))("removes a %s-shaped value", (name, value) => {
    const { text, redactions } = filterCredentials(`before ${value} after`);
    expect(redactions).toBeGreaterThan(0);
    expect(text).not.toContain(SECRET_PART[name] ?? value);
    expect(text).toContain("before");
    expect(text).toContain("after");
  });

  it.each(CREDENTIAL_CORPUS)("removes the credential in %s", (input, secret) => {
    const { text, redactions } = filterCredentials(`before ${input} after`);
    expect(redactions).toBeGreaterThan(0);
    expect(text).not.toContain(secret);
    expect(text).toContain("before");
    expect(text).toContain("after");
  });

  it.each(BENIGN_CORPUS)("does not touch %s", (input) => {
    expect(filterCredentials(input)).toEqual({ text: input, redactions: 0 });
  });

  it("keeps the shape of a JSON field: the name and the quoting stay, the value goes", () => {
    expect(filterCredentials('{"password":"hunter2x","user":"bob"}').text).toBe('{"password":"[redacted]","user":"bob"}');
    expect(filterCredentials("api_key=Zm9vYmFyYmF6cXV4MTIzNDU2").text).toBe("api_key=[redacted]");
  });

  it("is idempotent", () => {
    for (const [input] of CREDENTIAL_CORPUS) {
      const once = filterCredentials(input).text;
      expect(filterCredentials(once)).toEqual({ text: once, redactions: 0 });
    }
  });

  it("leaves ordinary prose alone and reports zero redactions", () => {
    expect(filterCredentials("please refactor the billing module and add tests")).toEqual({ text: "please refactor the billing module and add tests", redactions: 0 });
  });
});

describe("boundedExcerpt", () => {
  it("marks truncation, never splits a character and counts the original bytes", () => {
    const ex = boundedExcerpt("é".repeat(100), 11);
    expect(ex).toMatchObject({ availability: "present", truncated: true, redacted: false, bytes: 200 });
    expect(Buffer.byteLength(ex.text!)).toBeLessThanOrEqual(11);
  });

  it("filters credentials before bounding and flags the redaction", () => {
    const ex = boundedExcerpt(`deploy with ${FIXTURES.github} now`, 512);
    expect(ex.text).not.toContain(FIXTURES.github);
    expect(ex.redacted).toBe(true);
  });

  it("reports missing input as unavailable, not as an empty string", () => {
    expect(boundedExcerpt(undefined, 100)).toEqual({ availability: "missing", bytes: 0, truncated: false, redacted: false });
  });

  it("withholds an environment dump entirely", () => {
    const dump = Array.from({ length: 12 }, (_, i) => `VAR_${i}=value${i}`).join("\n");
    const ex = boundedExcerpt(dump, 4096);
    expect(ex.availability).toBe("withheld");
    expect(ex.text).toBeUndefined();
    expect(ex.redacted).toBe(true);
  });
});

describe("environment dumps and credential stores", () => {
  it("recognises an environment dump from case-insensitive names, or four lines with a secret-named one", () => {
    expect(looksLikeEnvDump(["HOME=/home/dev", "PATH=/usr/bin", "LANG=C", "API_TOKEN=opaque-value-1"].join("\n"))).toBe(true);
    expect(looksLikeEnvDump(["export db_host=db", "export db_pass=opaque", "declare -x user=dev", "export region=r"].join("\n"))).toBe(true);
    expect(looksLikeEnvDump(["HOME=/home/dev", "PATH=/usr/bin", "LANG=C", "SHELL=/bin/sh"].join("\n"))).toBe(false);
    expect(looksLikeEnvDump("one=1\ntwo words\nthree")).toBe(false);
    expect(boundedExcerpt(["a_key=opaque-1", "b=2", "c=3", "d=4"].join("\n"), 4096).availability).toBe("withheld");
  });

  it("withholds output on request without reading it", () => {
    const ex = boundedExcerpt("[default]\naws_secret_access_key = opaque", 4096, { withhold: true });
    expect(ex).toMatchObject({ availability: "withheld", redacted: true });
    expect(ex.text).toBeUndefined();
  });

  it.each([
    "cat ~/.aws/credentials",
    "cat /home/dev/.netrc",
    "less .npmrc",
    "env",
    "printenv | sort",
    "cd x && env | grep KEY",
    "export -p",
    "declare -x",
    "aws configure get aws_secret_access_key",
    "aws secretsmanager get-secret-value --secret-id s",
    "gh auth token",
    "cat /proc/self/environ",
    "cat ~/.docker/config.json",
    "cat .env",
    "cat .env.production",
    "cat ~/.ssh/id_ed25519",
    "cat ~/.codex/auth.json",
    "kubectl get secret app -o yaml",
  ])("treats %s as reading a credential store", (cmd) => {
    expect(readsCredentialStore(cmd)).toBe(true);
  });

  it.each(["ls -la", "git status", "cat README.md", "npm run build", "echo environment", "cat src/environment.ts", "cat .envrc.md", "sed -n 1,5p docs/credentials-guide.md", "set -e"])("does not treat %s as one", (cmd) => {
    expect(readsCredentialStore(cmd)).toBe(false);
  });
});

describe("safeName", () => {
  it("keeps ordinary operator-chosen names verbatim", () => {
    expect(safeName("acme-billing-review")).toBe("acme-billing-review");
    expect(safeName("mcp__crm__lookup_contact")).toBe("mcp__crm__lookup_contact");
    expect(safeName("plugin:skill")).toBe("plugin:skill");
  });

  it("rejects credential-shaped, path-like, control-character and oversized names", () => {
    expect(safeName(FIXTURES.github)).toBeUndefined();
    expect(safeName(FIXTURES.url)).toBeUndefined();
    expect(safeName("/home/user/secret.ts")).toBeUndefined();
    expect(safeName("bad\nname")).toBeUndefined();
    expect(safeName("x".repeat(CAPTURE_LIMITS.nameLength + 1))).toBeUndefined();
    expect(safeName(42)).toBeUndefined();
  });
});

describe("debugCaptures", () => {
  const now = new Date("2026-10-01T10:00:00Z");
  it("applies only to listed tools before the expiry", () => {
    const debug = { tools: ["Bash"], until: "2026-10-01T11:00:00Z" };
    expect(debugCaptures(debug, "Bash", now)).toBe(true);
    expect(debugCaptures(debug, "Read", now)).toBe(false);
    expect(debugCaptures(debug, "Bash", new Date("2026-10-01T11:00:01Z"))).toBe(false);
    expect(debugCaptures(undefined, "Bash", now)).toBe(false);
  });
});
