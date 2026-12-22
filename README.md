![IceRoot Swap](banner.png)

# IceRoot Swap

## Status and Disclaimer

> **Unmaintained open-source reference — testnet hosting only.**
>
> - **Open source and forkable:** The source code in this repository is open source under the [MIT License](LICENSE) (excluding IceRoot brand assets; see [License and Branding](#license-and-branding)). Anyone is free to fork, modify, and self-host their own swap portal.
> - **Not maintained or endorsed:** This repository is provided **as is**, without warranty of any kind. It will **not** be maintained, updated, or supported by the IceRoot team (Mono Labs R&D LLC). The team does not operate, verify, or endorse any fork or third-party swap portal.
> - **Testnet-only hosting:** For testnet purposes, a temporary instance is hosted at `https://swap.iceroot.com`. That instance **will go offline once IceRoot mainnet launches**.
> - **No team-hosted mainnet portal:** The IceRoot team will **not** host a swap portal on mainnet. Anyone in the community is free to host their own swap portal using this code or a fork of it.

A self-hosted market for exchanging ROOT and IceRoot-native assets on the same chain. A taker shares a quote request, a maker signs exact terms, and the taker signs and submits one native `SWAP` transaction. Both transfers settle in that transaction under Heartwood's existing rules.

Share a private request link or publish unsigned terms on the public request board. Neither requires a wallet. Use a compatible Browser, Desktop or Mobile wallet to sign an offer or take one. Connection grants no signing authority. Review every action in the wallet. [Swap v1](docs/wallet-connect.md) specifies the protocol, approval screens, transport and mock wallet.

**Temporary test wallet.** Creating a test wallet puts the only key in this tab’s WebAssembly memory. Reloading or closing it deletes the key and you lose access to the tokens. Use test tokens only. The page never asks for a recovery phrase. Declining a wallet request never switches you to a test key.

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

## Request board

**Share privately** keeps the request or signed quote in the URL fragment. Share it only with the intended trader. You can also paste a v1 signed offer file into the take form. **Post public request** publishes exact terms, full asset IDs, network and deadlines. Anyone can browse, copy and filter requests by direction. Withdrawing and reposting is the only way to change the terms.

- At height H, choose a request expiry R from H + 2 through H + 720. The default is H + 120. The listing closes when H + 1 reaches R or two hours pass, whichever comes first.
- **Reply with quote** reverses the amounts. Choose an expiry E with H + 1 < E ≤ R. The default is the earlier of H + 30 and R. Block E − 1 is the last possible fill. A copied offer can remain usable after the two-hour limit if the chain stalls.
- **Anyone holding a signed offer can take it. No funds are reserved.** The host can read and use replies. The requester can forward them. Someone else can win after you submit. Terms, timing and connection details may identify you. Settlement publishes accounts and amounts.
- **View replies** opens the restricted inbox. Check the maker, full IDs, amounts, expiry and fee. A connected wallet submits once. A test wallet submits through the page. On possible submission the page attempts withdrawal and starts tracking. If withdrawal fails, retry only withdrawal. Wait for finality before acting on a fill.
- **Withdraw request** closes the listing and removes all hosted replies. **Remove my reply** removes just your hosted copy. Neither revokes signatures, reverses trades or erases copies. Only the current tab has the independent inbox, withdrawal and removal secrets. Reloading or closing it loses access. Encrypted backups can outlast removal.

The board never holds funds, matches orders or submits transactions. Multiple replies can settle independently. Single-key accounts are supported. The page and server verify exact terms, network, witness, maker nonce, funds and deadlines before use. An unavailable board leaves private links and trade history available.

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
| `SWAP_BOARD_DB` | `board.sqlite` beside the demand database. Use a separate path on persistent storage, or `:memory:` for tests. |
| `SWAP_BOARD_KEY` | Set a separate random 32-byte secret as 64 lowercase hex digits before first start. Local development defaults to a new mode-0600 key beside the database, or an ephemeral key for memory storage. |
| `SWAP_BOARD_ORIGIN` | Exact public origin, e.g. `https://swap.iceroot.com`. Defaults to HTTPS with the request host, or HTTP on loopback. |
| `SWAP_BOARD_IP_HEADER` | Defaults to the socket peer. Set `x-real-ip` or `cf-connecting-ip` only if the trusted ingress overwrites that header and direct access is blocked. Shared networks can share limits. |
| `SWAP_BOARD_WRITES` | Set `off` to suspend new posts and replies. Reads, withdrawals, removals and tracking stay available. |

Serve an instance over HTTPS when other users access it. The relay and indexer should both have swaps and finality enabled. The service verifies that both upstreams report the configured chain identity. A host can customize the HTML, CSS, and browser interface independently of Heartwood. Note that Desktop and Mobile wallet deep links currently restrict the allowed production origin to `https://swap.iceroot.com` in `web/connect.mjs` and `wallet-relay.mjs`; self-hosted forks using a custom domain for native wallet links should update those origins (Browser extension connections and private swap links work on any HTTPS origin).

### Hosting, backups and rollback

Run a single process with a writable data directory. Use one replica for the SQLite stores and the in-memory wallet relay. Restarting cancels pending link exchanges. The relay only retains encrypted packets until collection, expiry, cancellation or restart. Desktop and Mobile use verified HTTPS links on the Swap origin. Without a verified OS association, paste or scan the same one-use link in a compatible wallet. The Browser extension needs an explicit site grant.

Public `GET /v1/requests` takes optional `giveAsset`, `wantAsset` and `cursor` filters and returns up to 25 listings. `POST /v1/requests` accepts up to 1 KiB. `POST /v1/requests/{id}/quotes` accepts up to 16 KiB. Allow up to 1,000 active listings and eight replies per listing, one per maker. Each source can post five requests and 20 replies per minute. The host also caps totals and concurrency. Observe `Retry-After` on throttling. Reuse the original delivery ID and payload on an uncertain delivery.

Private `GET /v1/requests/{id}/quotes`, `DELETE /v1/requests/{id}` and `DELETE /v1/requests/{id}/quotes/{reply}` use separate 256-bit bearer secrets. Keep these in memory. Send them only in authorization headers. Disable caching and exclude request bodies, credentials, addresses, full URLs and query strings from application, proxy and analytics logs. The service stores keyed permission digests, encrypts records with AES-256-GCM and rotates in-memory source buckets every minute. It purges on access, startup and every 45 seconds. Keyed duplicate markers expire at the original storage deadline.

Back up the persistent volume daily with a consistent snapshot. Keep the key in a separate secret store and restrict snapshot access and retention. For rollback, suspend writes, allow outstanding listings to close, then redeploy the previous image. Preserve the separate demand database. Prefer an empty board on recovery. Never bring a recent snapshot of the board online, as it may contain withdrawn replies. If restoring a board snapshot, wait at least two hours after capture, verify the clock and key, and check expiry cleanup in isolation before opening access. A rollback cannot cancel signed offers or submitted transactions.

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

Run `npm run test:browser` after installing Chromium to exercise the web app against a local chain fixture. To test Firefox or WebKit, install it with Playwright and set `SWAP_TEST_BROWSER=firefox` or `SWAP_TEST_BROWSER=webkit`. Run `node test/wallet-harness.mjs` for fresh signed protocol vectors.

For settlement, start a disposable Heartwood devnet and indexer with asset creation, swaps, and finality enabled. Point the swap app at those endpoints using the variables above. The test runner funds two fresh browser wallets using the devnet genesis fixture, creates two fixed-supply test assets, executes a ROOT/asset swap through the restricted inbox and an asset/asset swap by private link, checks balances and stale offers, and waits for the finalized JSON rows.

```sh
npx playwright install chromium
cargo +1.98.0 build --locked --example devnet_fund
SWAP_E2E_URL=http://127.0.0.1:3400 \
SWAP_RELAY_URL=http://127.0.0.11:27669/api \
SWAP_DEVNET_WALLETS=/path/to/devnet/genesis/wallets.json \
node test/devnet-e2e.mjs
```

Set `SWAP_CHROMIUM` to use an installed Chromium binary. The funding helper is for disposable loopback devnets only. A public testnet check requires separately funded test wallets, a second asset and active blocks. Use two isolated tabs. Post the unsigned request, reply from the other tab, review the reply and take once. Check withdrawal, both account nonces, both transfers, the exact taker fee and a single finalized row by offer ID. Never load a live wallet seed into the test runner.

## License and Branding

The source code in this repository is licensed under the [MIT License](LICENSE) (`MIT`), except for the IceRoot brand assets and third-party files listed in [REUSE.toml](REUSE.toml).

Third-party dependencies and bundled fonts keep their own licenses; see [NOTICE](NOTICE) and `web/brand/fonts/`.

The IceRoot name, wordmark, symbol, banner, and visual artwork (`banner.png`, `web/brand/*.png`, and `web/brand/*.webp`) are **all rights reserved** and are not covered by the MIT License. See [TRADEMARK.md](TRADEMARK.md). If you fork this code or host your own swap portal, choose a different name and remove or replace those brand assets so your portal is clearly independent of IceRoot and Mono Labs R&D LLC.
