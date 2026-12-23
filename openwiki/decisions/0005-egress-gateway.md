---
type: decision
title: "ADR 0005: Egress gateway and secret placeholders"
---
# ADR 0005: Egress gateway and secret placeholders

Status: v1.5 (in-VM credential proxy) implemented 2026-10-12; the MITM egress gateway below remains deferred to v2; superseded in part by the 2026-10-17 amendment to [ADR 0003](0003-broker-trust-model.md#amendment-2026-10-17-signed-access-mode): the statements below that LLM credentials stay outside the VM describe the deferred proxy mode. In the shipped direct mode the model credential is inside the VM; see [what enters the VM](0003-broker-trust-model.md#what-enters-the-vm). The egress gateway is not built. Note added 2026-12-23; the record below is unchanged.

## Rollout
1. **v1: env vars.** The broker returns recipe secrets as environment variables at boot. LLM credentials already stay outside the VM (LLM proxy). Git tokens came from the credential helper.
2. **v1.5: in-VM credential proxy (implemented).** The runtime's root process runs a reverse proxy on `127.0.0.1`. Recipe secrets declared `SECRET: {proxy: {host, header?, scheme?, baseUrlEnv}}` stay in its memory; the agent and hooks get `<baseUrlEnv>=http://127.0.0.1:<port>/s/<SECRET>` and the proxy forwards to `https://<host>/…` with `<header>: <scheme> <value>` (default `authorization: Bearer`; `x-api-key` with no scheme also works). The same proxy carries git smart HTTP to github.com and `devbox-pr`'s pull requests, so no GitHub token reaches the agent (ADR 0003). It works for any client whose base URL can be changed, with no TLS interception and no kernel rules. It was first sketched as a broker-side route (`<broker>/v1/proxy/<name>`); running it in the VM instead keeps large git transfers off the broker's 15-minute streaming Lambda and adds no broker hop for secret traffic, while the values still never reach the agent.
3. **v2: egress gateway.** The design below. It is enforced, catches clients that cannot change their base URL, and adds an allowlist and an audit log.

Step 1 to 1.5 was a pre-1.0 breaking change in the recipe schema: `secrets` is either a list of names (all `env`, as before) or a map `NAME → "env" | {proxy: {…}}`, and `github: proxy | helper` selects how git authenticates (default `proxy`). A secret moves to step 3 when `hosts` is added.

What v1.5 does not do, and v2 does: it is not enforced (a client that ignores the base URL and calls the host directly simply has no credential; it is not blocked), it has no egress allowlist or audit log, and it cannot rewrite placeholders inside request bodies or for clients that cannot change their base URL.

## Context
ADR 0003 keeps provider credentials out of the VM: the broker's LLM proxy injects them. Since v1.5, GitHub tokens and recipe secrets marked `proxy` stay in the runtime's credential proxy too. Recipe secrets left as `env` still reach processes the agent controls: a prompt-injected agent can read them from its environment and exfiltrate them. And it can send data to any host.

## Decision
Every devbox runs an **egress gateway** inside the VM. Only the agent's traffic is forced through it.

- **Agent identity.** The harness runs as the unprivileged `devbox` user. The gateway runs as a separate system user. Kernel rules (`iptables -m owner --uid-owner devbox`) redirect all of `devbox`'s TCP egress to the gateway. Every other port is rejected for that user. The agent cannot change the rules, read the gateway's memory, or reach the network directly.
- **Placeholders, not secrets.** The agent's environment holds placeholders such as `STRIPE_KEY=devbox-secret:STRIPE_KEY:7f3a…`. The real values exist only in the gateway's memory, fetched from the broker.
- **Rewrite on the wire.** The gateway terminates TLS using a per-devbox CA that is installed in the VM trust store. It replaces each placeholder with its real value **only on requests to hosts allowed for that secret**, for example `STRIPE_KEY → api.stripe.com`. Rewriting covers headers, Basic auth and request bodies. A placeholder sent anywhere else stays a useless placeholder.
- **Git.** The agent never sees a GitHub token (already true with the v1.5 proxy). The gateway adds `Authorization` to `github.com` and `api.github.com` requests for the claimed repos, including clients that do not honour `insteadOf`.
- **Allowlist and audit.** Each recipe declares `egress.allow` (hosts or wildcards). Package registries and the broker are allowed by default. Everything else is denied. Every connection is logged (host, port, bytes, verdict, which secrets were injected) and exposed at `GET /v1/egress`, so egress can be monitored.
- **Recipe schema.** `secrets` entries gain a `hosts` list. Secrets without hosts cannot be injected in strict mode.

## Limits (by design)
- **Signing secrets cannot be placeholders.** HMAC and AWS SigV4 compute a signature inside the VM. For AWS, give the devbox scoped role credentials instead of keys.
- **Non-HTTP protocols are not rewritten.** Postgres, Redis and SMTP to remote hosts are allow or deny only. Local services in the VM do not need secrets.
- **Clients that pin certificates or ignore the system trust store fail closed.** Those hosts can be listed as passthrough, allowed but not rewritten.
- **This is containment inside one VM.** A kernel escape inside the guest defeats it.
- **Strict network mode is optional.** For network-level enforcement, route MicroVM egress through a VPC network connector to a central egress proxy. That requires always-on infrastructure, which the default deployment avoids.

## Unverified until the substrate validation
- That `iptables`/nftables owner matching works in the Lambda MicroVM guest kernel.
- HTTP/2 and WebSocket handling through the gateway.
- Latency overhead on package installs.
