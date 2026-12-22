import { describe, expect, it, vi } from "vitest";
import { parseCredentialInput, repoFromPath, runCredentialHelper } from "./git-credential-helper.js";

const T0 = Date.parse("2026-10-11T12:00:00Z");
const PROXY = "http://127.0.0.1:47000";
const cred = { username: "x-access-token" as const, token: "fake-installation-token", expiresAt: new Date(T0 + 3_600_000).toISOString(), repos: ["acme/web"] };
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });

describe("git credential helper (legacy github: helper)", () => {
  it("parses git's key=value input", () => {
    expect(parseCredentialInput("protocol=https\nhost=github.com\npath=acme/web.git\n\n")).toEqual({
      protocol: "https",
      host: "github.com",
      path: "acme/web.git",
    });
  });

  it("derives owner/name from git's path", () => {
    expect(repoFromPath("acme/web.git")).toBe("acme/web");
    expect(repoFromPath("acme/web")).toBe("acme/web");
    expect(repoFromPath("/acme/web.git/")).toBe("acme/web");
    expect(repoFromPath(undefined)).toBeUndefined();
    expect(repoFromPath("acme")).toBeUndefined();
  });

  it("asks the runtime's credential proxy (no session token) for the repo's token", async () => {
    const fetch = vi.fn(async () => ok(cred));
    const out = await runCredentialHelper("get", "protocol=https\nhost=github.com\npath=acme/web.git\n", { proxyUrl: `${PROXY}/`, fetch });
    expect(out).toBe(`username=x-access-token\npassword=fake-installation-token\npassword_expiry_utc=${(T0 + 3_600_000) / 1000}\n`);
    expect(fetch).toHaveBeenCalledWith(`${PROXY}/git-credential`, expect.objectContaining({ method: "POST", body: JSON.stringify({ repo: "acme/web" }) }));
    const init = (fetch.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1];
    expect(init.headers).not.toHaveProperty("authorization");
  });

  it("refuses a request without a path or without a proxy URL", async () => {
    const noPath = await runCredentialHelper("get", "protocol=https\nhost=github.com\n", { proxyUrl: PROXY, fetch: vi.fn() }).catch((e: Error) => e);
    expect((noPath as Error).message).toMatch(/credential\.useHttpPath/);
    const noProxy = await runCredentialHelper("get", "host=github.com\npath=a/b\n", { proxyUrl: undefined, fetch: vi.fn() }).catch((e: Error) => e);
    expect((noProxy as Error).message).toMatch(/DEVBOX_PROXY_URL/);
  });

  it("ignores other hosts, non-https protocols, store and erase", async () => {
    const fetch = vi.fn();
    expect(await runCredentialHelper("get", "protocol=https\nhost=gitlab.com\npath=a/b\n", { proxyUrl: PROXY, fetch })).toBe("");
    expect(await runCredentialHelper("get", "protocol=http\nhost=github.com\npath=a/b\n", { proxyUrl: PROXY, fetch })).toBe("");
    expect(await runCredentialHelper("store", "host=github.com\npath=acme/web\npassword=x\n", { proxyUrl: PROXY, fetch })).toBe("");
    expect(await runCredentialHelper("erase", "host=github.com\npath=acme/web\n", { proxyUrl: PROXY, fetch })).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces proxy refusals by status only", async () => {
    const fetch = vi.fn(async () => ({ ...ok({}), ok: false, status: 403 }));
    const err = await runCredentialHelper("get", "host=github.com\npath=other/x\n", { proxyUrl: PROXY, fetch }).catch((e: Error) => e);
    expect((err as Error).message).toBe("credential proxy returned HTTP 403 for other/x");
  });
});
