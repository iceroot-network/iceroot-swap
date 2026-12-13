import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createBoardStore } from './board-store.mjs';
import { checkFunds } from './web/protocol.mjs';

const hex = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const amount = (value) => typeof value === 'string' && /^[1-9][0-9]{0,38}$/.test(value) && BigInt(value) < 2n ** 128n;
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
const idRoute = /^\/v1\/requests(?:\/([0-9a-f]{64})(\/quotes(?:\/([0-9a-f]{64}))?)?)?$/;
// The native v1 offer has 141 unsigned bytes followed by its u8 witness count.
const witnessCountOffset = 141 * 2;
const unsignedFields = ['chainId', 'genesisHash', 'giveAsset', 'giveAmount', 'wantAsset', 'wantAmount',
  'expiryHeight', 'retryId', 'readDigest', 'withdrawDigest'];

// Per network source per minute, total per minute, simultaneous handlers.
// Closing a listing never waits behind a signature check or upstream request.
const budgets = {
  post: [5, 100, 8],
  reply: [20, 240, 4],
  browse: [120, 3000, 32],
  inbox: [30, 360, 4],
  remove: [60, 1000, 16],
};

let signer;
async function loadVerifier() {
  const module = await import('./web/signer/swap_signer.js');
  const bytes = await readFile(new URL('web/signer/swap_signer_bg.wasm', import.meta.url));
  await module.default({module_or_path: bytes});
  return module;
}

export function createBoard({config, network, path, source, readJson, writeJson, HttpError, status,
  swapStatus, upstream, now = Date.now}) {
  let store;
  let stopped = false;
  let started = now();
  let salt = randomBytes(32);
  const counts = new Map();
  const active = new Map();
  const unavailable = () => new HttpError(503, 'Request board unavailable. Please retry shortly.', '5');
  const badInput = () => new HttpError(400, 'Invalid request fields');
  const wrongTerms = () => new HttpError(400, 'Offer does not match this request');
  const stale = () => new HttpError(409, 'The offer is no longer usable');
  const getStore = () => store ??= createBoardStore({path, key: config.boardKey, network, HttpError, now});

  function rotate(time) {
    if (time < started || time - started >= 60_000) {
      started = time;
      counts.clear();
      salt = randomBytes(32);
    }
  }

  function budget(group, request) {
    const time = now();
    rotate(time);
    const [local, total, simultaneous] = budgets[group];
    const name = group + createHmac('sha256', salt).update(source(request)).digest('hex');
    if ((counts.get(name) ?? 0) >= local || (counts.get(group) ?? 0) >= total) {
      throw new HttpError(429, 'Request limit reached. Try again shortly.',
        String(Math.ceil((started + 60_000 - time) / 1000)));
    }
    counts.set(name, (counts.get(name) ?? 0) + 1);
    counts.set(group, (counts.get(group) ?? 0) + 1);
    if ((active.get(group) ?? 0) >= simultaneous) throw unavailable();
  }

  function localPage(request) {
    const {origin, host, 'sec-fetch-site': site} = request.headers;
    const scheme = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ? 'http:' : 'https:';
    const expected = config.boardOrigin || scheme + '//' + host;
    const same = origin === expected || (request.method === 'GET' && !origin && site === 'same-origin');
    if (!same || (site && site !== 'same-origin') || !host || new URL(expected).host !== host) {
      throw new HttpError(403, 'Use the Swap page for this request');
    }
  }

  function filters(params) {
    const giveAsset = params.get('giveAsset');
    const wantAsset = params.get('wantAsset');
    const cursor = params.get('cursor');
    for (const name of params.keys()) {
      if (!['giveAsset', 'wantAsset', 'cursor'].includes(name) || params.getAll(name).length !== 1) throw badInput();
    }
    if ((giveAsset !== null && !hex(giveAsset)) || (wantAsset !== null && !hex(wantAsset)) ||
        (giveAsset && giveAsset === wantAsset)) throw badInput();
    if (cursor === null) return {giveAsset, wantAsset, created: Number.MAX_SAFE_INTEGER, id: ''};
    const match = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cursor);
    if (!match || !Number.isSafeInteger(Number(match[1]))) throw badInput();
    return {giveAsset, wantAsset, created: Number(match[1]), id: match[2]};
  }

  // A missing or inconsistent relay is never reported as an empty board.
  async function relay(path, payload) {
    try {
      return (await upstream(config.relay, path, payload)).data;
    } catch (error) {
      if (path === '/asset' && error.status === 404) throw new HttpError(400, 'Choose two known assets');
      throw unavailable();
    }
  }

  async function assets(terms) {
    for (const asset_id of [terms.giveAsset, terms.wantAsset]) {
      const {asset} = await relay('/asset', {asset_id});
      if (asset?.currency?.metadata?.asset_id !== asset_id) throw unavailable();
    }
  }

  async function tip(trading = false) {
    let chain;
    try {
      chain = trading ? await swapStatus() : await status(config.relay, true, true);
    } catch {
      throw unavailable();
    }
    if (stopped || chain.height > 0xffffffff) throw unavailable();
    getStore().purge(chain.height);
    if (trading && (!chain.swapsEnabled || chain.height < 2)) {
      throw new HttpError(503, 'Native swaps are unavailable at this block', '10');
    }
    return chain.height;
  }

  async function post(input) {
    if (!fields(input, unsignedFields) || input.chainId !== network.chainId ||
        input.genesisHash !== network.genesisHash || input.giveAsset === input.wantAsset ||
        ![input.giveAsset, input.wantAsset, input.readDigest, input.withdrawDigest, input.retryId].every(hex) ||
        input.readDigest === input.withdrawDigest || !amount(input.giveAmount) || !amount(input.wantAmount) ||
        !Number.isInteger(input.expiryHeight) || input.expiryHeight < 3 || input.expiryHeight > 0xffffffff) {
      throw badInput();
    }
    const db = getStore();
    db.purge();
    if (!db.previous(input)) db.capacity();
    const height = await tip(true);
    const previous = db.previous(input);
    if (previous) return previous;
    const checkHeight = (h) => {
      if (input.expiryHeight < h + 2 || input.expiryHeight > h + 720) {
        throw new HttpError(400, 'Choose a deadline 2 to 720 blocks ahead');
      }
    };
    checkHeight(height);
    await assets(input);
    checkHeight(await tip());
    return db.post(input);
  }

  async function inspect(input, row) {
    let verifier;
    try {
      verifier = await (signer ??= loadVerifier());
    } catch {
      signer = undefined;
      throw unavailable();
    }
    let terms;
    try {
      terms = JSON.parse(verifier.inspect_quote(input.body));
    } catch {
      throw wrongTerms();
    }
    if (terms.offerId !== input.offerId || terms.giveAsset !== row.wantAsset ||
        terms.wantAsset !== row.giveAsset || terms.giveAmount !== row.wantAmount ||
        terms.wantAmount !== row.giveAmount || terms.expiryHeight > row.expiryHeight ||
        BigInt(terms.makerNonce) >= 2n ** 64n - 1n) throw wrongTerms();
    return terms;
  }

  async function verify(input, terms, height) {
    if (height + 1 >= terms.expiryHeight) throw stale();
    const account = await relay('/account/details', {
      account_identifier: {address: terms.maker}, include_keys: true,
    });
    if (account.address !== terms.maker || typeof account.exists !== 'boolean') throw unavailable();
    const auth = account.authentication;
    const firstUse = auth?.state === 'none' && account.nonce === '0' && !auth.key;
    const registered = auth?.state === 'key' && typeof auth.key === 'string' && /^[a-f0-9]{3904}$/.test(auth.key);
    if (!account.exists || account.nonce !== terms.makerNonce || account.nonce !== account.mempool_nonce ||
        !(firstUse || registered)) throw stale();
    try {
      checkFunds(account, terms.giveAsset, terms.giveAmount);
      const verifier = await signer;
      verifier.verify_quote(JSON.stringify(network), input.body, auth.key);
    } catch {
      throw stale();
    }
  }

  async function reply(parent, input) {
    if (!fields(input, ['body', 'offerId', 'retryId', 'removeDigest']) ||
        ![input.offerId, input.retryId, input.removeDigest].every(hex) ||
        typeof input.body !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(input.body) ||
        input.body.slice(witnessCountOffset, witnessCountOffset + 2) !== '01') throw badInput();
    const db = getStore();
    db.purge();
    const row = db.listing(parent);
    if (!db.previous(input, parent)) db.capacity(parent, input.offerId);
    const terms = await inspect(input, row);
    if (!db.previous(input, parent)) db.capacity(parent, input.offerId, terms.maker);
    const height = await tip(true);
    db.listing(parent);
    const previous = db.previous(input, parent);
    if (previous) return previous;
    if (terms.expiryHeight <= height + 1) throw stale();
    await Promise.all([assets(row), verify(input, terms, height)]);
    return db.reply(parent, input, terms, await tip());
  }

  async function inbox(parent, secret) {
    const db = getStore();
    db.purge();
    db.listing(parent, 'read', secret);
    let height = await tip(true);
    const {request, quotes} = db.inbox(parent, secret);
    if (!quotes.length) return {request, quotes, height, staleCount: 0};
    await assets(request);
    const usable = new Set();
    await Promise.all(quotes.map(async (quote) => {
      try {
        const terms = await inspect(quote, request);
        await verify(quote, terms, height);
        usable.add(quote.id);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 409)) throw error;
      }
    }));
    height = await tip();
    // A concurrent withdrawal or removal must win over an in-flight inbox read.
    const live = new Set(db.inbox(parent, secret).quotes.map((item) => item.id));
    const valid = quotes.filter((item) => live.has(item.id) && usable.has(item.id));
    return {request, quotes: valid, height, staleCount: quotes.length - valid.length};
  }

  async function handle(request, url) {
    const {pathname, searchParams} = url;
    const match = idRoute.exec(pathname);
    if (!match || url.hash || request.url.includes('#')) throw badInput();
    const [, parent, quotes, id] = match;
    const method = request.method;
    const group = method === 'GET' && !id ? (quotes ? 'inbox' : 'browse')
      : method === 'POST' && !id && (!parent || quotes) ? (parent ? 'reply' : 'post')
      : method === 'DELETE' && parent && (!quotes || id) ? 'remove' : null;
    if (!group || (url.search && !(group === 'browse' && !parent))) throw badInput();
    if (method !== 'POST' && (Number(request.headers['content-length']) || request.headers['transfer-encoding'])) {
      throw badInput();
    }
    if (group !== 'browse') localPage(request);
    budget(group, request);
    const secret = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization)?.[1];
    if ((group === 'inbox' || group === 'remove') && !secret) throw new HttpError(401, 'Missing permission');
    if (method === 'POST' && config.boardWrites === false) throw unavailable();
    active.set(group, (active.get(group) ?? 0) + 1);
    try {
      if (group === 'remove') return getStore().remove(parent, id, secret);
      if (group === 'inbox') return await inbox(parent, secret);
      if (group === 'post') return await post(await readJson(request, 1024));
      if (group === 'reply') return await reply(parent, await readJson(request, 16384));
      const args = filters(searchParams);
      const height = await tip(Boolean(parent));
      if (parent) return getStore().listing(parent);
      return {...getStore().list(args), height, chainId: network.chainId, genesisHash: network.genesisHash};
    } finally {
      active.set(group, active.get(group) - 1);
    }
  }

  async function sweep() {
    rotate(now());
    try {
      const db = getStore();
      db.purge();
      if (db.count()) await tip();
    } catch {
      // Wall-clock cleanup runs even if the relay is down. API reads fail closed.
    }
  }
  const timer = setInterval(sweep, 45_000);
  timer.unref();
  void sweep();

  return {
    async route(request, response, url) {
      try {
        const body = await handle(request, url);
        return writeJson(response, request.method === 'POST' ? 201 : 200, body);
      } catch (error) {
        throw error instanceof HttpError ? error : unavailable();
      }
    },
    close() {
      stopped = true;
      clearInterval(timer);
      store?.close();
    },
  };
}
