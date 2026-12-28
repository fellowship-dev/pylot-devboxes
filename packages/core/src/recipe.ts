import { z } from "zod";

/**
 * A recipe declares everything needed to build and boot a devbox: which repos
 * to clone, which system services to run, which secrets the repos need (by
 * name, never by value), and the default harness/model.
 *
 * Recipes live in the operator's own config repo, not in this project.
 */

/** A recipe (or service) name. A recipe's name is also the last segment of its workload secret id. */
export const RECIPE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NAME = RECIPE_NAME_PATTERN;
/** An environment variable name: a recipe secret name, and a key in its workload bundle. */
export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const ENV_NAME = ENV_NAME_PATTERN;

export const HarnessIdSchema = z.enum(["claude", "codex"]);
/** Deferred adapters retain their source type but cannot be selected for release. */
export type HarnessId = z.infer<typeof HarnessIdSchema> | "opencode";

/**
 * A cone-mode sparse-checkout directory: relative, `/`-separated, no `.`/`..`
 * or empty segments, no glob or negation characters.
 */
const SparseDirSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) => !/[*?[\]\\\x00-\x1f]|^[!#]/.test(p) && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".."),
    "a relative directory path like apps/web (no leading or trailing /, no . or .. segments, no globs)",
  );

/**
 * A non-cone sparse-checkout pattern (gitignore syntax: `/` anchors, `!`
 * negates). One line, no `..` segments, not a comment.
 */
const SparsePatternSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) => !/[\x00-\x1f]|^#/.test(p) && !p.replace(/^!/, "").split("/").includes(".."),
    "a gitignore-style pattern like /* or !/build/ (one line, no .. segments, not a #comment)",
  );

/** Partial-clone filter: `blob:none` (default), `tree:0`, or `none` for a full clone. */
export const CloneFilterSchema = z.enum(["blob:none", "tree:0", "none"]);
export type CloneFilter = z.infer<typeof CloneFilterSchema>;
export const DEFAULT_CLONE_FILTER: CloneFilter = "blob:none";

/**
 * How much of a repo is fetched, at boot (`source: clone`) and when a baked
 * repo is fast-forwarded. Every field is optional; absent means a blobless
 * partial clone of the whole tree with full history.
 */
export const CloneSpecSchema = z
  .object({
    /**
     * `blob:none` (default): full history and trees, file contents fetched on
     * demand. `tree:0`: trees fetched on demand too (smallest, but history and
     * blame walks fetch a lot). `none`: legacy full clone.
     */
    filter: CloneFilterSchema.optional(),
    /** Shallow clone of this many commits. Throwaway/CI-like boxes only: merge-base, rebase and some pushes break. */
    depth: z.number().int().min(1).optional(),
    /**
     * Sparse checkout, so only matching blobs are fetched and checked out.
     * A list of directories is cone mode: those directories plus the files at
     * the repo root and directly in their parents. `{ patterns: [...] }` is
     * non-cone mode with gitignore-style patterns (e.g. `/*`, `!/archive/`).
     */
    sparse: z.union([z.array(SparseDirSchema).min(1).max(100), z.object({ patterns: z.array(SparsePatternSchema).min(1).max(1000) }).strict()]).optional(),
  })
  .strict();
export type CloneSpec = z.infer<typeof CloneSpecSchema>;

export const RepoSpecSchema = z.object({
  /** "owner/name" on GitHub. */
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "expected owner/name"),
  /** Branch or ref checked out at boot. Defaults to the repo's default branch. */
  ref: z.string().min(1).optional(),
  /** Directory under /workspace. Defaults to the repo name. */
  path: z.string().regex(/^[A-Za-z0-9_.-]+$/).optional(),
  /** Partial, shallow or sparse cloning. Defaults to a blobless partial clone. */
  clone: CloneSpecSchema.optional(),
});
export type RepoSpec = z.infer<typeof RepoSpecSchema>;

/** The partial-clone filter for a repo (`undefined` = full clone). */
export function cloneFilter(spec: RepoSpec): Exclude<CloneFilter, "none"> | undefined {
  const f = spec.clone?.filter ?? DEFAULT_CLONE_FILTER;
  return f === "none" ? undefined : f;
}

/** A repo's sparse checkout, if any: cone directories or non-cone patterns. */
export function sparseCheckout(spec: RepoSpec): { cone: boolean; paths: string[] } | undefined {
  const s = spec.clone?.sparse;
  if (!s) return undefined;
  return Array.isArray(s) ? { cone: true, paths: s } : { cone: false, paths: s.patterns };
}

/**
 * Whether a repo-relative file path is checked out under cone-mode sparse
 * checkout of `dirs`: files at the root, files directly in an ancestor of a
 * cone directory, and everything under a cone directory.
 */
export function inSparseCone(file: string, dirs: readonly string[]): boolean {
  const slash = file.lastIndexOf("/");
  if (slash < 0) return true;
  const parent = file.slice(0, slash);
  return dirs.some((d) => file.startsWith(`${d}/`) || d === parent || d.startsWith(`${parent}/`));
}

export const GitAuthorSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
});
export type GitAuthor = z.infer<typeof GitAuthorSchema>;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HOST = /^(?=.{1,253}(?::\d{1,5})?$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::\d{1,5})?$/;

/**
 * How the in-VM credential proxy injects a secret (ADR 0005, v1.5). The agent
 * and hooks get `<baseUrlEnv>=http://127.0.0.1:<port>/s/<NAME>` instead of the
 * value; requests through it go to `https://<host>/...` with
 * `<header>: <scheme> <value>` added.
 */
export const SecretProxySchema = z.object({
  /** Upstream host (optionally `:port`), always reached over https. No scheme, no path. */
  host: z.string().regex(HOST, "a hostname, optionally with :port (no scheme or path)"),
  /** Header that carries the secret. Default "authorization". */
  header: z.string().regex(HEADER_NAME, "an HTTP header name").optional(),
  /** Prefix before the value. Default "Bearer" for authorization, none for any other header. */
  scheme: z.string().regex(/^[A-Za-z0-9._-]*$/, "letters, digits, dots, dashes, underscores").optional(),
  /** Env var the agent and hooks get with the proxy base URL. */
  baseUrlEnv: z.string().regex(ENV_NAME),
});
export type SecretProxy = z.infer<typeof SecretProxySchema>;

/** `env`: the value is exported to hooks, services and the agent. `{proxy}`: the value never leaves the runtime. */
export const SecretVisibilitySchema = z.union([z.literal("env"), z.object({ proxy: SecretProxySchema }).strict()]);
export type SecretVisibility = z.infer<typeof SecretVisibilitySchema>;

/** Header and prefix the proxy injects for a secret, with defaults applied. */
export function proxyHeader(p: SecretProxy): { header: string; scheme: string } {
  const header = (p.header ?? "authorization").toLowerCase();
  return { header, scheme: p.scheme ?? (header === "authorization" ? "Bearer" : "") };
}

export const ResourcesSchema = z.object({
  vcpu: z.number().int().min(1).max(16).default(2),
  memoryMiB: z.number().int().min(512).max(32768).default(4096),
  /**
   * Lambda MicroVMs size disk by memory tier (8/16/32 GB). The default 8 fits every
   * baseline; an explicit 16 or 32 makes the provider raise the baseline (cost, quota).
   */
  diskGiB: z.number().int().min(1).max(32).default(8),
});
export type Resources = z.infer<typeof ResourcesSchema>;

const RecipeFields = z
  .object({
    name: z.string().regex(NAME, "lowercase letters, digits and dashes"),
    description: z.string().optional(),
    repos: z.array(RepoSpecSchema).min(1).max(10),
    /**
     * How the image is built. Either a full Dockerfile (its FROM must be a
     * glibc-based Linux matching the provider's arch) or a base image plus
     * extra steps. The provider always appends its own devbox layer
     * (runtime, node, unprivileged user, hooks); recipes never write it.
     */
    image: z
      .object({
        /** Path to a Dockerfile, relative to the recipe file. Wins over base/steps. */
        dockerfile: z.string().optional(),
        /** Base image when no dockerfile is given. Defaults to the provider's. */
        base: z.string().optional(),
        /** Extra Dockerfile instructions (RUN/ENV/...) after the base. */
        steps: z.array(z.string()).default([]),
      })
      .default({}),
    /**
     * `clone`: repos are cloned at boot (always fresh, slower).
     * `bake`: repos are archived into the image at build time and fast-forwarded
     * at boot, which lets the bake script pre-start services and seed data that
     * the build snapshot captures (boot in seconds). See ADR 0007.
     */
    source: z.enum(["clone", "bake"]).default("clone"),
    bake: z
      .object({
        /** Runs at image build, after services start, in the first repo. Requires source: bake. */
        script: z.string().optional(),
        /** Inline alternative to `script` (bash), for repos you can't add files to. Runs after `script`. */
        run: z.string().optional(),
        /** Give the bake script the recipe secrets. They end up inside the image snapshot. */
        secrets: z.boolean().default(false),
      })
      .default({}),
    /**
     * Plain (non-secret) environment for hooks, services and the agent.
     * Values may reference ${DEVBOX_ID}, ${DEVBOX_HOST} and ${DEVBOX_HOST_SUFFIX}.
     */
    env: z.record(z.string().regex(ENV_NAME), z.string()).default({}),
    /** Ports the operator may reach through the provider endpoint (e.g. `pylot devbox forward`). */
    ports: z.array(z.number().int().min(1).max(65535)).default([]),
    /** Long-running services started before the setup hook, e.g. "postgres", "redis". */
    services: z.array(z.string().regex(NAME)).default([]),
    /**
     * Hook paths, relative to the first repo (a missing file is skipped), and
     * inline bash alternatives for repos you can't add files to. Mirrors
     * Open-Inspect's setup/start split, plus an application readiness check.
     */
    hooks: z
      .object({
        /** Runs once, on first boot after the repos are cloned (never with source: bake). */
        setup: z.string().default(".devbox/setup.sh"),
        /** Inline bash, run after `setup` (same conditions). */
        setupRun: z.string().min(1).optional(),
        /** Runs on every boot and resume. */
        start: z.string().default(".devbox/start.sh"),
        /** Inline bash, run after `start`. Start long-running servers in the background (`... &`). */
        startRun: z.string().min(1).optional(),
        /**
         * Application readiness check, after the start hook: exit 0 means the app
         * is healthy. Retried until it passes or `readyTimeoutSeconds` runs out;
         * the devbox reports ready only after it passes. A missing file is no check.
         */
        ready: z.string().default(".devbox/ready.sh"),
        /** Inline bash readiness check, after `ready`, e.g. `curl -fsS localhost:3000/up`. */
        readyRun: z.string().min(1).optional(),
        /** How long the readiness check is retried. */
        readyTimeoutSeconds: z.number().int().min(1).max(1800).default(120),
      })
      .default({}),
    /**
     * Secrets the repos need, by name; values come from the broker at boot.
     * Either a list of names (all exported as env vars) or a map
     * NAME → "env" | { proxy: { host, header?, scheme?, baseUrlEnv } }.
     * Parsed recipes always hold the map form.
     */
    secrets: z
      .union([z.array(z.string().regex(ENV_NAME)), z.record(z.string().regex(ENV_NAME), SecretVisibilitySchema)])
      .default([])
      .transform((s): Record<string, SecretVisibility> => (Array.isArray(s) ? Object.fromEntries(s.map((n) => [n, "env" as const])) : s)),
    /**
     * How git and `devbox-pr` reach GitHub. `proxy` (default): through the
     * runtime's in-VM credential proxy; no GitHub token is readable by the
     * agent. `helper` (legacy): a git credential helper hands the agent's git
     * the token, so the agent can read it.
     */
    github: z.enum(["proxy", "helper"]).default("proxy"),
    harness: z
      .object({
        default: HarnessIdSchema.default("claude"),
        /**
         * Default native model per supported subscription harness.
         */
        models: z.record(HarnessIdSchema, z.string().min(1)).default({}),
        /**
         * Pin the CLI versions baked into the image (npm versions of
         * `@anthropic-ai/claude-code`, `@openai/codex`). Defaults come from the provider.
         */
        versions: z.record(HarnessIdSchema, z.string().regex(/^[0-9A-Za-z.+-]+$/)).default({}),
        /**
         * Codex uses a native ChatGPT subscription login. Defaults to
         * "chatgpt"; writing it explicitly names codex for the default
         * install set (KTD12), so a recipe that configures codex keeps it.
         */
        codexBackend: z.literal("chatgpt").optional(),
        /**
         * Harness CLIs the image installs (KTD12). Defaults to the default
         * harness plus any harness named in `models` or `versions` (and codex
         * when `codexBackend` is written explicitly); an
         * explicit set must include those. Parsed recipes always hold it,
         * deduplicated in canonical order.
         */
        install: z.array(HarnessIdSchema).min(1).optional(),
      })
      .superRefine((h, ctx) => {
        if (!h.install) return;
        for (const need of computedInstall(h)) {
          if (!h.install.includes(need)) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, message: `harness.install must include ${need}, which the recipe uses (harness.default, models or versions)`, path: ["install"] });
          }
        }
      })
      .transform((h) => ({
        ...h,
        codexBackend: h.codexBackend ?? ("chatgpt" as const),
        // An explicit codexBackend counts as naming codex only for the default set: it configures codex, it does not require it.
        install: canonicalHarnesses(h.install ?? [...computedInstall(h), ...(h.codexBackend !== undefined ? (["codex"] as const) : [])]),
      }))
      .default({}),
    git: z.object({ author: GitAuthorSchema.optional() }).default({}),
    resources: ResourcesSchema.default({}),
    /** Hard lifetime cap, including suspended time. */
    maxLifetimeSeconds: z.number().int().min(60).max(8 * 3600).default(8 * 3600),
    /** Auto-suspend after this many idle seconds. 0 disables. */
    idleSuspendSeconds: z.number().int().min(0).default(900),
  });

export const RecipeSchema = RecipeFields.superRefine((r, ctx) => {
  for (const k of ["script", "run"] as const) {
    if (r.bake[k] && r.source !== "bake") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `bake.${k} requires source: bake`, path: ["bake", k] });
    }
  }
  const paths = r.repos.map((x) => x.path ?? x.repo.split("/")[1]);
  const dup = paths.find((p, i) => paths.indexOf(p) !== i);
  if (dup) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate repo path "${dup}"`, path: ["repos"] });
});

export type Recipe = z.infer<typeof RecipeSchema>;
export type RecipeInput = z.input<typeof RecipeSchema>;

/** The brokerless microsandbox recipe. Recipe files still require a repository. */
export const DEFAULT_CODEX_VERSION = "0.162.1";
export const DEFAULT_CLAUDE_CODE_VERSION = "2.1.296";

export const LOCAL_WORKSPACE_RECIPE: Recipe = RecipeFields.extend({ repos: z.tuple([]) }).parse({
  name: "local-workspace",
  repos: [],
  resources: { vcpu: 1, memoryMiB: 1024 },
  maxLifetimeSeconds: 3600,
  idleSuspendSeconds: 0,
});

export const LOCAL_AGENT_RECIPES = {
  claude: localAgentRecipe("claude"),
  codex: localAgentRecipe("codex"),
};

function localAgentRecipe(agent: keyof typeof LOCAL_AGENT_PACKAGES): Recipe {
  return {
    ...LOCAL_WORKSPACE_RECIPE,
    name: `local-workspace-${agent}`,
    harness: { ...LOCAL_WORKSPACE_RECIPE.harness, default: agent },
  };
}

export const LOCAL_AGENT_PACKAGES = {
  claude: `@anthropic-ai/claude-code@${DEFAULT_CLAUDE_CODE_VERSION}`,
  codex: `@openai/codex@${DEFAULT_CODEX_VERSION}`,
};

export function localWorkspaceAgent(recipe: Recipe): keyof typeof LOCAL_AGENT_RECIPES | undefined {
  if (recipe === LOCAL_AGENT_RECIPES.claude) return "claude";
  if (recipe === LOCAL_AGENT_RECIPES.codex) return "codex";
  return undefined;
}

export function isLocalWorkspaceRecipe(recipe: Recipe): boolean {
  return recipe === LOCAL_WORKSPACE_RECIPE || localWorkspaceAgent(recipe) !== undefined;
}

export class RecipeError extends Error {
  constructor(
    message: string,
    readonly issues: string[],
  ) {
    super(message);
    this.name = "RecipeError";
  }
}

export function parseRecipe(input: unknown): Recipe {
  const res = RecipeSchema.safeParse(input);
  if (!res.success) {
    const issues = res.error.issues.flatMap(flattenUnion).map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`);
    throw new RecipeError(`invalid recipe: ${issues.join("; ")}`, issues);
  }
  return res.data;
}

/** A union issue → the issues of the branch whose shape matched (e.g. the list form of `secrets`), so messages name the bad entry. */
function flattenUnion(issue: z.ZodIssue): z.ZodIssue[] {
  if (issue.code !== z.ZodIssueCode.invalid_union) return [issue];
  const depth = issue.path.length;
  const matched = issue.unionErrors
    .map((e) => e.issues)
    .filter((list) => !list.some((i) => (i.code === z.ZodIssueCode.invalid_type || i.code === z.ZodIssueCode.invalid_literal) && i.path.length === depth));
  return matched.length === 1 ? matched[0]!.flatMap(flattenUnion) : [issue];
}

/** Secret names a recipe claims (both visibilities). */
export function secretNames(recipe: Pick<Recipe, "secrets">): string[] {
  return Object.keys(recipe.secrets);
}

/** Directory a repo is cloned into under /workspace. */
export function repoPath(spec: RepoSpec): string {
  return spec.path ?? spec.repo.split("/")[1]!;
}

type InstallableHarness = z.infer<typeof HarnessIdSchema>;

/** The harnesses a recipe uses: its default plus any named in models or versions. */
function computedInstall(h: { default: InstallableHarness; models: Partial<Record<InstallableHarness, string>>; versions: Partial<Record<InstallableHarness, string>> }): InstallableHarness[] {
  return [h.default, ...(Object.keys(h.models) as InstallableHarness[]), ...(Object.keys(h.versions) as InstallableHarness[])];
}

function canonicalHarnesses(list: readonly InstallableHarness[]): InstallableHarness[] {
  return HarnessIdSchema.options.filter((x) => list.includes(x));
}

/**
 * Whether a build can run a harness (KTD12). A build without the harness
 * marker predates install sets and holds both CLIs.
 */
export function buildHasHarness(build: { harnesses?: readonly string[] }, harness: HarnessId): boolean {
  return !build.harnesses || build.harnesses.includes(harness);
}

/** Model to use for a harness: explicit override, then recipe default, then the harness's own default. */
export function resolveModel(recipe: Recipe, harness: HarnessId, override?: string): string | undefined {
  return override ?? (harness === "opencode" ? undefined : recipe.harness.models[harness]);
}

/** Variables the runtime provides for `${...}` references in recipe env values. */
export interface EnvContext {
  DEVBOX_ID: string;
  /** Public hostname of this devbox's endpoint, when known. */
  DEVBOX_HOST?: string;
  /** Suffix shared by all endpoint hosts of the provider/region, e.g. ".lambda-microvm.us-east-1.on.aws". */
  DEVBOX_HOST_SUFFIX?: string;
}

/** Expand `${NAME}` references; unknown names expand to "". */
export function expandEnv(env: Record<string, string>, ctx: EnvContext): Record<string, string> {
  const vars = ctx as unknown as Record<string, string | undefined>;
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, n: string) => vars[n] ?? "")]));
}
