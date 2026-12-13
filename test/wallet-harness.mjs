// Offline test wallet. No relay credentials or real account keys needed.
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {wire} from '../web/connect.mjs';

const methods = ['signSwapOffer', 'takeSwapOffer'];

function insist(ok) {
  if (!ok) throw new Error('Invalid or stale Swap v1 request.');
}

export function mockWallet({network, origin, kind, account, approve, sign, take}) {
  let session;
  const seen = new Set();

  async function respond(params, claim = async () => {}) {
    const {digest, ...data} = params;
    const {requestId, sessionId, method, payload} = data;
    wire.checkRequest(params, origin, kind);
    insist(['network', 'genesisHash', 'chainId'].every((key) => params[key] === network[key]));
    insist(digest === await wire.digestOf(data) && !seen.has(requestId));
    seen.add(requestId);
    const connect = method === 'connectSwap';
    if (!connect) insist(session?.sessionId === sessionId && params.account === account);
    const allowed = await approve(structuredClone(params));
    wire.checkRequest(params, origin, kind);
    await claim();
    wire.checkRequest(params, origin, kind);

    const reply = {
      requestId, digest, account: allowed ? account : params.account,
      network: params.network, chainId: params.chainId, genesisHash: params.genesisHash,
      result: {error: 'rejected'},
    };
    if (allowed) {
      if (connect) reply.result = {methods};
      else if (method === 'signSwapOffer') reply.result = await sign(payload);
      else reply.result = await take(payload);
    }

    const pair = kind === 'browser' ? null : connect
      ? await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign', 'verify'])
      : session.pair;
    if (allowed && connect) session = {sessionId, pair};
    if (pair) {
      reply.publicKey = wire.hex(await crypto.subtle.exportKey('raw', pair.publicKey));
      reply.signature = wire.hex(await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'},
        pair.privateKey, wire.signatureInput(reply)));
    }
    return reply;
  }

  return {
    provider: {
      isIceRoot: true, swapVersion: 1,
      request({method, params}) {
        insist(kind === 'browser' && params.method === method);
        return respond(structuredClone(params));
      },
    },
    async openLink(url) {
      const link = new URL(url);
      insist(kind === 'desktop' || kind === 'mobile');
      insist(link.origin === origin && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin));
      insist(url === origin + '/wallet/' + kind + link.hash && /^#v1\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(link.hash));
      const [, walletToken, secret] = link.hash.split('.');
      const requestId = await wire.sha(walletToken);
      const key = await wire.keyFor(secret);
      const {packet, claimToken} = await wire.relay(origin, 'POST', 'request', walletToken, {});
      const request = await wire.open(key, 'request', requestId, packet);
      insist(request.requestId === requestId);
      const response = await respond(request, () => wire.relay(origin, 'POST', 'claim', claimToken, {}));
      await wire.relay(origin, 'POST', 'response', claimToken, {
        packet: await wire.seal(key, 'response', requestId, response),
      });
      return response;
    },
    respond,
  };
}

// Produce genuine, unfunded offers on an isolated chain for cross-language codec checks.
async function vectors() {
  const signer = await import('../web/signer/swap_signer.js');
  const module = await readFile(new URL('../web/signer/swap_signer_bg.wasm', import.meta.url));
  await signer.default({module_or_path: module});
  const config = {network: 'devnet', chainId: 27668, genesisHash: '7'.repeat(64)};
  const network = JSON.stringify(config);
  const origin = 'http://127.0.0.1:3400';
  const maker = new signer.TestWallet();
  const taker = new signer.TestWallet();
  const terms = {giveAsset: 'a'.repeat(64), giveAmount: '500', wantAsset: '0'.repeat(64),
    wantAmount: '2000000000000000000', expiryHeight: 130, makerNonce: '0'};
  const fees = {minFee: '1000000', witnessAllowance: 0, addonBytes: 0};
  const result = {config, origin, height: 100, fees, browser: [], desktop: [], mobile: []};

  for (const kind of ['browser', 'desktop', 'mobile']) {
    let offer;
    for (const actor of [maker, taker]) {
      const wallet = mockWallet({
        origin, kind, network: config, account: actor.address(),
        approve: async () => true,
        sign(payload) {
          const body = maker.sign_quote(network, JSON.stringify({...payload, carryKey: true}));
          const {offerId} = JSON.parse(signer.verify_quote(network, body));
          return {offerId, offerFile: signer.offer_file(network, body)};
        },
        take(payload) {
          const body = signer.offer_body(network, payload.offerFile);
          const {offerId} = JSON.parse(signer.verify_quote(network, body));
          const {hash} = JSON.parse(taker.sign_take(network,
            JSON.stringify({body, takerNonce: payload.takerNonce, fees}), payload.fee));
          return {offerId, transactionId: hash, status: 'unknown'};
        },
      });
      const random = () => wire.hex(crypto.getRandomValues(new Uint8Array(32)));
      const sessionId = random();
      async function send(method, payload) {
        const data = {version: 1, kind, ...config, origin, sessionId, requestId: random(),
          expiresAt: Date.now() + 180_000, account: method === 'connectSwap' ? null : actor.address(),
          method, payload};
        const request = {...data, digest: await wire.digestOf(data)};
        const response = await wallet.respond(request);
        result[kind].push({request, response});
        return response.result;
      }
      await send('connectSwap', {});
      if (actor === maker) {
        offer = await send('signSwapOffer', terms);
      } else {
        const body = signer.offer_body(network, offer.offerFile);
        const {fee} = JSON.parse(taker.review_take(network, JSON.stringify({body, takerNonce: '1', fees})));
        await send('takeSwapOffer', {...offer, takerNonce: '1', fee});
      }
    }
  }
  maker.free();
  taker.free();
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await vectors(), null, 2));
}
