import { describe, expect, it } from "vitest";
import { createMetadataStore } from "./state.js";

interface Call {
  name: string;
  input: any;
}

/** S3 ListObjectsV2 with real Delimiter semantics: keys past the delimiter roll up into CommonPrefixes. */
function fakeS3(objects: Record<string, string>, pageSize = 2) {
  const calls: Call[] = [];
  return {
    calls,
    async send(cmd: { constructor: { name: string }; input: any }) {
      const name = cmd.constructor.name.replace(/Command$/, "");
      const i = cmd.input;
      calls.push({ name, input: i });
      if (name === "GetObject") {
        const body = objects[i.Key];
        if (body === undefined) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
        return { ETag: '"v0"', Body: { transformToString: async () => body } };
      }
      if (name === "ListObjectsV2") {
        const entries: { key?: string; prefix?: string }[] = [];
        const seen = new Set<string>();
        for (const k of Object.keys(objects).sort()) {
          if (!k.startsWith(i.Prefix)) continue;
          const rest = k.slice(i.Prefix.length);
          const cut = i.Delimiter ? rest.indexOf(i.Delimiter) : -1;
          if (cut >= 0) {
            const p = i.Prefix + rest.slice(0, cut + 1);
            if (!seen.has(p)) entries.push({ prefix: p });
            seen.add(p);
          } else entries.push({ key: k });
        }
        const start = i.ContinuationToken ? Number(i.ContinuationToken) : 0;
        const page = entries.slice(start, start + pageSize);
        const more = start + pageSize < entries.length;
        return {
          Contents: page.filter((e) => e.key).map((e) => ({ Key: e.key })),
          CommonPrefixes: page.filter((e) => e.prefix).map((e) => ({ Prefix: e.prefix })),
          IsTruncated: more,
          ...(more ? { NextContinuationToken: String(start + pageSize) } : {}),
        };
      }
      throw new Error(`unexpected command ${name}`);
    },
  };
}

const meta = (devboxId: string) => JSON.stringify({ devboxId, providerId: `microvm-${devboxId}`, recipe: "web", harness: "claude", createdAt: "2026-10-17T00:00:00.000Z", expiresAt: "2026-10-17T08:00:00.000Z", imageArn: "arn" });

describe("metadata listing (KTD14)", () => {
  it("lists with a '/' delimiter and loads every top-level devboxes/<id>.json across pages", async () => {
    const s3 = fakeS3({ "devboxes/a.json": meta("a"), "devboxes/b.json": meta("b"), "devboxes/c.json": meta("c") });
    const warnings: string[] = [];
    const list = await createMetadataStore(s3, "bucket", 8, (m) => warnings.push(m)).list();
    expect(list.map((m) => m.devboxId).sort()).toEqual(["a", "b", "c"]);
    expect(warnings).toEqual([]);
    const lists = s3.calls.filter((c) => c.name === "ListObjectsV2").map((c) => c.input);
    expect(lists).toEqual([
      { Bucket: "bucket", Prefix: "devboxes/", Delimiter: "/" },
      { Bucket: "bucket", Prefix: "devboxes/", Delimiter: "/", ContinuationToken: "2" },
    ]);
  });

  it("ignores nested evidence objects silently and never reads them", async () => {
    const s3 = fakeS3({
      "devboxes/a.json": meta("a"),
      "devboxes/a/turns/t1.json": "{not metadata",
      "devboxes/a/evidence/x/y.json": "[]",
      "devboxes/b/only-nested.json": "{}",
    });
    const warnings: string[] = [];
    const list = await createMetadataStore(s3, "bucket", 8, (m) => warnings.push(m)).list();
    expect(list.map((m) => m.devboxId)).toEqual(["a"]);
    expect(warnings).toEqual([]);
    expect(s3.calls.filter((c) => c.name === "GetObject").map((c) => c.input.Key)).toEqual(["devboxes/a.json"]);
  });

  it("skips top-level keys that are not <id>.json without reading them", async () => {
    const s3 = fakeS3({ "devboxes/a.json": meta("a"), "devboxes/notes.txt": "x", "devboxes/.json": "{}", "devboxes/bad id.json": "{}", "devboxes/a.json.bak": "{}" });
    const warnings: string[] = [];
    const list = await createMetadataStore(s3, "bucket", 8, (m) => warnings.push(m)).list();
    expect(list.map((m) => m.devboxId)).toEqual(["a"]);
    expect(warnings).toEqual([]);
    expect(s3.calls.filter((c) => c.name === "GetObject").map((c) => c.input.Key)).toEqual(["devboxes/a.json"]);
  });

  it("still warns about a malformed top-level metadata file", async () => {
    const s3 = fakeS3({ "devboxes/a.json": meta("a"), "devboxes/broken.json": "{oops" });
    const warnings: string[] = [];
    const list = await createMetadataStore(s3, "bucket", 8, (m) => warnings.push(m)).list();
    expect(list.map((m) => m.devboxId)).toEqual(["a"]);
    expect(warnings).toEqual(["ignoring malformed devbox metadata s3://bucket/devboxes/broken.json"]);
  });
});
