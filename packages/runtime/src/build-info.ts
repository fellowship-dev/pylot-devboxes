import { readFile } from "node:fs/promises";

/** Reported when the runtime runs unbundled (tests, a workspace checkout). */
export const DEV_RUNTIME_VERSION = "0.0.0-dev";

/** Written by the CLI's runtime bundler next to the runtime's modules (dist/build-info.json). */
export const BUILD_INFO_URL = new URL("./build-info.json", import.meta.url);

/** The version stamped at bundle time, else DEV_RUNTIME_VERSION. */
export async function readBuildVersion(url: URL = BUILD_INFO_URL): Promise<string> {
  try {
    const info = JSON.parse(await readFile(url, "utf8")) as { version?: unknown };
    return typeof info.version === "string" && info.version ? info.version : DEV_RUNTIME_VERSION;
  } catch {
    return DEV_RUNTIME_VERSION;
  }
}
