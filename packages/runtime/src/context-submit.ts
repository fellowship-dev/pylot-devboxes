/**
 * What the runtime reports about handing a private bundle (context or debug) to the broker. The outcome is the
 * broker's actual answer, never an assumption: an old broker (404), a missing grant (403), a server error, an
 * outage and "not stored" each get their own reason, and only a stored (or already stored) object is "stored".
 */
export interface SubmitOutcome {
  stored: boolean;
  reason?: string;
}

interface PostResult {
  stored: boolean;
  key?: string;
}

/** A transient failure (no status, or a 5xx) is worth one more try; a definite refusal is not. */
function transient(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === undefined || status >= 500;
}

export function brokerSubmitter<B>(post: (bundle: B) => Promise<PostResult>): (bundle: B) => Promise<SubmitOutcome> {
  const once = async (bundle: B): Promise<SubmitOutcome> => {
    const r = await post(bundle);
    if (r.stored) return { stored: true };
    // The create-only write found this version already there: it is stored.
    if (r.key) return { stored: true, reason: "already_stored" };
    return { stored: false, reason: "not_stored" };
  };
  const classify = (err: unknown): SubmitOutcome => {
    const status = (err as { status?: number })?.status;
    if (status === 404) return { stored: false, reason: "broker_unsupported" };
    if (status === 403 || status === 401) return { stored: false, reason: "access_denied" };
    return { stored: false, reason: status ? `broker_${status}` : "unreachable" };
  };
  return async (bundle) => {
    try {
      return await once(bundle);
    } catch (err) {
      if (!transient(err)) return classify(err);
      try {
        return await once(bundle);
      } catch (again) {
        return classify(again);
      }
    }
  };
}
