import { access, readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseRecipe, RecipeError, repoPath, type Recipe } from "@pylot-devboxes/core";
import { parse as parseYaml } from "yaml";

/** Reads recipes from disk. Injected into the app so tests use in-memory recipes. */
export interface RecipeStore {
  /** Load by name or path, rejecting a path that conflicts with the named checkout. */
  load(nameOrPath: string): Promise<Recipe>;
  /** Parse a specific file. */
  loadFile(path: string): Promise<Recipe>;
  /** Recipe files in the directory; each entry carries the parse result. */
  list(): Promise<Array<{ file: string; recipe?: Recipe; error?: string }>>;
  /**
   * Every recipe in the directory, or an error: a missing directory, any file
   * that does not parse, or two files with one recipe name. Never a partial
   * list (`recipe sync` publishes it as the complete declaration snapshot).
   */
  snapshot(): Promise<Recipe[]>;
  /** Read a file referenced by a recipe (e.g. `image.dockerfile`), relative to the recipe file. */
  readRelative(nameOrPath: string, relPath: string): Promise<string>;
}

export function parseRecipeYaml(text: string, source: string): Recipe {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch (err) {
    throw new RecipeError(`${source}: invalid YAML: ${(err as Error).message}`, [(err as Error).message]);
  }
  try {
    return parseRecipe(doc);
  } catch (err) {
    if (err instanceof RecipeError) throw new RecipeError(`${source}: ${err.message}`, err.issues);
    throw err;
  }
}

const isYaml = (f: string) => f.endsWith(".yaml") || f.endsWith(".yml");
const isRecipePath = (input: string) => isYaml(input) || input.includes("/");

function checkouts(recipe: Recipe) {
  return recipe.repos.map((spec) => ({ repo: spec.repo.toLowerCase(), ref: spec.ref, path: repoPath(spec) }));
}

export function fsRecipeStore(recipesDir: string): RecipeStore {
  async function namedFile(name: string): Promise<string | undefined> {
    const candidates = [join(recipesDir, `${name}.yaml`), join(recipesDir, `${name}.yml`)];
    const files = await Promise.all(candidates.map(async (path) => {
      try {
        await access(path);
        return path;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      }
    }));
    const [yaml, yml] = files;
    if (yaml && yml) {
      const issue = `recipe ${name} is defined more than once in ${recipesDir} (.yaml and .yml)`;
      throw new RecipeError(issue, [issue]);
    }
    return yaml ?? yml;
  }

  async function loadFile(path: string): Promise<Recipe> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`recipe file not found: ${path}`);
      throw err;
    }
    const recipe = parseRecipeYaml(text, path);
    const stem = basename(path, extname(path));
    if (stem !== recipe.name) {
      const issue = `name: "${recipe.name}" does not match file name "${stem}"`;
      throw new RecipeError(`${path}: ${issue}`, [issue]);
    }
    return recipe;
  }
  const fileOf = async (nameOrPath: string) =>
    isRecipePath(nameOrPath) ? nameOrPath : (await namedFile(nameOrPath)) ?? join(recipesDir, `${nameOrPath}.yaml`);
  return {
    loadFile,
    async load(nameOrPath) {
      const path = await fileOf(nameOrPath);
      const recipe = await loadFile(path);
      if (!isRecipePath(nameOrPath)) return recipe;

      const configuredPath = await namedFile(recipe.name);
      if (configuredPath && resolve(configuredPath) !== resolve(path)) {
        const configured = await loadFile(configuredPath);
        if (!isDeepStrictEqual(checkouts(configured), checkouts(recipe))) {
          const issue = `${path} and ${configuredPath} specify different repository checkouts for recipe "${recipe.name}". Use the configured recipe by name or give the alternate recipe its own name.`;
          throw new RecipeError(issue, [issue]);
        }
      }
      return recipe;
    },
    async readRelative(nameOrPath, relPath) {
      const base = isRecipePath(nameOrPath) ? dirname(nameOrPath) : recipesDir;
      const path = isAbsolute(relPath) ? relPath : resolve(base, relPath);
      try {
        return await readFile(path, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`file not found: ${path} (referenced by recipe ${nameOrPath})`);
        throw err;
      }
    },
    async snapshot() {
      let files: string[];
      try {
        files = (await readdir(recipesDir)).filter(isYaml).sort();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`recipes directory ${recipesDir} does not exist`);
        throw err;
      }
      const recipes: Recipe[] = [];
      const errors: string[] = [];
      for (const f of files) {
        try {
          recipes.push(await loadFile(join(recipesDir, f)));
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
      const names = recipes.map((r) => r.name);
      const dup = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
      if (dup.length) errors.push(`recipe ${dup.join(", ")} is defined more than once in ${recipesDir} (.yaml and .yml)`);
      if (errors.length) throw new RecipeError(`${recipesDir} does not read completely: ${errors.join("; ")}`, errors);
      return recipes;
    },
    async list() {
      let files: string[];
      try {
        files = (await readdir(recipesDir)).filter(isYaml).sort();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
      const out: Array<{ file: string; recipe?: Recipe; error?: string }> = [];
      for (const f of files) {
        const file = join(recipesDir, f);
        try {
          out.push({ file, recipe: await loadFile(file) });
        } catch (err) {
          out.push({ file, error: (err as Error).message });
        }
      }
      return out;
    },
  };
}
