import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createZip, type ZipEntry } from "@pylot-devboxes/core";

/**
 * Packs the built @pylot-devboxes/runtime into the runtime bundle zip that
 * every provider unpacks to /opt/devbox/runtime:
 *
 *   main.js                  entry shim: import "./dist/main.js"
 *   package.json, dist/      the runtime package
 *   dist/build-info.json     {"version"} the runtime reports on /v1/status, when given
 *   node_modules/<dep>/      its production dependency closure, flat
 *
 * Dependencies are resolved like Node does (walk up node_modules), so it
 * works from the monorepo and from an npm install alike. No bundler, no deps.
 */

export interface RuntimeBundler {
  bundle(): Promise<Uint8Array>;
  /** Version stamped into the bundle (dist/build-info.json), when known. */
  version?: string;
}

/** The slice of the filesystem the bundler reads. Follows symlinks. */
export interface BundleFs {
  /** Undefined when the file does not exist. */
  readFile(path: string): Promise<Uint8Array | undefined>;
  /** Undefined when the directory does not exist. */
  readDir(path: string): Promise<Array<{ name: string; dir: boolean }> | undefined>;
}

/** Runtime entry module, relative to the runtime package root. */
export const RUNTIME_ENTRY = "dist/main.js";

interface PackageJson {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
}

const SKIP = (name: string) => name === "node_modules" || name.endsWith(".tsbuildinfo") || /^tsconfig.*\.json$/.test(name);

/** Where the runtime reads its build version (packages/runtime/src/build-info.ts). */
export const RUNTIME_BUILD_INFO = "dist/build-info.json";

export function runtimeBundler(opts: { runtimeDir: string; fs?: BundleFs; version?: string }): RuntimeBundler {
  const fs = opts.fs ?? nodeBundleFs;

  async function readPkg(dir: string): Promise<PackageJson | undefined> {
    const raw = await fs.readFile(join(dir, "package.json"));
    return raw ? (JSON.parse(new TextDecoder().decode(raw)) as PackageJson) : undefined;
  }

  /** Copy a directory. At a package root, src/ is skipped when dist/ exists (TypeScript packages run from dist). */
  async function copy(dir: string, prefix: string, entries: ZipEntry[], packageRoot = false): Promise<void> {
    const list = (await fs.readDir(dir)) ?? [];
    const hasDist = packageRoot && list.some((e) => e.dir && e.name === "dist");
    for (const e of list) {
      if (SKIP(e.name) || (hasDist && e.dir && e.name === "src")) continue;
      const path = join(dir, e.name);
      if (e.dir) await copy(path, `${prefix}${e.name}/`, entries);
      else entries.push({ path: `${prefix}${e.name}`, data: (await fs.readFile(path))! });
    }
  }

  async function resolveDep(name: string, from: string): Promise<string | undefined> {
    for (let d = from; ; d = dirname(d)) {
      const candidate = join(d, "node_modules", name);
      if (await fs.readFile(join(candidate, "package.json"))) return candidate;
      if (dirname(d) === d) return undefined;
    }
  }

  return {
    ...(opts.version ? { version: opts.version } : {}),
    async bundle() {
      const root = opts.runtimeDir;
      const pkg = await readPkg(root);
      if (!pkg) throw new Error(`${root} is not a package (no package.json); set runtimeDir to the @pylot-devboxes/runtime package`);
      if (!(await fs.readFile(join(root, RUNTIME_ENTRY)))) throw new Error(`${join(root, RUNTIME_ENTRY)} is missing; build the runtime first (npm run build)`);

      const entries: ZipEntry[] = [{ path: "main.js", data: `import "./${RUNTIME_ENTRY}";\n` }];
      await copy(root, "", entries, true);
      if (opts.version) entries.push({ path: RUNTIME_BUILD_INFO, data: JSON.stringify({ version: opts.version }) + "\n" });

      const placed = new Map<string, string | undefined>();
      const queue = Object.keys(pkg.dependencies ?? {}).map((name) => ({ name, from: root }));
      while (queue.length) {
        const { name, from } = queue.shift()!;
        const dir = await resolveDep(name, from);
        if (!dir) throw new Error(`cannot resolve runtime dependency "${name}" from ${from}; run npm install`);
        const dep = (await readPkg(dir))!;
        if (placed.has(name)) {
          if (placed.get(name) !== dep.version) throw new Error(`runtime dependency "${name}" is needed at two versions (${placed.get(name)}, ${dep.version}); the flat bundle cannot hold both`);
          continue;
        }
        placed.set(name, dep.version);
        await copy(dir, `node_modules/${name}/`, entries, true);
        queue.push(...Object.keys(dep.dependencies ?? {}).map((n) => ({ name: n, from: dir })));
      }
      return createZip(entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
    },
  };
}

export const nodeBundleFs: BundleFs = {
  async readFile(path) {
    try {
      return await readFile(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
      throw err;
    }
  },
  async readDir(path) {
    let ents;
    try {
      ents = await readdir(path, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    return Promise.all(
      ents.map(async (e) => ({ name: e.name, dir: e.isDirectory() || (e.isSymbolicLink() && (await stat(join(path, e.name))).isDirectory()) })),
    );
  },
};
