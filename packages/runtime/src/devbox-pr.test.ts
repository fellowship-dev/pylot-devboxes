import { describe, expect, it, vi } from "vitest";
import { parsePrArgs, PrUsageError, runPrCli } from "./devbox-pr.js";
import { PROXY_URL, TOKEN } from "./test-support/fakes.js";

const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0) });

function setup(fetchImpl = vi.fn(async (_url: string, _init: { body?: unknown; headers?: Record<string, string> }) => reply(200, { number: 9, url: "https://github.com/acme/web/pull/9" })), over: { proxyUrl?: string; files?: Record<string, string> } = { proxyUrl: `${PROXY_URL}/` }) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    ...(over.proxyUrl ? { proxyUrl: over.proxyUrl } : {}),
    home: "/home/devbox",
    readFile: async (p: string) => {
      const f = over.files?.[p];
      if (f === undefined) throw new Error("ENOENT");
      return f;
    },
    fetch: fetchImpl,
    readBody: async (f: string) => `body from ${f}`,
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };
  return { fetch: fetchImpl, run: (...a: string[]) => runPrCli(a, deps), out: () => out.join(""), err: () => err.join("") };
}

describe("devbox-pr argument parsing", () => {
  it("parses create with all options, both --flag value and --flag=value", () => {
    expect(parsePrArgs(["create", "--repo", "acme/web", "--head=refs/heads/feat/x", "--title", "Add x", "--base", "main", "--body-file", "pr.md", "--draft"])).toEqual({
      repo: "acme/web",
      head: "feat/x",
      title: "Add x",
      base: "main",
      bodyFile: "pr.md",
      draft: true,
    });
    expect(parsePrArgs(["create", "--repo", "a/b", "--head", "h", "--title", "t"])).toEqual({ repo: "a/b", head: "h", title: "t", draft: false });
  });

  it("asks for help or rejects bad input", () => {
    expect(parsePrArgs([])).toBe("help");
    expect(parsePrArgs(["create", "--help"])).toBe("help");
    expect(() => parsePrArgs(["open"])).toThrow(PrUsageError);
    expect(() => parsePrArgs(["create", "--repo", "a/b", "--head", "h"])).toThrow(/--title is required/);
    expect(() => parsePrArgs(["create", "--repo", "nope", "--head", "h", "--title", "t"])).toThrow(/owner\/name/);
    expect(() => parsePrArgs(["create", "--repo", "a/b", "--head", "h", "--title"])).toThrow(/needs a value/);
    expect(() => parsePrArgs(["create", "--repo", "a/b", "--head", "h", "--title", "t", "--token", "x"])).toThrow(/unknown option/);
    expect(() => parsePrArgs(["create", "--repo", "a/b", "--head", "h", "--title", "t", "--body", "x", "--body-file", "f"])).toThrow(/not both/);
  });
});

describe("devbox-pr create", () => {
  it("posts to the credential proxy's broker pulls route, without any token, and prints the URL", async () => {
    const t = setup();
    expect(await t.run("create", "--repo", "acme/web", "--head", "feat", "--title", "T", "--body-file", "pr.md", "--draft")).toBe(0);
    expect(t.out()).toBe("https://github.com/acme/web/pull/9\n");
    expect(t.fetch).toHaveBeenCalledWith(
      `${PROXY_URL}/broker/v1/github/pulls`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ repo: "acme/web", head: "feat", title: "T", body: "body from pr.md", draft: true }),
      }),
    );
    expect(t.fetch.mock.calls[0]![1].headers).not.toHaveProperty("authorization");
    expect(t.out() + t.err()).not.toContain(TOKEN);
  });

  it("falls back to ~/.config/devbox/proxy-url, and fails clearly outside a devbox", async () => {
    const t = setup(undefined, { files: { "/home/devbox/.config/devbox/proxy-url": `${PROXY_URL}\n` } });
    expect(await t.run("create", "--repo", "acme/web", "--head", "feat", "--title", "T")).toBe(0);
    expect(t.fetch.mock.calls[0]![0]).toBe(`${PROXY_URL}/broker/v1/github/pulls`);
    const none = setup(undefined, {});
    expect(await none.run("create", "--repo", "acme/web", "--head", "feat", "--title", "T")).toBe(1);
    expect(none.err()).toMatch(/DEVBOX_PROXY_URL/);
  });

  it("notes an existing PR on stderr", async () => {
    const t = setup(vi.fn(async () => reply(200, { number: 3, url: "https://github.com/acme/web/pull/3", existing: true })));
    expect(await t.run("create", "--repo", "acme/web", "--head", "feat", "--title", "T")).toBe(0);
    expect(t.out()).toBe("https://github.com/acme/web/pull/3\n");
    expect(t.err()).toContain("already exists (#3)");
  });

  it("surfaces the broker's error message, exits 2 on usage errors", async () => {
    const t = setup(vi.fn(async () => reply(403, { error: { code: "forbidden", message: "repository is not in this session's claims" } })));
    await expect(t.run("create", "--repo", "other/x", "--head", "feat", "--title", "T")).rejects.toThrow("broker /v1/github/pulls returned HTTP 403: forbidden: repository is not in this session's claims");
    expect(await t.run("create", "--repo", "acme/web")).toBe(2);
    expect(t.err()).toContain("usage: devbox-pr");
  });
});
