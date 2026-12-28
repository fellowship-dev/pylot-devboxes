import type { DevboxProvider } from "@pylot-devboxes/core";
import type { CliConfig, ProviderName } from "./config.js";

/**
 * The only file that knows concrete provider packages. Each exports
 * `createProvider(options)` (core's ProviderFactory). They are imported
 * dynamically so the rest of the CLI and its tests never load AWS SDKs or
 * microsandbox's native addon.
 */

export type Importer = (specifier: string) => Promise<Record<string, unknown>>;

export const PROVIDER_PACKAGES: Record<ProviderName, string> = {
  "lambda-microvm": "@pylot-devboxes/provider-lambda-microvm",
  microsandbox: "@pylot-devboxes/provider-microsandbox",
};

/** Check only the local host, without loading the optional native SDK. */
export async function checkLocalWorkspaceHost(): Promise<void> {
  const provider = await import(PROVIDER_PACKAGES.microsandbox) as { checkMicrosandboxHost(): Promise<string> };
  await provider.checkMicrosandboxHost();
}

/** Provider options from the CLI config. */
export function providerOptions(config: CliConfig): Record<string, unknown> {
  if (config.provider === "microsandbox") {
    const stateDir = process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR;
    return stateDir ? { stateDir } : {};
  }
  const missing = (["region", "bucket", "executionRoleArn"] as const).filter((k) => !config[k]);
  if (missing.length) throw new Error(`provider lambda-microvm needs ${missing.join(", ")} (see: pylot devbox config)`);
  const { region, bucket, executionRoleArn, buildRoleArn, namespace, workloadSecretPrefix } = config;
  return { region, bucket, executionRoleArn, ...(buildRoleArn ? { buildRoleArn } : {}), ...(namespace ? { namespace } : {}), ...(workloadSecretPrefix ? { workloadSecretPrefix } : {}) };
}

export interface LoadProviderOptions {
  importer?: Importer;
  warn?: (m: string) => void;
  /** lambda-microvm: the quota and image-memory cache directory (KTD10), under the CLI state dir. */
  quotaCacheDir?: string;
  /** lambda-microvm: the region profile's memoryQuotaMiB, used when Service Quotas is not readable. */
  memoryQuotaMiB?: number;
}

export async function loadProvider(config: CliConfig, opts: LoadProviderOptions = {}): Promise<DevboxProvider> {
  const quota =
    config.provider === "lambda-microvm"
      ? { ...(opts.quotaCacheDir ? { quotaCacheDir: opts.quotaCacheDir } : {}), ...(opts.memoryQuotaMiB ? { memoryQuotaMiB: opts.memoryQuotaMiB } : {}) }
      : {};
  const options = { ...providerOptions(config), ...quota, onWarning: opts.warn ?? (() => {}) };
  const pkg = PROVIDER_PACKAGES[config.provider];
  let mod: Record<string, unknown>;
  try {
    mod = await (opts.importer ?? ((s) => import(s)))(pkg);
  } catch (err) {
    throw new Error(`provider "${config.provider}" is not available (${pkg}): ${(err as Error).message}`);
  }
  if (typeof mod.createProvider !== "function") throw new Error(`${pkg} does not export createProvider()`);
  return (mod.createProvider as (o: unknown) => DevboxProvider)(options);
}
