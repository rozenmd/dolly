FROM docker.io/cloudflare/sandbox:1.0.3 AS sandbox-tools
FROM docker.io/oven/bun:1.4.4 AS bun-tools
FROM node:24-trixie-slim
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
COPY --from=bun-tools /usr/local/bin/bun /usr/local/bin/bun
# node owns /usr/local/bin so setup can put the repository's pinned pnpm/yarn/bun on PATH.
# Commands run in a login bash, whose skeleton ~/.bash_logout would run clear_console on every `exit`.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 python3-yaml python-is-python3 iproute2 curl ripgrep jq file util-linux procps tini zstd && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /workspace /run/sandbox && chown node:node /workspace /run/sandbox && chmod 700 /run/sandbox \
    && chown node:node /usr/local/bin \
    && rm -f /home/node/.bash_logout
COPY container/checkout.sh /usr/local/lib/dolly-checkout.sh
COPY container/setup.py /usr/local/lib/dolly-setup.py
COPY container/dependency_cache.py /usr/local/lib/dependency_cache.py
COPY container/package_manager.py /usr/local/lib/package_manager.py
COPY container/dolly-npx /usr/local/lib/dolly-npx
COPY container/node_runtime.py /usr/local/lib/node_runtime.py
COPY container/toolchains.py /usr/local/lib/toolchains.py
COPY container/keys/ /usr/local/lib/dolly-keys/
COPY container/exec.py /usr/local/lib/dolly-exec.py
COPY container/preview.py /usr/local/lib/dolly-preview.py
USER node
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["sleep", "infinity"]
