# Immutable ARM64/glibc distro manifest, resolved from Debian 12.12-slim.
# The provider appends its pinned Node/native harness/runtime layer.
FROM --platform=linux/arm64 debian:12.12-slim@sha256:cb7b1727683aabf9d631a6a423091ed381058ec51be0f073974c69eaa48835cc
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ curl \
 && rm -rf /var/lib/apt/lists/*
