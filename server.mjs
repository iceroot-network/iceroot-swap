import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBoard } from './board.mjs';
import { createWalletRelay } from './wallet-relay.mjs';
import { createDemandStore, DemandCapacityError } from './demand-store.mjs';

const TESTNET_GENESIS = '355df584875be7a1f2d5c581afc3e6cb161e70fc9ea114922336139c16a9f454';
const HEX_ID = /^[0-9a-f]{64}$/;
const BROWSER_ID = /^[0-9a-f]{32}$/;
const ADDRESS = /^tice1[0-9a-z]{58}$/;
const DEMAND_WINDOW_MS = 60_000;
const DEMAND_WRITES_PER_MINUTE = 120;
const WEB = {
  '/brand/swap-v2.png': ['brand/swap-v2.png', 'image/png'],
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/brand/borealis.webp': ['brand/borealis.webp', 'image/webp'],
  '/brand/alpine.webp': ['brand/alpine.webp', 'image/webp'],
  '/market.css': ['market.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/brand-fonts.css': ['brand-fonts.css', 'text/css; charset=utf-8'],
  '/brand/iceroot-symbol.png': ['brand/iceroot-symbol.png', 'image/png'],
  '/brand/iceroot-wordmark.png': ['brand/iceroot-wordmark.png', 'image/png'],
  '/brand/market-glacier.webp': ['brand/market-glacier.webp', 'image/webp'],
  '/board.mjs': ['board.mjs', 'text/javascript; charset=utf-8'],
  '/board.css': ['board.css', 'text/css; charset=utf-8'],
  '/connect.mjs': ['connect.mjs', 'text/javascript; charset=utf-8'],
  '/wallet.css': ['wallet.css', 'text/css; charset=utf-8'],
  '/qr.mjs': ['../node_modules/qrcode-generator/dist/qrcode.mjs', 'text/javascript; charset=utf-8'],
  '/wallet.mjs': ['wallet.mjs', 'text/javascript; charset=utf-8'],
  '/wallet/desktop': ['wallet.html', 'text/html; charset=utf-8'],
  '/wallet/mobile': ['wallet.html', 'text/html; charset=utf-8'],
  '/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/markets.mjs': ['markets.mjs', 'text/javascript; charset=utf-8'],
  '/market-data.mjs': ['market-data.mjs', 'text/javascript; charset=utf-8'],
  '/demand.css': ['demand.css', 'text/css; charset=utf-8'],
  '/demand.mjs': ['demand.mjs', 'text/javascript; charset=utf-8'],
  '/protocol.mjs': ['protocol.mjs', 'text/javascript; charset=utf-8'],
  '/signer/swap_signer.js': ['signer/swap_signer.js', 'text/javascript; charset=utf-8'],
  '/signer/swap_signer_bg.wasm': ['signer/swap_signer_bg.wasm', 'application/wasm'],
};

for (const filename of [
  'hanken-grotesk-latin-400-normal.woff2',
  'hanken-grotesk-latin-500-normal.woff2',
  'hanken-grotesk-latin-600-normal.woff2',
  'hanken-grotesk-latin-700-normal.woff2',
  'geist-mono-latin-400-normal.woff2',
  'geist-mono-latin-500-normal.woff2',
  'Hanken-Grotesk-LICENSE.txt',
  'Geist-Mono-LICENSE.txt',
]) {
  const path = 'brand/fonts/' + filename;
  WEB['/' + path] = [path, filename.endsWith('.woff2') ? 'font/woff2' : 'text/plain; charset=utf-8'];
}

class HttpError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function apiBase(value, label) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash) {
    throw new Error(label + ' must be an HTTP(S) API base URL');
  }
  return url.href.replace(/\/$/, '');
}

export function readConfig(env = process.env) {
  const network = env.SWAP_NETWORK ?? 'testnet';
  if (!['testnet', 'devnet'].includes(network)) throw new Error('Choose testnet or devnet');
  const devnet = network === 'devnet';
  const genesisHash = devnet ? env.SWAP_GENESIS_HASH : TESTNET_GENESIS;
  if (!HEX_ID.test(genesisHash)) throw new Error('Set SWAP_GENESIS_HASH for your devnet');
  if (devnet && (!env.SWAP_RELAY_URL || !env.SWAP_INDEXER_URL)) {
    throw new Error('Set SWAP_RELAY_URL and SWAP_INDEXER_URL for your devnet');
  }
  const feed = env.SWAP_FEED_URL ? apiBase(env.SWAP_FEED_URL, 'SWAP_FEED_URL') : '/v1/swaps';
  return {
    network, genesisHash, chainId: devnet ? 27668 : 17668,
    displayName: devnet ? 'Local devnet' : 'IceRoot testnet',
    relay: apiBase(env.SWAP_RELAY_URL ?? 'https://api-testnet.iceroot.com/api', 'SWAP_RELAY_URL'),
    indexer: apiBase(env.SWAP_INDEXER_URL ?? 'https://api-testnet.iceroot.com/indexer/api', 'SWAP_INDEXER_URL'),
    feed,
    demandDb: env.SWAP_DEMAND_DB ?? '.local/demand.sqlite',
    boardDb: env.SWAP_BOARD_DB,
    boardKey: env.SWAP_BOARD_KEY,
    boardOrigin: env.SWAP_BOARD_ORIGIN,
    boardIpHeader: env.SWAP_BOARD_IP_HEADER,
    boardWrites: env.SWAP_BOARD_WRITES !== 'off',
  };
}

function writeJson(response, status, body, publicFeed = false) {
  if (publicFeed) response.setHeader('Access-Control-Allow-Origin', '*');
  response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  response.end(JSON.stringify(body));
}

async function readJson(request, maxLength = 68000) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'Send application/json');
  }
  if (Number(request.headers['content-length']) > maxLength) {
    throw new HttpError(413, 'Request body too large');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxLength) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

// Browser lookups keep account and transaction references out of request URLs.
// GET remains available to existing clients.
async function lookup(request, url, keys) {
  if (request.method === 'GET') return url.searchParams;
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin') throw new HttpError(403, 'Use the Swap page');
  const input = await readJson(request, 512);
  if (url.search || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.entries(input).some(([key, value]) => !keys.includes(key) || typeof value !== 'string')) {
    throw new HttpError(400, 'Invalid lookup');
  }
  return new URLSearchParams(input);
}

// Group temporary IPv6 addresses by /64. A mapped IPv4 address shares the
// corresponding IPv4 budget. Ignore forwarding chains, ports and zone IDs.
function sourceBucket(address) {
  if (!address || address.length > 45 || address.includes('%')) return null;
  const version = isIP(address);
  if (version !== 6) return version === 4 ? address : null;
  const normalized = new URL('http://[' + address + ']').hostname.slice(1, -1);
  const [prefix, suffix] = normalized.split('::');
  const left = prefix ? prefix.split(':') : [];
  const right = suffix ? suffix.split(':') : [];
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  if (words.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return words.slice(6).map((s) => Number.parseInt(s, 16)).flatMap((n) => [n >> 8, n & 255]).join('.');
  }
  return words.slice(0, 4).join(':');
}

function parameter(value, regex, name) {
  if (typeof value !== 'string' || !regex.test(value)) {
    throw new HttpError(400, 'Invalid ' + name);
  }
  return value;
}

function uint(value, fallback, min, max, name) {
  if (value === null) return fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new HttpError(400, 'Invalid ' + name);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new HttpError(400, 'Invalid ' + name);
  }
  return number;
}

function historyFilters(query) {
  const filters = {
    limit: uint(query.get('limit'), 25, 1, 100, 'limit'),
    offset: uint(query.get('offset'), 0, 0, 1000000, 'offset'),
    min_block: uint(query.get('min_block'), 1, 1, 0xffffffff, 'min_block'),
    max_block: uint(query.get('max_block'), 0xffffffff, 1, 0xffffffff, 'max_block'),
  };
  if (filters.min_block > filters.max_block) throw new HttpError(400, 'Invalid block range');
  for (const [field, pattern] of [['offer_id', HEX_ID], ['maker', ADDRESS], ['taker', ADDRESS]]) {
    if (query.has(field)) filters[field] = parameter(query.get(field), pattern, field);
  }
  return filters;
}

// Only the v1 SWAP header (format 1, group 3, type 11) is forwarded. Heartwood validates the body.
function isSwapEnvelope(raw) {
  return typeof raw === 'string' && raw.length >= 128 && raw.length <= 65536 &&
    /^(?:[0-9a-f]{2})+$/.test(raw) && raw.startsWith('01030000000b00');
}

export function makeServer(config = readConfig(), fetcher = fetch) {
  const network = {
    network: config.network, chainId: config.chainId, genesisHash: config.genesisHash,
    displayName: config.displayName,
  };
  const network_identifier = {blockchain: 'iceroot', network: config.network};
  const demandDb = config.demandDb ?? ':memory:';
  let demand;
  let demandWindowStart = Date.now();
  let demandWrites = 0;

  function demandStore() {
    if (demand) return demand;
    try {
      if (demandDb !== ':memory:') mkdirSync(dirname(demandDb), {recursive: true, mode: 0o700});
      demand = createDemandStore(demandDb);
      return demand;
    } catch {
      throw new HttpError(503, 'Interest board is temporarily unavailable. Try again shortly.');
    }
  }

  function limitDemandWrites(response) {
    const now = Date.now();
    if (now < demandWindowStart || now - demandWindowStart >= DEMAND_WINDOW_MS) {
      demandWindowStart = now;
      demandWrites = 0;
    }
    if (demandWrites >= DEMAND_WRITES_PER_MINUTE) {
      response.setHeader('Retry-After', String(Math.ceil((demandWindowStart + DEMAND_WINDOW_MS - now) / 1000)));
      throw new HttpError(429, 'Too many interest submissions. Try again shortly.');
    }
    demandWrites++;
  }

  async function upstream(base, path, values = {}, acceptRefusal = false) {
    let reply;
    let data;
    try {
      // Some relays allow just one asset or account reader at a time.
      // Retry only explicit read contention, within the original timeout.
      const signal = AbortSignal.timeout(7500);
      const lookup = ['/asset', '/asset/list', '/account/details'].includes(path);
      for (let attempt = 0; ; attempt++) {
        reply = await fetcher(base + path, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({network_identifier, ...values}),
          signal, redirect: 'error',
        });
        data = await reply.json();
        if (!lookup || attempt === 2 || reply.status !== 503 || data.retriable !== true || data.code !== 6001) break;
        await delay(50 * (attempt + 1) + Math.random() * 50, undefined, {signal});
      }
    } catch {
      throw new HttpError(502, 'IceRoot endpoint unavailable');
    }
    if (!reply.ok && !(acceptRefusal && reply.status === 422 && Array.isArray(data.invalid))) {
      if (path === '/swap/list' && reply.status === 503 && data.retriable === true) {
        const retryAfter = reply.headers.get('retry-after');
        throw new HttpError(503, 'Trade history is catching up. Try again shortly.', retryAfter);
      }
      const status = reply.status === 404 ? 404 : 502;
      const reason = typeof data.message === 'string' ? data.message : 'IceRoot request failed';
      throw new HttpError(status, reason);
    }
    return {status: reply.status, data};
  }

  async function status(base, requireFinality, requireFresh = false) {
    const {data} = await upstream(base, '/network/status');
    const height = data.current_block_identifier?.index;
    const finalizedHeight = data.metadata?.finalized_height;
    if (data.genesis_block_identifier?.hash !== network.genesisHash ||
        data.metadata?.chain_id !== network.chainId) {
      throw new HttpError(502, 'IceRoot endpoint returned a different chain');
    }
    const validFinality = Number.isSafeInteger(finalizedHeight) &&
      finalizedHeight >= 1 && finalizedHeight <= height;
    if (!Number.isSafeInteger(height) || height < 1 || (requireFinality && !validFinality)) {
      throw new HttpError(503, 'IceRoot finality status is unavailable');
    }
    if (requireFresh && height > 1 && (!Number.isSafeInteger(data.current_block_timestamp) ||
        Math.abs(Date.now() - data.current_block_timestamp) > 120_000 || data.sync_status?.synced === false)) {
      throw new HttpError(503, 'IceRoot tip is stale. Wait for the relay to sync.');
    }
    return {height, finalizedHeight: validFinality ? finalizedHeight : null};
  }

  async function swapStatus() {
    const [chain, {data: features}, {data: stall}] = await Promise.all([
      status(config.relay, true, true),
      upstream(config.relay, '/network/configuration'),
      upstream(config.relay, '/finality/stall'),
    ]);
    if (chain.height > 0xffffffff || features.genesis_hash !== network.genesisHash ||
        features.chain_id !== network.chainId || (stall.enforced !== false &&
          !(stall.enforced === true && ['ok', 'stalled', 'paused'].includes(stall.level)))) {
      throw new HttpError(503, 'IceRoot swap status is unavailable');
    }
    const paused = stall.level === 'paused';
    return {...chain, paused, swapsEnabled: !paused && features.seedbed?.swaps === true};
  }

  async function assetDetails(asset_id) {
    await status(config.relay, false);
    const {data} = await upstream(config.relay, '/asset', {asset_id});
    return data.asset;
  }

  async function swaps(query, finalizedOnly) {
    const filters = historyFilters(query);
    const [index, relay] = await Promise.all([
      status(config.indexer, finalizedOnly), status(config.relay, finalizedOnly),
    ]);
    const finalizedHeight = relay.finalizedHeight === null || index.finalizedHeight === null
      ? null : Math.min(relay.finalizedHeight, index.finalizedHeight);
    filters.max_block = Math.min(filters.max_block, finalizedOnly
      ? finalizedHeight : Math.min(index.height, relay.height));
    const data = filters.min_block > filters.max_block
      ? {swaps: [], total_count: 0, next_offset: null}
      : (await upstream(config.indexer, '/swap/list', filters)).data;
    if (!Array.isArray(data.swaps) || data.swaps.some((row) => {
      const height = row.block_identifier?.index;
      return !Number.isSafeInteger(height) || height < filters.min_block || height > filters.max_block;
    })) {
      throw new HttpError(502, 'IceRoot indexer returned an invalid swap range');
    }
    return {
      network: network.network, chain_id: network.chainId, genesis_hash: network.genesisHash,
      indexed_height: index.height, finalized_height: finalizedHeight,
      swaps: data.swaps, total_count: data.total_count, next_offset: data.next_offset ?? null,
    };
  }

  function source(request) {
    const name = config.boardIpHeader;
    const forwarded = ['cf-connecting-ip', 'x-real-ip'].includes(name) ? request.headers[name] : null;
    return sourceBucket(forwarded) ?? sourceBucket(request.socket.remoteAddress) ?? 'unknown';
  }

  const board = createBoard({
    config, network, source, readJson, writeJson, HttpError, status, swapStatus, upstream,
    path: config.boardDb ?? (demandDb === ':memory:' ? ':memory:' : join(dirname(demandDb), 'board.sqlite')),
  });
  const walletRelay = createWalletRelay({readJson, writeJson, HttpError, source});
  const server = createServer({
    requestTimeout: 12_000, headersTimeout: 10_000, connectionsCheckingInterval: 2000,
  }, async (request, response) => {
    response.setHeader('Strict-Transport-Security', 'max-age=31536000');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    const connectOrigin = config.feed.startsWith('/') ? '' : ' ' + new URL(config.feed).origin;
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
      "style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'" + connectOrigin +
      "; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    let publicFeed = false;
    try {
      const url = new URL(request.url, 'http://local');
      const {pathname, searchParams} = url;
      const method = request.method;
      if (pathname === '/v1/requests' || pathname.startsWith('/v1/requests/')) {
        return await board.route(request, response, url);
      }
      if (pathname.startsWith('/v1/wallet/')) return await walletRelay(request, response, url);
      publicFeed = method === 'GET' && (pathname === '/v1/swaps' || pathname === '/v1/demand');
      if (method === 'GET' && pathname === '/v1/swaps') {
        return writeJson(response, 200, await swaps(searchParams, true), true);
      }
      if (method === 'GET' && pathname === '/v1/demand') {
        return writeJson(response, 200, {
          genesis_hash: network.genesisHash,
          chain_id: network.chainId,
          ...demandStore().snapshot(network.genesisHash),
        }, true);
      }
      if (method === 'POST' && pathname === '/v1/demand') {
        const site = request.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') {
          throw new HttpError(403, 'Publish interest from the IceRoot Swap page');
        }
        const payload = await readJson(request, 512);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
            Object.keys(payload).some((key) => key !== 'asset_id' && key !== 'browser_id')) {
          throw new HttpError(400, 'Expected an asset ID and browser token');
        }
        const id = parameter(payload.asset_id, HEX_ID, 'asset ID');
        const token = parameter(payload.browser_id, BROWSER_ID, 'browser token');
        limitDemandWrites(response);
        const asset = await assetDetails(id);
        if (asset?.currency?.metadata?.asset_id !== id) {
          throw new HttpError(502, 'IceRoot endpoint returned a different asset');
        }
        const result = demandStore().record(network.genesisHash, id, token);
        return writeJson(response, result.counted ? 201 : 200, result);
      }
      if (method === 'GET' && pathname === '/v1/config') {
        return writeJson(response, 200, {...network, feed: config.feed});
      }
      if (method === 'GET' && pathname === '/v1/status') {
        return writeJson(response, 200, await swapStatus());
      }
      if (method === 'GET' && pathname === '/v1/assets') {
        const offset = uint(searchParams.get('offset'), 0, 0, 1000000, 'offset');
        await status(config.relay, false);
        const {data} = await upstream(config.relay, '/asset/list', {limit: 100, offset});
        return writeJson(response, 200, data);
      }
      if (method === 'GET' && pathname === '/v1/asset') {
        const asset_id = parameter(searchParams.get('id'), HEX_ID, 'asset ID');
        return writeJson(response, 200, await assetDetails(asset_id));
      }
      if ((method === 'GET' || method === 'POST') && pathname === '/v1/account') {
        const params = await lookup(request, url, ['address']);
        const address = parameter(params.get('address'), ADDRESS, 'address');
        await status(config.relay, false);
        const {data} = await upstream(config.relay, '/account/details', {
          account_identifier: {address}, include_keys: true,
        });
        if (data.address !== address) throw new HttpError(502, 'IceRoot returned a different account');
        return writeJson(response, 200, data);
      }
      if (method === 'GET' && pathname === '/v1/fees') {
        await status(config.relay, false);
        const {data} = await upstream(config.relay, '/network/fees');
        return writeJson(response, 200, {
          minFee: data.fees.min_fee,
          witnessAllowance: data.fees.witness_allowance['ml-dsa-65'],
          addonBytes: data.fees.add_on_bytes.SWAP,
        });
      }
      if ((method === 'GET' || method === 'POST') && pathname === '/v1/activity') {
        const params = await lookup(request, url, ['offer_id', 'tx', 'taker']);
        const id = parameter(params.get('offer_id'), HEX_ID, 'offer ID');
        const hash = params.has('tx') ? parameter(params.get('tx'), HEX_ID, 'transaction ID') : null;
        const taker = params.has('taker') ? parameter(params.get('taker'), ADDRESS, 'taker') : null;
        if (!hash && !taker) throw new HttpError(400, 'Provide a transaction ID or taker');
        const result = await swaps(new URLSearchParams({offer_id: id, limit: '1'}), false);
        const [row] = result.swaps;
        if (!row) return writeJson(response, 200, {
          state: 'unseen', swap: null,
          finalizedHeight: result.total_count === 0 ? result.finalized_height : null,
        });
        if (row.offer_id !== id || !HEX_ID.test(row.transaction_identifier?.hash) ||
            (taker && !ADDRESS.test(row.taker))) throw new HttpError(502, 'IceRoot returned invalid swap details');
        const matches = (!hash || row.transaction_identifier.hash === hash) && (!taker || row.taker === taker);
        const finalized = result.finalized_height !== null &&
          row.block_identifier.index <= result.finalized_height;
        return writeJson(response, 200, {
          state: matches ? (finalized ? 'finalized' : 'included') : 'other-fill',
          swap: row, finalized,
        });
      }
      if (method === 'POST' && pathname === '/v1/submit') {
        const payload = await readJson(request);
        if (!isSwapEnvelope(payload?.transaction)) throw new HttpError(400, 'Expected a signed native SWAP');
        const chain = await swapStatus();
        if (chain.height < 2 || !chain.swapsEnabled) throw new HttpError(503, 'Native swaps are unavailable');
        const {status: code, data} = await upstream(config.relay, '/transaction/submit', {
          transactions: [{signed_transaction: payload.transaction}],
        }, true);
        return writeJson(response, code, data);
      }
      if ((method === 'GET' || method === 'HEAD') && Object.hasOwn(WEB, pathname)) {
        const [filename, contentType] = WEB[pathname];
        const bytes = await readFile(new URL('web/' + filename, import.meta.url));
        // Serve the client unchanged, including through edge proxies.
        response.setHeader('Cache-Control', 'no-store, no-transform');
        response.writeHead(200, {'Content-Type': contentType});
        return response.end(bytes);
      }
      throw new HttpError(404, 'Route not found');
    } catch (error) {
      if (error instanceof DemandCapacityError) {
        return writeJson(response, 503, {error: 'Interest board is full. Try again after older signals expire.'});
      }
      if (error.code === 'ENOENT') return writeJson(response, 404, {error: 'Run npm run build to enable the test signer'});
      if (error instanceof HttpError && error.retryAfter) response.setHeader('Retry-After', error.retryAfter);
      return writeJson(response, error.status ?? 500, {
        error: error instanceof HttpError ? error.message : 'Swap service unavailable',
      }, publicFeed);
    }
  });
  server.once('close', () => { board.close(); demand?.close(); });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = process.env.SWAP_HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 3400);
  makeServer().listen(port, host, () => console.log('IceRoot Swap listening at http://' + host + ':' + port));
}
