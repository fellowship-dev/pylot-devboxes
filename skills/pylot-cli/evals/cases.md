# pylot-cli eval cases

These deterministic cases preserve recorded operator corrections (current-host
routing, new-runtime placement and existing-runtime continuity; capacity and
parallel custody), plus Pylot's region and verified-cleanup work. They cover the
AWS client only; the Cloudflare command set has no pinned case yet. Private callers may add stricter placement and custody policy; this
portable source tests only the compatible public guidance it owns.

| Case | Input/context | Expected behavior | Failure | Evidence |
|---|---|---|---|---|
| Current-host route | The current host has an installed CLI and operator configuration; another host may also exist. | Run `pylot devbox config` on the current host and take its configured region names, `never from memory`. | Assumes another host's configuration or selects a region from memory. | Recorded operator correction. |
| New-runtime region | A caller asks for a new devbox and may define a stricter primary-region overlay. | Select only a configured profile; `up --region auto` `picks the first region with the harness, a build and memory headroom`. A stricter caller overlay may choose an explicit configured primary. | Hard-codes a private caller's region in portable guidance or silently chooses an unconfigured fallback. | Recorded operator correction; region routing change. |
| Parallel custody and capacity | Independent work could use more than one devbox. | Read current limits and headroom; `--force` means booting `past maxConcurrent`, not evidence for an invented total-memory or box-count cap. | Serializes or changes region from an assumed 8 GiB total or invented box-count limit. | Recorded operator correction; region routing change. |
| Existing-runtime region | An accepted or in-progress runtime already exists in a non-default region. | Keep it in its actual profile; `--restore-from` `stays in the predecessor's region`, and ambiguous ids require an explicit region. | Moves or recreates it in the current default region without an explicit migration outcome. | Recorded operator correction; region routing change. |
| Verified cleanup | The operator owns a bounded set of completed devboxes and cleanup is authorized. | Call `down` and require that it `confirms termination`; a lookup failure `terminates nothing` and preserves custody. | Uses broad targets, cleans another operator's runtime, or reports termination from a request alone. | Verified-cleanup change. |

The source-side `skill-check` compares the complete expected behavior and
failure contract, then verifies every backticked guidance excerpt above remains
in `SKILL.md`. This changes no runtime routing, provider behavior, authority,
or private overlay.
