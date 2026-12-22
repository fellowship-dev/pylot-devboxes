import {
  DevboxNotFoundError,
  DevboxProviderError,
  isDevboxId,
  isLiveDevbox,
  resolveIdPrefix,
  type DevboxInfo,
} from "@pylot-devboxes/core";
import { ResolutionReadExhausted, UserError, type OpsDeps } from "./context.js";

const RESOLUTION_READ_DELAYS_MS = [250, 500] as const;

export interface ResolvedDevbox {
  id: string;
  info?: DevboxInfo;
}

/**
 * Resolve a full id or unique prefix. A full id is one targeted read (transient
 * failures retried with bounded backoff); a prefix lists and prefers live boxes.
 */
export async function resolveDevbox(
  deps: Pick<OpsDeps, "provider" | "clock">,
  prefix: string,
  opts: { allowUnknown?: boolean } = {},
): Promise<ResolvedDevbox> {
  const provider = await deps.provider();
  if (isDevboxId(prefix)) {
    const id = prefix.toLowerCase();
    let info: DevboxInfo | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        info = await provider.get(id);
        break;
      } catch (err) {
        if (err instanceof DevboxNotFoundError) break;
        if (!(err instanceof DevboxProviderError) || err.kind !== "transient") throw err;
        const delay = RESOLUTION_READ_DELAYS_MS[attempt];
        if (delay === undefined) throw new ResolutionReadExhausted(err);
        await deps.clock.sleep(delay);
      }
    }
    if (info) return { id: info.devboxId, info };
    if (opts.allowUnknown) return { id };
    throw new UserError(`no devbox matches "${prefix}"`);
  }
  const all = await provider.list();
  // list() keeps terminated history; a prefix that matches live devboxes resolves among them first.
  const live = all.filter((d) => isLiveDevbox(d.state));
  const p = prefix.toLowerCase();
  const pool = live.some((d) => d.devboxId.toLowerCase().startsWith(p)) ? live : all;
  try {
    const id = resolveIdPrefix(prefix, pool.map((d) => d.devboxId));
    return { id, info: pool.find((d) => d.devboxId === id) };
  } catch (err) {
    if (opts.allowUnknown && isDevboxId(prefix)) return { id: prefix.toLowerCase() };
    throw new UserError((err as Error).message);
  }
}
