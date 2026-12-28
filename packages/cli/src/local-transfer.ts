import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { RuntimeClient } from "./runtime-client.js";
import { UserError } from "./ops/context.js";

type Direction = "push" | "pull";
type Paths = { source: string; dest: string; replace: boolean };
type Connect = (fetchImpl?: typeof fetch) => Promise<RuntimeClient>;
const peer = "the local runtime";
type OpenWorkspace = () => Promise<{ connect: Connect; lease: number }>;
type PackedPush = { files: number; bytes: number; seconds: number };
type PushModule = {
  pack(paths: Paths): PackedPush;
  push(connect: Connect, packed: PackedPush, opts: { dest: string; lease: number; peer: string }): Promise<{ dest: string; saved?: string }>;
};
type PullModule = {
  checkDest(dest: string, replace: boolean): void;
  pull(connect: Connect, opts: Paths & { lease: number; peer: string }): Promise<{ files: number; bytes: number; dest: string; left: number }>;
};

function transferModule<T>(name: Direction): Promise<T> {
  const packaged = new URL(`../cloudflare/${name}.mjs`, import.meta.url);
  const source = new URL(`../../providers/cloudflare/${name}.mjs`, import.meta.url);
  return import((existsSync(packaged) ? packaged : source).href);
}

function summary(verb: string, files: number, bytes: number, dest: string): string {
  return `${verb} ${files} ${files === 1 ? "file" : "files"}, ${bytes} bytes to ${dest}`;
}

export async function localTransfer(direction: Direction, paths: Paths, open: OpenWorkspace): Promise<{ summary: string; note?: string }> {
  if (direction === "push") {
    const { pack, push } = await transferModule<PushModule>("push");
    const packed = pack(paths);
    const { connect, lease } = await open();
    if (lease < packed.seconds) throw new UserError(`Nothing was sent: this push needs about ${packed.seconds} seconds of lease and ${lease} remain`);
    const { dest, saved } = await push(connect, packed, { dest: paths.dest, lease, peer });
    return { summary: summary("Sent", packed.files, packed.bytes, dest), ...(saved ? { note: `Previous directory saved at ${saved}` } : {}) };
  }

  const { checkDest, pull } = await transferModule<PullModule>("pull");
  checkDest(resolve(paths.dest), paths.replace);
  const { connect, lease } = await open();
  const { files, bytes, dest, left } = await pull(connect, { ...paths, lease, peer });
  return {
    summary: summary("Received", files, bytes, dest),
    ...(left ? { note: `Left out ${left} .git: use a git bundle or a patch to bring commits back.` } : {}),
  };
}
