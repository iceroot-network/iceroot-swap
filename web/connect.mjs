// IceRoot Swap v1. Only the wallet can build and submit a connected take.
const TESTNET = '355df584875be7a1f2d5c581afc3e6cb161e70fc9ea114922336139c16a9f454';
const SWAP = 'https://swap.iceroot.com';
const TTL = 180_000;
const MAX = 32768;
const errors = {
  rejected: 'The wallet declined this request.',
  stale: 'The wallet detected a change. Review the terms and account again.',
  unavailable: 'The wallet could not complete this request.',
  locked: 'Unlock the wallet and connect again.',
  unsupported: 'This wallet does not support Swap v1.',
};
const encode = (text) => new TextEncoder().encode(text);
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const bytes = (value) => Uint8Array.from(value.match(/../g), (pair) => Number.parseInt(pair, 16));
const sha = async (text) => hex(await crypto.subtle.digest('SHA-256', encode(text)));
const token = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const matches = (value, regex) => typeof value === 'string' && regex.test(value);
const id = (value) => matches(value, /^[a-f0-9]{64}$/);
const address = (value) => matches(value, /^tice1[a-z0-9]{58}$/);
const file = (value) => matches(value, /^[\x20-\x7e\n\r\t]{1,16384}$/);
const validUint = (value, bits) =>
  matches(value, /^(0|[1-9][0-9]{0,38})$/) && BigInt(value) < (1n << BigInt(bits));
const fields = (object, names) => object && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).length === names.length && names.every((name) => Object.hasOwn(object, name));

function check(ok) {
  if (!ok) throw new Error('Wallet request or response did not match. Check your wallet.');
}

function canonical(value) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

const fits = (value) => encode(JSON.stringify(value)).length <= MAX;
const local = (origin) => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
const nativeOrigin = (origin) => origin === SWAP || local(origin);
const digestOf = (request) => sha('iceroot.swap.request.v1\n' + canonical(request));
const signatureInput = (reply) => encode('iceroot.swap.response.v1\n' + canonical(reply));

function checkPayload(method, p) {
  if (method === 'connectSwap') return check(fields(p, []));
  if (method === 'signSwapOffer') {
    check(fields(p, ['giveAsset', 'giveAmount', 'wantAsset', 'wantAmount', 'expiryHeight', 'makerNonce']) &&
      id(p.giveAsset) && id(p.wantAsset) && p.giveAsset !== p.wantAsset &&
      [p.giveAmount, p.wantAmount].every((n) => validUint(n, 128) && n !== '0') &&
      validUint(p.makerNonce, 64) && p.makerNonce !== '18446744073709551615' &&
      Number.isSafeInteger(p.expiryHeight) && p.expiryHeight >= 2 && p.expiryHeight <= 0xffffffff);
    return;
  }
  check(method === 'takeSwapOffer' && fields(p, ['offerFile', 'offerId', 'fee', 'takerNonce']) &&
    file(p.offerFile) && id(p.offerId) && validUint(p.fee, 128) &&
    validUint(p.takerNonce, 64) && p.takerNonce !== '0');
}

function checkRequest(request, origin, kind) {
  check(fields(request, ['version', 'kind', 'sessionId', 'requestId', 'origin', 'expiresAt',
    'method', 'account', 'network', 'chainId', 'genesisHash', 'payload', 'digest']));
  check(request.version === 1 && ['browser', 'desktop', 'mobile'].includes(kind) && request.kind === kind &&
    request.origin === origin && (kind === 'browser' ? origin.startsWith('https://') || local(origin) : nativeOrigin(origin)) &&
    id(request.sessionId) && id(request.requestId) && id(request.digest) &&
    Number.isSafeInteger(request.expiresAt) && request.expiresAt > Date.now() && request.expiresAt <= Date.now() + TTL + 5000 &&
    (request.method === 'connectSwap' ? request.account === null : address(request.account)) &&
    ((request.network === 'testnet' && request.chainId === 17668 && request.genesisHash === TESTNET) ||
     (request.network === 'devnet' && request.chainId === 27668 && id(request.genesisHash) && local(origin))));
  checkPayload(request.method, request.payload);
  check(fits(request));
}

async function checkReply(reply, request, session) {
  const names = ['requestId', 'digest', 'account', 'network', 'chainId', 'genesisHash', 'result'];
  if (request.kind !== 'browser') names.push('publicKey', 'signature');
  check(fields(reply, names) && fits(reply));
  check(['requestId', 'digest', 'network', 'chainId', 'genesisHash'].every((key) => reply[key] === request[key]));
  if (request.kind !== 'browser') {
    const {publicKey, signature, ...rest} = reply;
    check(matches(publicKey, /^04[0-9a-f]{128}$/) && matches(signature, /^[0-9a-f]{128}$/) &&
      (!session.publicKey || session.publicKey === publicKey));
    const key = await crypto.subtle.importKey('raw', bytes(publicKey),
      {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
    check(await crypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, key,
      bytes(signature), signatureInput({...rest, publicKey})));
  }
  const r = reply.result;
  if (fields(r, ['error'])) {
    check(typeof r.error === 'string' && Object.hasOwn(errors, r.error) && reply.account === request.account);
    return;
  }
  check(address(reply.account) && (!request.account || reply.account === request.account));
  if (request.method === 'connectSwap') {
    check(fields(r, ['methods']) && Array.isArray(r.methods) && r.methods.length === 2 &&
      r.methods.includes('signSwapOffer') && r.methods.includes('takeSwapOffer'));
  } else if (request.method === 'signSwapOffer') {
    check(fields(r, ['offerId', 'offerFile']) && id(r.offerId) && file(r.offerFile));
  } else {
    check(fields(r, ['offerId', 'transactionId', 'status']) && r.offerId === request.payload.offerId &&
      id(r.transactionId) && ['submitted', 'unknown'].includes(r.status));
  }
}

function cipher(iv, direction, requestId) {
  return {name: 'AES-GCM', iv, additionalData: encode('iceroot.swap.v1.' + direction + '.' + requestId)};
}

async function seal(key, direction, requestId, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(cipher(iv, direction, requestId), key, encode(canonical(value)));
  const packet = new Uint8Array(12 + encrypted.byteLength);
  packet.set(iv);
  packet.set(new Uint8Array(encrypted), 12);
  return btoa(String.fromCharCode(...packet)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function open(key, direction, requestId, packet) {
  check(matches(packet, /^[\w-]{38,44000}$/));
  const raw = Uint8Array.from(atob(packet.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt(cipher(raw.slice(0, 12), direction, requestId), key, raw.slice(12));
  check(plain.byteLength <= MAX);
  const text = new TextDecoder('utf-8', {fatal: true}).decode(plain);
  const value = JSON.parse(text);
  check(canonical(value) === text);
  return value;
}

const keyFor = (secret) => crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function relay(origin, method, path, secret, body, signal) {
  const response = await fetch(origin + '/v1/wallet/' + path, {
    method, signal, mode: 'same-origin', cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'origin',
    keepalive: method === 'DELETE',
    headers: {Authorization: 'Bearer ' + secret, ...(body && {'Content-Type': 'application/json'})},
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Wallet link unavailable or expired. Check the original wallet.');
  const result = await response.json();
  if (method === 'DELETE') return result.closed === true && response.headers.get('X-Swap-Unclaimed') === '1';
  return result;
}

function pause(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 1500);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, {once: true});
  });
}

export function browserSupported(page = window) {
  return page.top === page && page.iceroot?.isIceRoot === true &&
    page.iceroot.swapVersion === 1 && typeof page.iceroot.request === 'function';
}

export function createWalletConnector({onLink, page = window}) {
  let active;
  let pending;

  function invalidate(session, requestId) {
    if (session?.kind === 'browser') {
      page.postMessage({channel: 'iceroot:provider:swap-cancel', sessionId: session.sessionId,
        requestId}, session.origin);
    }
  }

  async function run(session, method, payload) {
    if (pending) throw new Error('Finish the current wallet request first.');
    if (!session) throw new Error('Connect a wallet first.');
    if (session.kind === 'browser' && (!browserSupported(page) || page.iceroot !== session.provider)) {
      throw new Error('Add this site in Settings → Website access in a compatible browser wallet, then reload.');
    }
    const controller = new AbortController();
    const {signal} = controller;
    const job = pending = {controller, session};
    const timer = setTimeout(() => controller.abort(new Error('Wallet request expired. Check your wallet.')), TTL);
    let dispatched = false;
    let pageToken;

    function current() {
      signal.throwIfAborted();
      check(pending === job && page.top === page && page.location.origin === session.origin &&
        Date.now() < job.expiresAt);
    }

    async function exchange() {
      const {kind, sessionId, origin, network, chainId, genesisHash, account} = session;
      const walletToken = token();
      const requestId = job.requestId = await sha(walletToken);
      const expiresAt = job.expiresAt = Date.now() + TTL;
      const request = {version: 1, kind, origin, sessionId, requestId, expiresAt, network, chainId,
        genesisHash, account, method, payload: structuredClone(payload)};
      request.digest = await digestOf(request);
      checkRequest(request, origin, kind);
      const info = {kind, method, expiresAt, code: request.digest.slice(0, 8)};
      current();
      let reply;
      if (kind === 'browser') {
        onLink({...info, url: null});
        current();
        dispatched = true;
        reply = structuredClone(await session.provider.request({method, params: structuredClone(request)}));
      } else {
        const secret = token();
        const key = await keyFor(secret);
        const packet = await seal(key, 'request', requestId, request);
        pageToken = token();
        current();
        await relay(origin, 'POST', 'start', pageToken, {requestId, expiresAt, packet}, signal);
        current();
        dispatched = true;
        onLink({...info, url: origin + '/wallet/' + kind + '#v1.' + walletToken + '.' + secret});
        for (;;) {
          current();
          const result = await relay(origin, 'GET', 'response', pageToken, undefined, signal);
          if (!result.pending) {
            pageToken = null;
            reply = await open(key, 'response', requestId, result.packet);
            break;
          }
          await pause(signal);
        }
      }
      await checkReply(reply, request, session);
      current();
      if (Object.hasOwn(reply.result, 'error')) {
        dispatched = false;
        throw new Error(errors[reply.result.error]);
      }
      if (method === 'connectSwap') {
        active = {...session, account: reply.account, publicKey: reply.publicKey};
        return reply.account;
      }
      return reply.result;
    }

    try {
      return await Promise.race([exchange(), new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
      })]);
    } catch (error) {
      if (method === 'takeSwapOffer' && dispatched && pageToken) {
        const unclaimed = await relay(session.origin, 'DELETE', 'response', pageToken, undefined,
          AbortSignal.timeout(5000)).catch(() => false);
        pageToken = null;
        if (unclaimed) dispatched = false;
      }
      const refused = session.kind === 'browser' && [4001, 4100, 4200, 4901, 4902, 4903, 4904].includes(error?.code);
      if (signal.aborted && job.requestId) invalidate(session, job.requestId);
      const message = signal.aborted ? signal.reason.message : refused ? errors.rejected :
        error instanceof Error && Object.values(errors).includes(error.message) ? error.message :
        'The wallet did not return a matching response. Check your wallet.';
      throw Object.assign(new Error(message), {possibleBroadcast: method === 'takeSwapOffer' && dispatched && !refused});
    } finally {
      clearTimeout(timer);
      if (pageToken) {
        relay(session.origin, 'DELETE', 'response', pageToken, undefined, AbortSignal.timeout(5000)).catch(() => {});
      }
      pending = null;
      onLink(null);
    }
  }

  function cancel() {
    pending?.controller.abort(new Error('Wallet request cancelled. Check your wallet.'));
  }

  return {
    get account() { return active?.account ?? null; },
    get kind() { return active?.kind ?? null; },
    get busy() { return Boolean(pending); },
    async connect(kind, {network, chainId, genesisHash}) {
      if (active) throw new Error('Disconnect the current wallet first.');
      const session = {kind, origin: page.location.origin, sessionId: token(), network, chainId,
        genesisHash, account: null, provider: kind === 'browser' ? page.iceroot : null};
      return run(session, 'connectSwap', {});
    },
    signSwapOffer(terms) { return run(active, 'signSwapOffer', terms); },
    takeSwapOffer(terms) { return run(active, 'takeSwapOffer', terms); },
    cancel,
    disconnect() {
      cancel();
      invalidate(active, null);
      active = null;
    },
  };
}

// Reference wire primitives shared by the test wallet and page.
export const wire = {checkRequest, checkReply, digestOf, signatureInput, keyFor, open, seal, hex, sha, relay};
