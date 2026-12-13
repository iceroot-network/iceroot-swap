# IceRoot Swap wallet connection v1

A connection shares one public account with the current Swap tab. It grants no signing authority. **Connect**, **Sign offer** and **Take offer** each require a fresh user action in the wallet. This protocol provides no general signing, login, transfer or key export method.

The page supports the browser provider and one-use HTTPS links for Desktop and Mobile. Each requires a wallet that implements v1. The temporary test wallet is a separate, explicit choice. Never switch to it after denial, expiry, unsupported methods or failed verification.

## Trying a connection

* **Browser.** In a compatible extension, open **Settings → Website access**, add `https://swap.iceroot.com`, and grant this exact site access in the browser. Open a fresh Swap tab and choose **Browser**. Finish any work in older tabs before reloading. Reloading loses a temporary key and access to restricted replies. The extension can register its existing provider and isolated bridge for this site using its optional site access. Removing the site ends pending requests and connections.
* **Desktop or Mobile.** Choose the wallet on Swap, keep that tab open and use **Open wallet**, scan with the wallet, or paste the complete link into its Swap screen. If the operating system opens a web page, return to the original tab and use **Copy link**. A link contains a private, single-use capability. Never forward it, post it, send it to a QR service or paste it into a website. Compare the eight hexadecimal digits on the two screens. Approve only a request you just started. Check the connected address against the wallet before using it. The page receives the result directly.
* **All wallets.** Review the network, account and exact action in the wallet. Never enter recovery words on Swap. If the wallet locks, the network changes or the session is lost, reconnect. Inspect the wallet's activity before attempting anything further after an interrupted take.

## Common request

All objects have exactly the named fields. Reject unknown and duplicate keys, coercion, unsupported versions and mismatched nested data. Strings containing IDs, hashes or cryptographic bytes use lowercase hex. The JSON request and response each fit in 32,768 UTF-8 bytes and 32,768 provider characters. Integers in the envelope are safe JSON integers. Base-unit amounts, fees and nonces in method payloads are canonical unsigned decimal **strings** without leading zeros. Never round a nonce through a floating-point number.

This is a fixed digest fixture. Use fresh random values and current time for real sessions.

```json
{
  "version": 1,
  "kind": "mobile",
  "account": null,
  "origin": "https://swap.iceroot.com",
  "method": "connectSwap",
  "network": "testnet",
  "genesisHash": "355df584875be7a1f2d5c581afc3e6cb161e70fc9ea114922336139c16a9f454",
  "chainId": 17668,
  "payload": {},
  "requestId": "3138bb9bc78df27c473ecfd1410f7bd45ebac1f59cf3ff9cfe4db77aab7aedd3",
  "sessionId": "4444444444444444444444444444444444444444444444444444444444444444",
  "expiresAt": 1800000000000,
  "digest": "5962e4c97ab71234c85687aa810f04853d5630e4aad060932775d2498d0fd9d9"
}
```

* `kind` is `browser`, `desktop` or `mobile`. Require the actual transport, a trusted origin and the wallet's own chain identity. Use the Testnet triple above. Local development builds may use an explicit HTTP loopback origin with chain ID 27668, network `devnet` and an independently configured 32-byte genesis hash. Never accept a relay URL, callback URL or chain override from a request.
* The tab generates a cryptographically random 32-byte `sessionId` per connection and a fresh 32-byte `requestId` per method. The latter is the SHA-256 of the ASCII hex wallet token for a native link. Use an independent random token for every link. Bind the session to the exact origin, kind, chain, selected account and current tab. Keep it in memory. The browser bridge also checks the actual tab and top-level document. A native wallet must see a matching previously approved session before handling a sign or take.
* `expiresAt` is Unix time in milliseconds, 180 seconds after request creation. Reject expired requests and deadlines over 185 seconds ahead, allowing five seconds of clock skew. Check again on approval and receipt. This wall clock limits the exchange. It never changes a signed offer's block expiry.
* For `canonical(object)`, recursively sort object keys by ascending ASCII, keep array order and serialize compactly as UTF-8 JSON with the escaping of JavaScript `JSON.stringify`. Fields use ASCII and safe integers. Preserve `offerFile` as an opaque string in this step, including any whitespace inside it. Compute `digest = hex(SHA-256(UTF8("iceroot.swap.request.v1\n" + canonical(request without digest))))`. Here and below `\n` means one LF byte. Recompute before review and approval. Display the first eight digits of the digest as a match code. The code helps identify the action. Verify the full digest in software.
* One active request per tab. Consume each request ID once, retaining a replay guard through its deadline. Invalidate pending work on lock, disconnect, navigation, loss of site permission or changes to account, network, terms or fee. Reject late or duplicate returns. Never retry signing or submitting automatically.

## Methods and results

The wallet reviews each action using the same trusted approval screen as a send. It displays the origin, match code, network and selected account. For trades it also shows the maker, both full asset IDs with verified units, exact send and receive amounts from the selected account's perspective, relevant nonces, expiry height, last possible fill block and the separate fee in tROOT. A ticker alone never identifies an asset.

### connectSwap

`account` is null, `payload` is `{}`. Choose and approve one single-key account. Return its canonical `tice1…` address in the response envelope and the following `result`.

```json
{"methods":["signSwapOffer","takeSwapOffer"]}
```

Both methods must be supported. A pre-existing website grant cannot skip this approval. All subsequent requests and successful responses use this same account.

### signSwapOffer

The payload is from the **maker's** perspective. For a board reply, the page has already inverted the request. A maker delivering 500 base units of asset A for 2 tROOT, at 18 native decimals, approves the following payload.

```json
{
  "giveAsset":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "giveAmount":"500",
  "wantAsset":"0000000000000000000000000000000000000000000000000000000000000000",
  "wantAmount":"2000000000000000000",
  "expiryHeight":130,
  "makerNonce":"0"
}
```

Assets are distinct known 32-byte IDs. All zeros identify the native asset. Both amounts are positive u128 values. The wallet independently derives the confirmed maker nonce N (u64), rejects N + 1 overflow and requires the supplied nonce to match. Verify the spendable balance and single-key policy. Carry the matching public key only for first use. Signing has zero chain fee.

Before approval show **“Anyone with this offer can take it. No funds are reserved. Another transaction can invalidate all your offers at this nonce.”** The host can use an offer delivered to an inbox. A recipient can forward it. Removing a reply or withdrawing its listing cannot revoke a signature. Another taker can win even after submission.

Sign exactly the approved native offer, using the Heartwood offer domain, chain ID and genesis. Return `result` with exactly `offerId` (32-byte hex) and `offerFile` (v1 JSON **text**). Never return a transaction or generic signature here. The page parses the file losslessly, recomputes the ID, verifies the maker witness and live state, and checks every field against the approved terms before sharing.

### takeSwapOffer

The exact payload and result shapes follow. Angle-bracket values below stand for the complete strings from a real offer or transaction. The [harness](../test/wallet-harness.mjs) emits complete examples.

```json
{
  "offerFile":"<verbatim v1 offer JSON text>",
  "offerId":"<64 lowercase hex digits>",
  "fee":"1000000",
  "takerNonce":"1"
}
```

The taker sends the maker's `want`, receives the maker's `give` and pays the separate native fee. Check the file and witness independently, recompute the ID, reject self-trades and verify the maker's current nonce, key state and balance. Require the wallet's own next taker nonce (positive u64) and fee (u128) to equal the request. Check both the spend and the fee up front, including their sum for a native spend. If anything changes, discard the approval.

Build the native group 3, type 11 SWAP locally. Reject transactions exceeding 32,768 bytes before approval. After explicit approval, sign, record the transaction ID locally **before broadcast** and submit once from the wallet. The connected page never calls `/v1/submit`. Return exactly this result, using `unknown` instead of `submitted` if broadcast may have happened and its outcome is uncertain.

```json
{"offerId":"<64 lowercase hex digits>","transactionId":"<64 lowercase hex digits>","status":"submitted"}
```

Track by chain, offer ID, taker and transaction ID. Submission is not finality. Distinguish an unseen transaction, inclusion, another taker's fill and finality. If inclusion disappears, resume tracking. A missing response after dispatch can mean a broadcast. Close the listing, preserve the receipt and block another take until reconciliation. Retry only a failed withdrawal.

### Offer file and live checks

* Use Heartwood's v1 file fields `version: 1`, `maker`, `makerNonce` (a JSON **integer** in this file), `expiryHeight` (u32 integer), `give` and `want` (each containing `assetId` and string `amount`), `offerId`, and `witness` (hex of the encoded witness section). Cap the file at 16,384 ASCII bytes. Use a lossless parser for its u64 nonce. Reject unsupported multisig, a mismatched carried key, extra fields and noncanonical terms. Verify the native signature separately from decoding. The offer ID covers the 141 unsigned bytes. It alone does not identify the chain or witness.
* The [signer](../signer/src/lib.rs) exports `offer_file(networkJson, bodyHex)`, `offer_body(networkJson, offerFile)` and `verify_quote(networkJson, bodyHex, registeredMakerKeyHexOrUndefined)`. The private `#quote` codec uses the same body. A successful round trip preserves the complete signed bytes.
* Recheck the wallet's configured network, live tip H, next-block swaps enablement, consensus pause, pending account activity, balances and keys at review and approval. Fail closed on unavailable or stale data. Accept an offer only when H + 1 < E, with checked u32 arithmetic. E − 1 is its last possible fill block. Never silently change E. The board additionally enforces E ≤ request expiry R and closes the listing at H + 1 ≥ R or two hours after posting. A copied signature can still be usable after the wall-clock limit.

## Common response

Return exactly `{requestId,digest,network,chainId,genesisHash,account,result}` for Browser. Copy the first five fields from the validated request. Return the selected account on success. Desktop and Mobile add exactly `publicKey` and `signature` as described below. Validate all fields, session, deadline, method-specific result and expected offer ID before accepting a return.

If the action definitely did not sign or broadcast, `result` can be `{"error":"rejected"}`, with `account` equal to the request's value. Other error values are `stale`, `locked`, `unavailable` and `unsupported`. Native wallets sign these responses too. Never use this error form after a possible broadcast. If no trusted session key remains, fail closed and let the page reconcile an unanswered take.

## Browser provider transport

The top-level provider advertises `window.iceroot.isIceRoot === true` and numeric `window.iceroot.swapVersion === 1`. This capability is separate from the general provider version. Call `await window.iceroot.request({method: request.method, params: request})` and resolve with the common response. Require the outer and inner method names to match.

1. The provider posts `{channel:"iceroot:provider:request",id,method,params}` to the exact `location.origin`. The bridge ID is a fresh UUID, separate from the Swap request ID.
2. The isolated bridge requires `event.source === window`, `window === window.top` and `event.origin === location.origin`. The extension verifies the actual sender's top frame, tab, document, URL, origin, site permission and connection on every call and before approval. Never derive identity solely from page fields.
3. Return `{channel:"iceroot:provider:response",id,ok:true,result:response}` to that exact origin. Before any signing or broadcast, a failed provider call may instead return `{channel:"iceroot:provider:response",id,ok:false,code,error}`. Codes 4001, 4100, 4200, 4901, 4902, 4903 and 4904 mean definite refusal. Use 4900 for transport uncertainty. The page treats an unanswered take as possibly broadcast.
4. The page posts `{channel:"iceroot:provider:swap-cancel",sessionId,requestId}` to the exact origin for cancellation. A null request ID disconnects that session. Apply the same sender checks, close the pending prompt and discard unapproved work. A cancel racing an approval cannot undo a broadcast. Never substitute sign-in, message signing or transfer requests.

## Desktop and Mobile transport

Use these exact HTTPS deep links, with no query, user information, redirects, extra segments or callback. The QR and copy controls contain the same short link. Large witnesses travel in encrypted packets.

```text
https://swap.iceroot.com/wallet/desktop#v1.<walletToken>.<secret>
https://swap.iceroot.com/wallet/mobile#v1.<walletToken>.<secret>
```

Require an exact, unmodified match for the wallet's platform and destination **before** making a network call. Never trust an arbitrary pasted host. Only enable automatic app opening with OS-verified destinations. Android requires a verified intent filter and matching production signing certificate fingerprint in `/.well-known/assetlinks.json`. Apple platforms require the associated domain entitlement and a matching signed app identifier and path in `/.well-known/apple-app-site-association`. Configure associations only for verified release identities. Until both sides support that association, or on a platform without verified links, accept the identical HTTPS link by in-wallet paste or scan. Each path serves static instructions in a browser. No custom scheme, external redirect or callback listener is required.

**Packet encoding.** Generate independent random 32-byte `walletToken`, `secret` and `pageToken` as 64-character hex strings per request. Keep `pageToken` in the originating tab. Use the decoded 32 bytes of `secret` as the AES-256-GCM key. Encrypt UTF-8 canonical JSON with a fresh random 12-byte IV per packet and a 16-byte authentication tag. Associated data is the ASCII string `iceroot.swap.v1.request.<requestId>` or `iceroot.swap.v1.response.<requestId>`, with the lowercase request ID substituted. Encode IV followed by ciphertext followed by tag using unpadded base64url. Reject noncanonical plaintext, failed authentication or oversize packets.

**Relay.** Use fixed same-origin paths below, JSON bodies with `Content-Type: application/json`, `Authorization: Bearer <token>`, no cookies, no cache, no redirects and no referrer. The web tab uses same-origin fetch and must send its exact Origin when starting the exchange. The native wallet uses its native HTTPS client without browser origin headers. The relay never needs the AES key. Treat all capability tokens as sensitive.

| Step | Method and path | Bearer | JSON body | Success |
| --- | --- | --- | --- | --- |
| Page creates a link | POST `/v1/wallet/start` | pageToken | `{requestId,expiresAt,packet}` | 201 `{"ready":true}` |
| Wallet retrieves once | POST `/v1/wallet/request` | walletToken | `{}` | 200 `{packet,claimToken}` |
| Wallet checks for cancellation immediately before acting | POST `/v1/wallet/claim` | claimToken | `{}` | 200 `{"claimed":true}` |
| Wallet returns one signed response | POST `/v1/wallet/response` | claimToken | `{packet}` | 200 `{"received":true}` |
| Page polls every 1.5 seconds | GET `/v1/wallet/response` | pageToken | none | 202 `{"pending":true}` or 200 `{packet}` once |
| Page cancels | DELETE `/v1/wallet/response` | pageToken | none | 200 `{"closed":true}` |

Recompute `requestId` from the token before decryption. Require it to match the decrypted request. Check the digest, method, origin, deadline and session before prompting. After approval and live checks, require a successful claim and check again before releasing any signature or broadcasting. A denial also claims before returning its signed error. Never act on a missing, duplicate or rejected claim. A claim does not lock any funds.

**Signed return.** On connect, create an ephemeral ECDSA P-256 key pair in the wallet. Keep the private key in memory, separate from all account keys. Set `publicKey` to 65 uncompressed SEC1 bytes (`04 || x || y`) in hex. Use ECDSA with SHA-256 over `UTF8("iceroot.swap.response.v1\n" + canonical(response including publicKey but excluding signature))`. Set `signature` to the lowercase hex of the raw 64-byte `r || s` signature, each component padded to 32 bytes, big-endian. Encrypt this response as specified above. Verify the connect signature and pin this key for all subsequent responses on the same connection. On an initial denial sign with a fresh key and discard it. Erase the session on lock or account change.

The first exchange relies on the private link and the user checking the destination, code and account. The session signature proves continuity with that first wallet. It does not prove account ownership or settlement. The native maker witness and the confirmed chain record provide those checks. An intercepted link may expose a request or let another party race the intended wallet. A native link alone cannot establish which person started it. Reject unexpected links even if they use the correct host.

The single-process relay retains encrypted packets only in memory until collection, cancellation, restart or expiry. A short-lived request ID marker prevents reopening a consumed link. The host sees connection metadata and packet sizes. Exclude URLs with fragments, bodies, request headers, tokens and account details from logs. The relay caps concurrent exchanges at 256 and rate-limits starts, claims, polls and returns separately. A 429 or 503 is never permission to repeat a signature or broadcast.

## Running the harness

From the repository root, after `npm ci` and `npm run build`, run the following commands.

```sh
node test/wallet-harness.mjs
node --test test/wallet.test.mjs
npx playwright install chromium
node --test test/wallet-browser.mjs
```

The first command prints a fresh JSON fixture with `config`, `origin`, `height`, `fees` and arrays named `browser`, `desktop` and `mobile`. Each contains four `{request,response}` pairs in order — maker connection, signed offer, taker connection and take receipt. The fixture creates two unfunded test keys, signs locally on an isolated development chain and never submits a transaction. It emits no secret key. Use the fixture creation time as the test clock or regenerate before the deadline. The `unknown` receipt exercises recovery.

To drive an adapter against the reference page, import `mockWallet({network, origin, kind, account, approve, sign, take})` from [the harness](../test/wallet-harness.mjs). Supply an approval callback taking a validated request and returning a boolean. The sign and take callbacks receive the exact method payload and return the corresponding result. Use `mock.provider.request({method,params})` for an extension, `mock.openLink(url)` for an encrypted exchange against a loopback server or `mock.respond(request)` for an isolated envelope test. The mock checks transport fields and delegates chain validation to the test callbacks. No mock is served to visitors. See [the browser test](../test/wallet-browser.mjs) for a local two-process example.
