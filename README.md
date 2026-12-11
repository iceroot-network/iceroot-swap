# IceRoot Swap

A self-hosted starter for exchanging ROOT and IceRoot-native assets on the same chain. A taker shares a quote request, a maker signs exact terms, and the taker signs and submits one native `SWAP` transaction. Both transfers settle in that transaction under Heartwood's existing rules.

The browser creates disposable, single-key test wallets with the ML-DSA codec and signer from the public Heartwood testnet release. Keys live in WebAssembly memory for the life of the tab. The server proxies public chain data and relays signed swap transactions. Requests and signed quotes travel as shareable links whose terms live in the URL fragment. The public JSON feed shows finalized trades.

## Run against public testnet

Prerequisites are Node.js 22.13 or newer, Rust 1.98, the Rust WebAssembly target, and the matching wasm-bindgen CLI.

```sh
npm ci
rustup toolchain install 1.98.0
rustup target add --toolchain 1.98.0 wasm32-unknown-unknown
cargo +1.98.0 install wasm-bindgen-cli --version 0.2.129 --locked
npm run build
npm test
npm start
```

Open `http://127.0.0.1:3400`. Use two separate browser tabs and create a test wallet in each. Fund the addresses with test ROOT and supply the relevant test assets. Keep each tab open after funding. Sign a quote in the maker's tab, paste it into the taker's tab, and review the amounts, full asset IDs, maker, expiry height, and network fee before approving.

The test signer accepts the pinned public testnet genesis or an explicitly configured devnet. The app requires active native swaps and block production for trading. Rebuilding against a different network requires intentionally updating the chain binding. This build is for testing with disposable funds.

## Configure a self-hosted instance

| Variable | Default / behavior |
| --- | --- |
| `SWAP_HOST` | `127.0.0.1`. Change when placing the service behind a reverse proxy. |
| `PORT` | `3400`. |
| `SWAP_NETWORK` | `testnet`. Set `devnet` to use a disposable local Heartwood network. |
| `SWAP_GENESIS_HASH` | Required on devnet. Use the hash from the devnet manifest. |
| `SWAP_RELAY_URL` | `https://api-testnet.iceroot.com/api`. Required on devnet. |
| `SWAP_INDEXER_URL` | `https://api-testnet.iceroot.com/indexer/api`. Required on devnet. |
| `SWAP_FEED_URL` | `/v1/swaps`. Optionally set the full URL of a compatible IceRoot history feed. |
| `SWAP_DEMAND_DB` | `.local/demand.sqlite`. Use a persistent path for a hosted instance, or `:memory:` for disposable tests. |

Serve an instance over HTTPS when other users access it. The relay and indexer should both have swaps and finality enabled. The service verifies that both upstreams report the configured chain identity. A host can customize the HTML, CSS, and browser interface independently of Heartwood.

## Trade feed

```sh
curl 'http://127.0.0.1:3400/v1/swaps?limit=10'
```

`GET /v1/swaps` supports `limit`, `offset`, `min_block`, `max_block`, `offer_id`, `maker`, and `taker`. The response includes the network, genesis hash, indexer height, finalized height, rows, and `next_offset`. Each row includes the transaction and block IDs, both accounts, and both asset amounts as decimal strings in base units. Pagination is newest first. Fix `max_block` to the first response's finalized height if you need a stable snapshot across pages. The feed allows cross-origin reads and caps results at the lower finalized height reported by the relay and indexer. It returns an error when finality is unavailable.

The app checks the indexer separately for a submitted swap and shows inclusion and finality as distinct states. If a previously visible inclusion disappears from the indexed chain, the app reports that change. The app relies on the configured IceRoot endpoints for its view of the canonical chain and finality.

The markets page charts the price paid in the quote asset per unit of the base asset. It uses finalized swaps in either direction and starts with the latest 100 finalized swaps across the chain. Use **Load older swaps** to extend that window. The asset list is searchable by name, symbol, or asset ID, and its fill counts use the same loaded history.

## Buy interest

Choose a native asset in **Buy interest** and click **Publish interest** to add a signal to the public 24-hour count. Each signal expires 24 hours after submission. Submitting again from the same browser for the same asset during that window leaves the count and expiry unchanged. The board measures voluntary signals. Browser storage resets or additional browsers can generate new signals, so use these counts as an indication of interest.

The app generates a random identifier for each asset and chain only when a signal is published. It stores a hash of that identifier with the asset, chain, and expiry on the server, and prunes expired records when the board is read or updated. Wallet addresses, amounts, and private quote links stay out of the demand feed. All of this happens off-chain.

`GET /v1/demand` returns the chain identity, an `as_of` timestamp in milliseconds, the 24-hour window, and an array of `{asset_id, count}` entries. Counts belong to the app instance that receives the signals. A self-hosted instance uses its own database and applies a basic write limit.

## Quotes and liquidity

Liquidity comes from the makers who provide quotes. Each quote names a fixed amount of two native assets. A smaller fill uses a new quote for the smaller amounts. Anyone with a valid signed quote can attempt to take it. Share it with the intended counterparty and use short expiry heights where practical.

A quote is tied to the maker's current nonce, an expiry block, and the chain. Quoting does not reserve assets. A confirmed fill advances the maker's nonce and invalidates other quotes signed at that nonce on the current chain. Expiry and nonce checks follow the chain's canonical state. A reorganization above finality can change that state, so wait for finality before taking external action on a fill. The taker pays the existing network fee in ROOT.

## Browser end-to-end check

Start a disposable Heartwood devnet and indexer with asset creation, swaps, and finality enabled. Point the swap app at those endpoints using the variables above. The test runner funds two fresh browser wallets using the devnet genesis fixture, creates two fixed-supply test assets, executes ROOT/asset and asset/asset swaps, checks balances and stale offers, and waits for the finalized JSON rows.

```sh
npx playwright install chromium
cargo +1.98.0 build --locked --example devnet_fund
SWAP_E2E_URL=http://127.0.0.1:3400 \
SWAP_RELAY_URL=http://127.0.0.11:27669/api \
SWAP_DEVNET_WALLETS=/path/to/devnet/genesis/wallets.json \
node test/devnet-e2e.mjs
```

Set `SWAP_CHROMIUM` to use an installed Chromium binary. Use a fresh local devnet for each run because test asset symbols are fixed. A live public testnet fill additionally needs funded test wallets, two available assets, and block production.

The production wallet integration is separate. It will need an explicit offer-signing and swap-signing approval interface. The prototype uses existing Heartwood operations and relay/indexer APIs, so it requires no changes to consensus, validators, the current wallets, or the explorer.
