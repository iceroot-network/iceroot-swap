# Contributing

This repository is an **unmaintained open-source reference** under the [MIT License](LICENSE).

- Issues and pull requests are **not monitored or accepted** here.
- The IceRoot team (Mono Labs R&D LLC) will not maintain this code or host a mainnet swap portal.
- You may fork it, change it and host your own portal. Choose a new name and remove or replace the
  IceRoot brand assets listed in [TRADEMARK.md](TRADEMARK.md) and [REUSE.toml](REUSE.toml).

For the other IceRoot repositories, contributions are welcome:
[general rules](https://github.com/iceroot-network/.github/blob/prod/CONTRIBUTING.md).

## Checks for your fork

Node.js 22.13 or later, Rust 1.98.0 with the `wasm32-unknown-unknown` target, and
`wasm-bindgen-cli` 0.2.129, as the [README](README.md) says.

```sh
npm ci &&
npx playwright install chromium &&
cargo +1.98.0 fmt --check &&
cargo +1.98.0 clippy --locked --target wasm32-unknown-unknown --lib -- -D warnings &&
npm run build &&
npm test &&
npm run test:browser
```

There is no formatter or linter for the JavaScript.
