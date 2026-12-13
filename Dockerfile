FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS node

# Verify the official CLI before extracting it. Its version must match signer/Cargo.toml.
FROM node AS bindgen
WORKDIR /tools
RUN set -eu; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) sha=82d12bb940e2d4e72e0d5605387fc1b8ca179044e012b620f0ce4e7440e8320e ;; \
      aarch64) sha=2ed4351c35dd9440308bbb02767d47ea278efe851a52465300f3c94f5b6c2a87 ;; \
      *) exit 1 ;; \
    esac; \
    name="wasm-bindgen-0.2.129-$arch-unknown-linux-musl"; \
    wget -qO cli.tar.gz "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/0.2.129/$name.tar.gz"; \
    echo "$sha  cli.tar.gz" | sha256sum -c -; \
    tar xzf cli.tar.gz --strip-components=1 "$name/wasm-bindgen"

FROM rust:1.98.0-slim-bookworm@sha256:1469a27c125cb5a3aebfa4f4e4665d935b02fb72cc093b2c974b3d740e43f157 AS signer
WORKDIR /build
RUN rustup target add wasm32-unknown-unknown
COPY --from=bindgen /tools/wasm-bindgen /usr/local/bin/
COPY Cargo.toml Cargo.lock ./
COPY .cargo/config.toml .cargo/
COPY signer/ signer/
COPY scripts/build-signer.sh scripts/
RUN bash scripts/build-signer.sh

FROM node AS packages
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# All QR encoding runs locally in the browser. Only the databases require write access.
FROM node AS runtime
WORKDIR /app
COPY --from=packages /app/node_modules/qrcode-generator/dist/qrcode.mjs node_modules/qrcode-generator/dist/
COPY server.mjs demand-store.mjs board.mjs board-store.mjs wallet-relay.mjs ./
COPY scripts/start-service.sh ./
COPY web/ web/
COPY --from=signer /build/web/signer/swap_signer.js /build/web/signer/swap_signer_bg.wasm web/signer/
RUN mkdir -m 0700 /data && chown node:node /data
ENV NODE_ENV=production SWAP_HOST=0.0.0.0 SWAP_NETWORK=testnet SWAP_DEMAND_DB=/data/demand.sqlite
USER node
EXPOSE 3400
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT:-3400}/v1/demand" || exit 1
CMD ["sh", "start-service.sh"]
