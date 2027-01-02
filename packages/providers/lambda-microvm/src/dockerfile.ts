import { DEFAULT_CLAUDE_CODE_VERSION, RUNTIME_PORT, repoPath, workloadSecretId, type Recipe } from "@pylot-devboxes/core";

/** Pinned harness CLI versions. Bump deliberately; they become Docker build args. */
export { DEFAULT_CLAUDE_CODE_VERSION };
export const DEFAULT_CODEX_VERSION = "0.162.1";
/**
 * Lambda's container base image for AL2023 MicroVMs, per
 * https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html#microvms-images-container-base
 */
export const DEFAULT_BASE_IMAGE = "public.ecr.aws/lambda/microvms:al2023-minimal";

/**
 * Image the devbox layer copies node (and npm) from. Any glibc-based Linux
 * can run this binary; musl (Alpine) bases cannot. Tag only, no digest, so
 * the builder pulls the variant for the build architecture.
 */
export const DEFAULT_NODE_IMAGE = "node:22-bookworm-slim";

/**
 * Static arm64 tini, run as PID 1 so orphaned processes are reaped (a node
 * PID 1 never reaps them). Downloaded from the pinned upstream release and
 * checked against its published sha256; the static build runs on any base,
 * including ones whose package repos lack tini (AL2023).
 */
export const TINI_VERSION = "v0.19.0";
export const TINI_URL = `https://github.com/krallin/tini/releases/download/${TINI_VERSION}/tini-static-arm64`;
export const TINI_SHA256 = "eae1d3aa50c48fb23b8cbdf4e369d0910dfc538566bfd09df89a774aa84a48b9";

/** Everything the provider adds lives under here. */
export const DEVBOX_DIR = "/opt/devbox";
/** Where the runtime bundle is unpacked in the image; the bundle's root `main.js` is the entry. */
export const RUNTIME_DIR = `${DEVBOX_DIR}/runtime`;
/** The parsed recipe (secret names only, never values), for the bake step. */
export const RECIPE_FILE = `${DEVBOX_DIR}/recipe.json`;
export const WORKSPACE_DIR = "/workspace";
/** The init the image runs as PID 1. */
export const TINI_BIN = `${DEVBOX_DIR}/bin/tini`;
/** Agent-facing PR helper (runtime bin), wrapped so it runs with the image's node from any PATH. */
export const DEVBOX_PR_BIN = `${DEVBOX_DIR}/bin/devbox-pr`;

/** Directories inside the code artifact zip (the Docker build context). */
export const BUNDLE_DIR = "runtime";
export const CONTEXT_DEVBOX_DIR = "devbox";
export const SOURCES_DIR = "sources";

export interface RenderDockerfileOptions {
  /** Used when the recipe sets neither image.dockerfile nor image.base. Default DEFAULT_BASE_IMAGE. */
  baseImage?: string;
  /** Image node is copied from. Default DEFAULT_NODE_IMAGE. */
  nodeImage?: string;
  claudeCodeVersion?: string;
  codexVersion?: string;
}

export interface DockerfileInput {
  recipe: Recipe;
  /** Contents of recipe.image.dockerfile (ImageBuildSpec.dockerfile). */
  dockerfile?: string;
  /**
   * The deployment's workload secret prefix. With recipe.bake.secrets the bake
   * script reads `<prefix><recipe>` with the build role; nothing else.
   */
  workloadSecretPrefix?: string;
  /** The bundle version the bake reads (ImageBuildSpec.bakeSecrets): recorded with the build, so what the image holds is known. */
  workloadSecretVersion?: string;
  /** DEVBOX_HOST_SUFFIX for the bake, so env like APP_DEVELOPMENT_HOSTS is right in the snapshot. */
  hostSuffix?: string;
}

export class DockerfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DockerfileError";
  }
}

const VERSION = /^[0-9A-Za-z.+-]+$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const SAFE_PATH = /^[A-Za-z0-9_.-]+$/;

/** Repo path usable as a directory name in the build context and under /workspace. */
export function assertSafePath(path: string): string {
  if (!SAFE_PATH.test(path) || path === "." || path === "..") throw new DockerfileError(`unsafe repo path "${path}"`);
  return path;
}

/** The first stage: the recipe's own Dockerfile verbatim, or FROM base + steps. */
function firstStage(input: DockerfileInput, opts: RenderDockerfileOptions): string[] {
  const { recipe } = input;
  if (recipe.image.dockerfile) {
    if (input.dockerfile === undefined) throw new DockerfileError(`recipe sets image.dockerfile "${recipe.image.dockerfile}" but its contents were not provided`);
    if (!/^\s*FROM\s/im.test(input.dockerfile)) throw new DockerfileError("recipe Dockerfile has no FROM");
    return [`# --- recipe Dockerfile (${recipe.image.dockerfile}) ---`, input.dockerfile.replace(/\s+$/, ""), "# --- end recipe Dockerfile ---"];
  }
  const base = recipe.image.base ?? opts.baseImage ?? DEFAULT_BASE_IMAGE;
  if (!IMAGE.test(base)) throw new DockerfileError(`base image "${base}" is not a plain image reference`);
  recipe.image.steps.forEach((line, i) => {
    if (/^\s*FROM\s/i.test(line)) throw new DockerfileError(`recipe image.steps[${i}]: FROM is not allowed; use image.base or image.dockerfile`);
  });
  return [
    `FROM --platform=linux/arm64 ${base}`,
    ...(recipe.image.steps.length ? ["# --- recipe image.steps ---", ...recipe.image.steps, "# --- end recipe steps ---"] : []),
  ];
}

/**
 * System tools the runtime needs (git, tar, CA certificates) and the
 * unprivileged `devbox` user, installed only when missing. Works on Debian/
 * Ubuntu (apt-get) and Amazon Linux/Fedora/RHEL (dnf, microdnf, yum);
 * al2023-minimal lacks useradd, so it gets shadow-utils.
 */
const SYSTEM_SETUP = [
  "RUN set -e; need=''; \\",
  "  command -v git >/dev/null 2>&1 || need=\"$need git\"; \\",
  "  command -v tar >/dev/null 2>&1 || need=\"$need tar\"; \\",
  "  [ -e /etc/ssl/certs/ca-certificates.crt ] || [ -e /etc/pki/tls/certs/ca-bundle.crt ] || need=\"$need ca-certificates\"; \\",
  "  id devbox >/dev/null 2>&1 || command -v useradd >/dev/null 2>&1 || command -v adduser >/dev/null 2>&1 || need=\"$need @useradd\"; \\",
  "  if [ -n \"$need\" ]; then \\",
  "    if command -v apt-get >/dev/null 2>&1; then \\",
  "      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $(echo $need | sed 's/@useradd/passwd/') && rm -rf /var/lib/apt/lists/*; \\",
  "    elif PM=\"$(command -v dnf || command -v microdnf || command -v yum)\"; then \\",
  "      \"$PM\" install -y $(echo $need | sed 's/@useradd/shadow-utils/') && \"$PM\" clean all; \\",
  "    else echo \"devbox layer: missing$need and no apt-get/dnf/microdnf/yum\" >&2; exit 1; fi; \\",
  "  fi; \\",
  "  id devbox >/dev/null 2>&1 || useradd --create-home devbox 2>/dev/null || adduser --disabled-password --gecos '' devbox; \\",
  `  mkdir -p ${WORKSPACE_DIR} ${DEVBOX_DIR}/bin && chown devbox:devbox ${WORKSPACE_DIR}`,
];

/**
 * The Dockerfile Lambda builds on top of its managed MicroVM base. Pure.
 *
 * The recipe owns the first stage (any glibc-based arm64 Linux); the provider
 * always appends the devbox layer: node, the harness CLIs, the `devbox` user,
 * the runtime and, for `source: bake`, the repo sources. Lambda starts the
 * CMD during the build and snapshots once /ready answers 200. For clone
 * recipes the runtime waits for /run; for bake recipes (DEVBOX_BAKE=1) it
 * starts services and runs bake.script first, so the snapshot captures them.
 *
 * PID 1 is tini, which reaps orphans and forwards signals to the runtime
 * only (no -g): the runtime's SIGTERM/SIGINT checkpoint path is unchanged,
 * and its services, agent and exec process groups are not signalled
 * directly. -s keeps reaping if a recipe ENTRYPOINT ends up as PID 1.
 */
export function renderDockerfile(input: DockerfileInput, opts: RenderDockerfileOptions = {}): string {
  const { recipe } = input;
  // Precedence: recipe pin, then provider option, then the tested default.
  const claude = recipe.harness.versions.claude ?? opts.claudeCodeVersion ?? DEFAULT_CLAUDE_CODE_VERSION;
  const codex = recipe.harness.versions.codex ?? opts.codexVersion ?? DEFAULT_CODEX_VERSION;
  for (const [what, v] of [
    ["claudeCodeVersion", claude],
    ["codexVersion", codex],
  ] as const) {
    if (!VERSION.test(v)) throw new DockerfileError(`${what} "${v}" is not a plain version`);
  }
  const installs = { claude: recipe.harness.install.includes("claude"), codex: recipe.harness.install.includes("codex") };
  const packages = [
    ...(installs.claude ? ['"@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"'] : []),
    ...(installs.codex ? ['"@openai/codex@${CODEX_VERSION}"'] : []),
  ];
  if (!packages.length) throw new DockerfileError("recipe installs no harness (harness.install is empty)");
  const nodeImage = opts.nodeImage ?? DEFAULT_NODE_IMAGE;
  if (!IMAGE.test(nodeImage)) throw new DockerfileError(`node image "${nodeImage}" is not a plain image reference`);

  const bake = recipe.source === "bake";
  const bakeLines: string[] = [];
  if (bake) {
    for (const spec of recipe.repos) {
      const p = assertSafePath(repoPath(spec));
      bakeLines.push(`COPY --chown=devbox:devbox ${SOURCES_DIR}/${p}/ ${WORKSPACE_DIR}/${p}/`);
    }
    const env = ["DEVBOX_BAKE=1"];
    if (recipe.bake.secrets && input.workloadSecretPrefix !== undefined) {
      let id: string;
      try {
        id = workloadSecretId(input.workloadSecretPrefix, recipe.name);
      } catch (err) {
        throw new DockerfileError(`bake secret: ${err instanceof Error ? err.message : String(err)}`);
      }
      env.push(`DEVBOX_BAKE_SECRET_ID=${id}`);
      if (input.workloadSecretVersion !== undefined) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(input.workloadSecretVersion)) throw new DockerfileError(`bake secret version "${input.workloadSecretVersion.slice(0, 80)}" is not a version id`);
        env.push(`DEVBOX_BAKE_SECRET_VERSION=${input.workloadSecretVersion}`);
      }
    }
    if (input.hostSuffix) {
      if (!/^[A-Za-z0-9.-]+$/.test(input.hostSuffix)) throw new DockerfileError(`host suffix "${input.hostSuffix}" has unexpected characters`);
      env.push(`DEVBOX_HOST_SUFFIX=${input.hostSuffix}`);
    }
    bakeLines.push(`ENV ${env.join(" ")}`);
  }

  return [
    `# Generated by @pylot-devboxes/provider-lambda-microvm for recipe "${recipe.name}". Do not edit.`,
    ...firstStage(input, opts),
    "# --- devbox layer (provider-owned; needs a glibc-based Linux) ---",
    "USER root",
    ...SYSTEM_SETUP,
    `COPY --from=${nodeImage} /usr/local/bin/node ${DEVBOX_DIR}/bin/node`,
    `COPY --from=${nodeImage} /usr/local/lib/node_modules/npm ${DEVBOX_DIR}/lib/node_modules/npm`,
    `ADD ${TINI_URL} ${TINI_BIN}`,
    `RUN echo "${TINI_SHA256}  ${TINI_BIN}" | sha256sum -c - && chmod 755 ${TINI_BIN}`,
    `ENV PATH=${DEVBOX_DIR}/bin:$PATH`,
    // Debian/AL2023 login shells reset Docker ENV PATH through /etc/profile.
    // Keep the provider toolchain available without replacing distro paths.
    `RUN mkdir -p /etc/profile.d && printf '%s\\n' 'case ":$PATH:" in *:${DEVBOX_DIR}/bin:*) ;; *) PATH=${DEVBOX_DIR}/bin:$PATH ;; esac' 'export PATH' > /etc/profile.d/devbox-path.sh && chmod 644 /etc/profile.d/devbox-path.sh`,
    // Only the recipe's harness set (KTD12); ARGs only for installed CLIs, so the build cache stays stable.
    ...(installs.claude ? [`ARG CLAUDE_CODE_VERSION=${claude}`] : []),
    ...(installs.codex ? [`ARG CODEX_VERSION=${codex}`] : []),
    `RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js ${DEVBOX_DIR}/bin/npm \\`,
    ` && ln -sf ../lib/node_modules/npm/bin/npx-cli.js ${DEVBOX_DIR}/bin/npx \\`,
    ` && npm install -g --prefix ${DEVBOX_DIR} ${packages.join(" ")} \\`,
    " && npm cache clean --force",
    `COPY ${BUNDLE_DIR}/ ${RUNTIME_DIR}/`,
    `RUN printf '#!/bin/sh\\nexec ${DEVBOX_DIR}/bin/node ${RUNTIME_DIR}/dist/bin/devbox-pr.js "$@"\\n' > ${DEVBOX_PR_BIN} \\`,
    ` && chmod 755 ${DEVBOX_PR_BIN} && mkdir -p /usr/local/bin && ln -sf ${DEVBOX_PR_BIN} /usr/local/bin/devbox-pr`,
    `COPY ${CONTEXT_DEVBOX_DIR}/recipe.json ${RECIPE_FILE}`,
    ...bakeLines,
    `ENV DEVBOX_WORKSPACE=${WORKSPACE_DIR}`,
    `WORKDIR ${WORKSPACE_DIR}`,
    `EXPOSE ${RUNTIME_PORT}`,
    `CMD ["${TINI_BIN}", "-s", "--", "${DEVBOX_DIR}/bin/node", "${RUNTIME_DIR}/main.js"]`,
    "",
  ].join("\n");
}
