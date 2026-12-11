#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
cargo +1.98.0 build --locked --release --lib --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/signer --out-name swap_signer \
  target/wasm32-unknown-unknown/release/iceroot_swap_signer.wasm
