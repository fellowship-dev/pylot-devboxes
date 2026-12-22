import { describe, expect, it } from "vitest";
import { commandLine, logChunks, outputTail, redact, REDACTED } from "./diagnosis.js";

describe("diagnosis helpers", () => {
  it("redacts known secret values (longest first) and token-shaped strings", () => {
    const text = [
      "value=abcdef123456 and abcdef123456789",
      "gh token ghp_abcdefghijklmnopqrstuvwxyz0123",
      "pat github_pat_11ABCDEFG0123456789_abcdefghijk",
      "aws AKIAABCDEFGHIJKLMNOP",
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVl",
      "url https://user:pa55word@example.com/x",
      "short abc",
    ].join("\n");
    const out = redact(text, ["abcdef123456", "abcdef123456789", "abc"]);
    expect(out).not.toMatch(/abcdef123456|ghp_|github_pat_|AKIAABCD|eyJhbGci|pa55word/);
    expect(out).toContain(`value=${REDACTED} and ${REDACTED}`);
    expect(out).toContain(`https://${REDACTED}@example.com/x`);
    expect(out).toContain("short abc"); // values under 6 characters are not treated as secrets
  });

  it("keeps the end of the output, giving stderr the larger share", () => {
    expect(outputTail({ stdout: "", stderr: "boom\n" })).toBe("boom");
    expect(outputTail({ stdout: "ok\n", stderr: "" })).toBe("ok");
    const t = outputTail({ stdout: "o".repeat(5000), stderr: "e".repeat(5000) }, 300);
    expect(t.length).toBeLessThanOrEqual(300 + "\n[stderr]\n".length + 2);
    expect(t).toMatch(/\[stderr\]\n…e+$/);
  });

  it("renders commands on one line, quoting what needs it, capped", () => {
    expect(commandLine("bash", ["-ec", "npm ci && npm run seed"])).toBe("bash -ec 'npm ci && npm run seed'");
    expect(commandLine("bash", ["/workspace/web/.devbox/start.sh"])).toBe("bash /workspace/web/.devbox/start.sh");
    expect(commandLine("bash", ["-ec", "x".repeat(500)]).length).toBe(200);
  });

  it("splits long output into log chunks, keeping the tail", () => {
    expect(logChunks("abcdef", 4, 2)).toEqual({ chunks: ["cd", "ef"], truncated: true });
    expect(logChunks("abc", 10, 2)).toEqual({ chunks: ["ab", "c"], truncated: false });
  });
});
