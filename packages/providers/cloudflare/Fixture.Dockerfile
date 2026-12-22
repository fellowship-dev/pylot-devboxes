# syntax=docker/dockerfile:1
# Build with fixture/ as context. Deploy only by the resulting image digest.
FROM node:22-trixie-slim
ARG FIXTURE_REVISION
RUN printf '%s\n' "$FIXTURE_REVISION" | grep -Ex '[0-9a-f]{40}' >/dev/null && \
    test "${#FIXTURE_REVISION}" = 40 && printf '%s\n' "$FIXTURE_REVISION" >/opt/revision && \
    useradd --create-home --user-group devbox && install -d -o devbox -g devbox /opt/fixture
WORKDIR /opt/fixture
COPY --chown=devbox:devbox Gemfile Gemfile.lock app.rb config.ru hook.sh seed.sql walk.cjs browser.json browser-lock.json ./
# Debian's ssl-cert package can initialize a machine-local key. Never persist
# build-host TLS keys in the image. Local fixture connections use loopback.
RUN --mount=type=tmpfs,target=/etc/ssl/private \
    apt-get update && apt-get install -y --no-install-recommends git tini util-linux && \
    bash hook.sh install && test -x /usr/bin/setpriv && test -x /usr/bin/tini && \
    (cd / && dpkg-query --control-show libgnutls30t64 md5sums | \
      grep -E '  usr/lib/x86_64-linux-gnu/libgnutls[.]so[.]30[.][0-9]+[.][0-9]+$' | md5sum --check --strict -) && \
    sha256sum /usr/lib/x86_64-linux-gnu/libgnutls.so.30.* >/opt/gnutls.sha256 && \
    test "$(wc -l </opt/gnutls.sha256)" -eq 1 && chmod 0444 /opt/gnutls.sha256
# Workers explicitly select the builder, verifier or consumer entrypoint.
ENTRYPOINT ["/bin/false"]
