import { validInference } from "./inference.mjs";
import { APP_ID_BINDING, APP_KEY_BINDING } from "./github-app.mjs";
const source = { repo: "fellowship-dev/prancing-pony", ref: "3c64291c840a23b3e6f05877d71bebfd2b46b7a0" };

export const defaultConfig = {
  maxConcurrent: 4,
  leaseSeconds: 720,
  recipes: {
    pony: { ...source, kind: "pony", profile: "none" },
    "claude-pony": { ...source, kind: "runtime", profile: "claude" },
    "runtime-probe": { ...source, kind: "runtime", profile: "fixture" },
  },
};

function validLease(seconds) {
  return Number.isInteger(seconds) && seconds >= 120 && seconds <= 3600;
}

const instanceTypes = new Set(["standard-1", "standard-2", "standard-3", "standard-4"]);

function validBake(spec) {
  const b = spec.bake;
  return spec.profile === "fixture" && spec.repo === source.repo && spec.ref === source.ref &&
    b && Object.keys(b).length === 4 &&
    [b.namespace, b.application].every(label => typeof label === "string" && /^[a-z][a-z0-9-]{0,47}$/.test(label)) &&
    typeof b.revision === "string" && /^[a-f0-9]{40}$/.test(b.revision) &&
    typeof b.image === "string" && /^registry\.cloudflare\.com\/[a-f0-9]{32}\/[a-z0-9-]+@sha256:[a-f0-9]{64}$/.test(b.image);
}

// Recipe credentials name Worker secrets. The RECIPE_ prefix keeps operator,
// bake and Claude bindings out of reach of any recipe configuration.
const BINDING = /^RECIPE_[A-Z0-9_]{1,96}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_ROOT_SETUP = 16384;

function validSecrets(secrets) {
  if (secrets === undefined) return true;
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets)) return false;
  const entries = Object.entries(secrets);
  return entries.length >= 1 && entries.length <= 32 &&
    entries.every(([name, binding]) => ENV_NAME.test(name) && typeof binding === "string" && BINDING.test(binding));
}

function validRuntimeExtras(spec) {
  const runtime = spec.kind === "runtime";
  if (spec.inference !== undefined && (spec.profile !== "claude" || !validInference(spec.inference))) return false;
  if (spec.previewPort !== undefined && (!runtime || !Number.isInteger(spec.previewPort) ||
      spec.previewPort < 1024 || spec.previewPort > 65535 || spec.previewPort === 8080)) return false;
  if (spec.browser !== undefined && (!runtime || spec.browser !== "chromium" || spec.bake !== undefined)) return false;
  const budget = spec.turnBudget;
  if (budget !== undefined && (!runtime || !["claude", "codex"].includes(spec.profile) ||
      !budget || Object.keys(budget).length !== 2 ||
      !Number.isInteger(budget.maxTurns) || budget.maxTurns < 1 || budget.maxTurns > 100 ||
      !Number.isSafeInteger(budget.stopAtCents) || budget.stopAtCents <= 0)) return false;
  return validSecrets(spec.secrets) &&
    (spec.githubApp === undefined || spec.githubApp === true) && !("githubToken" in spec) &&
    (spec.rootSetup === undefined || (typeof spec.rootSetup === "string" && spec.rootSetup.length >= 1 && spec.rootSetup.length <= MAX_ROOT_SETUP)) &&
    (runtime || (spec.secrets === undefined && spec.githubApp === undefined && spec.rootSetup === undefined)) &&
    (spec.bake === undefined || (spec.secrets === undefined && spec.githubApp === undefined && spec.rootSetup === undefined));
}

/** Every Worker binding a recipe reads: its env secrets plus, for a private repository, the GitHub App. */
export function recipeBindings(recipe) {
  return [...new Set([...Object.values(recipe.secrets ?? {}),
    ...(recipe.inference ? ["PYLOT_ANTHROPIC_API_KEY"] : []),
    ...(recipe.githubApp ? [APP_ID_BINDING, APP_KEY_BINDING] : [])])];
}

/** The recipe map a Worker serves. One Cloudflare variable holds about 5 KB, so a
 * longer map continues in PYLOT_CONFIG_2 to PYLOT_CONFIG_9. Those add recipes and
 * templates only: the limits stay in PYLOT_CONFIG, and no name may appear twice. */
export function workerConfig(env) {
  const main = env.PYLOT_CONFIG ?? defaultConfig;
  const more = Object.keys(env).filter(name => /^PYLOT_CONFIG_[2-9]$/.test(name)).sort();
  if (!more.length) return parseConfig(main);
  const read = value => typeof value === "string" ? JSON.parse(value) : value;
  const isMap = value => value !== null && typeof value === "object" && !Array.isArray(value);
  const config = read(main);
  if (!isMap(config) || !isMap(config.recipes) || (config.templates !== undefined && !isMap(config.templates))) {
    throw new Error("Invalid PYLOT_CONFIG limits or recipe map");
  }
  // Lists, so that a name such as __proto__ still reaches the checks in parseConfig.
  const whole = { recipes: Object.entries(config.recipes), templates: Object.entries(config.templates ?? {}) };
  for (const name of more) {
    const part = read(env[name]);
    if (!isMap(part) || !Object.keys(part).length) throw new Error("Invalid " + name);
    for (const [key, entries] of Object.entries(part)) {
      if (!Object.hasOwn(whole, key) || !isMap(entries)) throw new Error(name + " holds recipes and templates only");
      for (const [entry, spec] of Object.entries(entries)) {
        if (whole[key].some(([known]) => known === entry)) throw new Error(name + " repeats " + entry);
        whole[key].push([entry, spec]);
      }
    }
  }
  return parseConfig({ ...config, recipes: Object.fromEntries(whole.recipes), templates: Object.fromEntries(whole.templates) });
}

export function parseConfig(value) {
  const input = typeof value === "string" ? JSON.parse(value) : value;
  const { recipes: declared, templates = {}, maxConcurrent = 4, leaseSeconds = 720 } = input ?? {};
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16 ||
      !validLease(leaseSeconds) ||
      !declared || typeof declared !== "object" || Array.isArray(declared) ||
      !templates || typeof templates !== "object" || Array.isArray(templates) ||
      Object.values(templates).some(t => !t || typeof t !== "object" || Array.isArray(t) || "template" in t)) {
    throw new Error("Invalid PYLOT_CONFIG limits or recipe map");
  }
  // A recipe may name one template; its own fields win. Templates keep many
  // similar recipes inside the Worker's per-variable size limit.
  const recipes = Object.fromEntries(Object.entries(declared).map(([name, spec]) => {
    if (spec?.template === undefined) return [name, spec];
    if (!Object.hasOwn(templates, spec.template)) throw new Error("Invalid Cloudflare recipe: " + name);
    const { template, ...own } = spec;
    return [name, { ...templates[template], ...own }];
  }));
  const entries = Object.entries(recipes);
  if (entries.length < 1 || entries.length > 100) throw new Error("Declare 1–100 Cloudflare recipes");
  for (const [name, spec] of entries) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(name) ||
        !spec || !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(spec.repo) ||
        !/^[a-f0-9]{40}$/.test(spec.ref) ||
        (spec.leaseSeconds !== undefined && !validLease(spec.leaseSeconds)) ||
        (spec.bake !== undefined && !validBake(spec)) ||
        (spec.instanceType !== undefined && !instanceTypes.has(spec.instanceType)) ||
        !validRuntimeExtras(spec) ||
        !((spec.kind === "pony" && spec.profile === "none") ||
          (spec.kind === "runtime" && ["claude", "codex", "fixture"].includes(spec.profile)))) {
      throw new Error("Invalid Cloudflare recipe: " + name);
    }
  }
  return { recipes, maxConcurrent, leaseSeconds };
}

export function recipeLease(config, name) {
  return config.recipes[name].leaseSeconds ?? config.leaseSeconds;
}

export function recipeInstance(recipe) {
  return recipe.instanceType ?? "standard-1";
}
