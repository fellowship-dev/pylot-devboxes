import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Resolve workspace packages to their sources so tests never depend on build order.
// Package directories come from the root `workspaces` globs; aliases use each
// package.json `name`, so a folder may be named differently from its package.
const root = dirname(fileURLToPath(import.meta.url));
const workspaces: string[] = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).workspaces;
const packageDirs = workspaces.flatMap((glob) => {
  const parent = join(root, glob.replace(/\/\*$/, ""));
  if (!existsSync(parent)) return [];
  return readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(parent, d.name, "package.json")))
    .map((d) => join(parent, d.name));
});
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const alias = packageDirs.flatMap((dir) => {
  const name: string = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;
  return [
    // `@pylot-devboxes/x` -> src/index.ts; `@pylot-devboxes/x/sub/path` -> src/sub/path.ts (test helpers).
    { find: new RegExp(`^${escape(name)}$`), replacement: join(dir, "src/index.ts") },
    { find: new RegExp(`^${escape(name)}/(.+)$`), replacement: join(dir, "src/$1.ts") },
  ];
});

export default defineConfig({
  resolve: { alias },
  test: {
    include: workspaces.map((glob) => `${glob}/src/**/*.test.ts`),
    testTimeout: 10_000,
  },
});
