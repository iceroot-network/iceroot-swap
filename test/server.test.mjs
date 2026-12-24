import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeServer, readConfig } from '../server.mjs';

const config = readConfig({SWAP_DEMAND_DB: ':memory:'});
const hash = '2'.repeat(64);
const offerId = '7'.repeat(64);
const assetId = '1'.repeat(64);
const row = {
  offer_id: offerId,
  transaction_identifier: {hash},
  block_identifier: {index: 6, hash: '8'.repeat(64)},
};

async function setup(t, changes = {}) {
  const calls = [];
  const model = {relayFinal: 8, indexerFinal: 5, relayTip: 10, indexerTip: 9, rows: [row], ...changes};
  const reply = (data, status = 200) => Response.json(data, {status});
  const server = makeServer({...config, demandDb: model.demandDb}, async (url, request) => {
    const input = JSON.parse(request.body);
    const indexed = url.startsWith(config.indexer);
    calls.push({url, input});
    assert.deepEqual(input.network_identifier, {blockchain: 'iceroot', network: 'testnet'});
    if (url.endsWith('/network/status')) {
      return reply({
        current_block_timestamp: Date.now(),
        current_block_identifier: {index: indexed ? model.indexerTip : model.relayTip},
        genesis_block_identifier: {hash: (indexed && model.otherChain) || config.genesisHash},
        metadata: {
          chain_id: config.chainId, finalized_height: indexed ? model.indexerFinal : model.relayFinal,
        },
      });
    }
    if (url.endsWith('/network/configuration')) return reply({
      chain_id: config.chainId, genesis_hash: config.genesisHash, seedbed: {swaps: true},
    });
    if (url.endsWith('/finality/stall')) return reply({enforced: true, level: model.level ?? 'ok'});
    if (url.endsWith('/swap/list')) {
      if (model.catchingUp) return Response.json({message: 'indexer_behind', retriable: true}, {
        status: 503, headers: {'Retry-After': '3'},
      });
      const rows = model.badIndex ? model.rows :
        model.rows.filter((swap) => swap.block_identifier.index <= input.max_block &&
          swap.block_identifier.index >= input.min_block && (!input.offer_id || input.offer_id === swap.offer_id));
      return reply({swaps: rows, total_count: rows.length});
    }
    if (url.endsWith('/asset')) {
      if (model.contention-- > 0) return reply({code: 6001, retriable: true}, 503);
      if (input.asset_id !== assetId) return reply({message: 'Asset not found'}, 404);
      return reply({asset: {currency: {metadata: {asset_id: assetId}}}});
    }
    if (url.endsWith('/transaction/submit')) {
      return reply({accepted: [], invalid: [{error: {details: {refusal: 'offer_nonce_mismatch'}}}]}, 422);
    }
    throw new Error('Unexpected upstream route ' + url);
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {get: (path, init) => fetch(base + path, init), model, calls};
}

test('finalized history uses the lower finality height, with CORS and a fixed block range', async (t) => {
  const {get, model, calls} = await setup(t);
  const before = await get('/v1/swaps?max_block=10');
  assert.equal(before.headers.get('access-control-allow-origin'), '*');
  assert.equal(before.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await before.json()).swaps, []);
  assert.equal(calls.at(-1).input.max_block, 5);
  model.indexerFinal = 7;
  const after = await get('/v1/swaps?offer_id=' + offerId);
  assert.deepEqual((await after.json()).swaps, [row]);
  assert.equal(calls.at(-1).input.max_block, 7);
});

test('an indexer catch-up response keeps its retry status and guidance', async (t) => {
  const {get, model} = await setup(t, {catchingUp: true});
  const path = '/v1/swaps?max_block=10';
  const busy = await get(path);
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('retry-after'), '3');
  assert.match((await busy.json()).error, /catching up.*try again/i);
  model.catchingUp = false;
  assert.equal((await get(path)).status, 200);
});

test('an unavailable interest database leaves the app and history available and can recover in place', async (t) => {
  const path = join(await mkdtemp(join(tmpdir(), 'swap-demand-')), 'demand.sqlite');
  t.after(() => rm(join(path, '..'), {recursive: true, force: true}));
  await writeFile(path, 'invalid database');
  const {get} = await setup(t, {demandDb: path});
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/v1/config')).status, 200);
  assert.equal((await get('/v1/swaps')).status, 200);
  const unavailable = await get('/v1/demand');
  assert.equal(unavailable.status, 503);
  assert.match((await unavailable.json()).error, /temporarily unavailable/);
  await rm(path);
  assert.deepEqual((await (await get('/v1/demand')).json()).signals, []);
});

test('feed rejects missing finality, a mismatched chain and out-of-range records', async (t) => {
  const {get, model} = await setup(t, {indexerFinal: null});
  assert.equal((await get('/v1/swaps')).status, 503);
  model.indexerFinal = 5;
  model.otherChain = 'c'.repeat(64);
  assert.equal((await get('/v1/swaps')).status, 502);
  model.otherChain = undefined;
  model.badIndex = true;
  assert.equal((await get('/v1/swaps')).status, 502);
  assert.equal((await get('/v1/swaps?limit=0')).status, 400);
});

test('activity reflects inclusion, disappearance, and a different finalized fill', async (t) => {
  const {get, model} = await setup(t);
  const path = '/v1/activity?offer_id=' + offerId + '&tx=' + hash;
  assert.equal((await (await get(path)).json()).state, 'included');
  model.rows = [];
  assert.deepEqual(await (await get(path)).json(), {state: 'unseen', swap: null, finalizedHeight: 5});
  model.rows = [{...row, transaction_identifier: {hash: '1'.repeat(64)}}];
  model.indexerFinal = 7;
  const other = await (await get(path)).json();
  assert.equal(other.state, 'other-fill');
  assert.equal(other.finalized, true);
});

test('relay forwards only SWAP envelopes and preserves consensus refusals', async (t) => {
  const {get, calls, model} = await setup(t);
  const post = (transaction) => get('/v1/submit', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({transaction}),
  });
  assert.equal((await post('01010000000800' + '00'.repeat(100))).status, 400);
  assert.equal(calls.length, 0);
  const transaction = '01030000000b00' + '00'.repeat(100);
  model.level = 'paused';
  assert.equal((await post(transaction)).status, 503);
  assert.ok(!calls.some(({url}) => url.endsWith('/transaction/submit')));
  model.level = 'ok';
  const refused = await post(transaction);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).invalid[0].error.details.refusal, 'offer_nonce_mismatch');
  assert.deepEqual(calls.at(-1).input.transactions, [{signed_transaction: transaction}]);
});

test('the demand feed counts explicit signals by asset without returning browser tokens', async (t) => {
  const {get, calls} = await setup(t);
  const browserId = 'b'.repeat(32);
  const before = await get('/v1/demand');
  assert.deepEqual((await before.json()).signals, []);
  assert.equal(calls.length, 0);

  const post = (browser_id) => get('/v1/demand', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({asset_id: assetId, browser_id}),
  });
  const first = await post(browserId);
  assert.equal(first.status, 201);
  const {expires_at} = await first.json();
  const duplicate = await post(browserId);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), {counted: false, expires_at});
  assert.equal((await post('c'.repeat(32))).status, 201);
  assert.deepEqual(calls.at(-1).input, {
    network_identifier: {blockchain: 'iceroot', network: 'testnet'}, asset_id: assetId,
  });
  const response = await get('/v1/demand');
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const snapshot = await response.json();
  assert.deepEqual(Object.keys(snapshot).sort(), ['as_of', 'chain_id', 'genesis_hash', 'signals', 'window_hours']);
  assert.equal(snapshot.genesis_hash, config.genesisHash);
  assert.equal(snapshot.window_hours, 24);
  assert.deepEqual(snapshot.signals, [{asset_id: assetId, count: 2}]);
});

test('only a known asset and a browser token are accepted for demand writes', async (t) => {
  const {get, calls} = await setup(t);
  const body = {asset_id: assetId, browser_id: 'b'.repeat(32)};
  const post = (payload, headers = {}) => get('/v1/demand', {
    method: 'POST',
    headers: {'content-type': 'application/json', ...headers},
    body: JSON.stringify(payload),
  });
  assert.equal((await post(body, {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await post({...body, amount: '100'})).status, 400);
  assert.equal((await post({...body, browser_id: 'invalid'})).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post({...body, asset_id: '0'.repeat(64)})).status, 404);
  assert.deepEqual((await (await get('/v1/demand')).json()).signals, []);
});

test('proxies must leave the swap page unchanged on GET and HEAD', async (t) => {
  const {get} = await setup(t);
  for (const method of ['GET', 'HEAD']) {
    const page = await get('/', {method});
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'no-store, no-transform');
    assert.equal(page.headers.get('strict-transport-security'), 'max-age=31536000');
    assert.match(page.headers.get('content-security-policy'), /script-src 'self' 'wasm-unsafe-eval';/);
    if (method === 'HEAD') assert.equal(await page.text(), '');
  }
});

test('every response carries HSTS and CSP, including API routes and errors', async (t) => {
  const {get, model} = await setup(t);
  const cases = [
    ['/', {}, 200],
    ['/wallet/desktop', {}, 200],
    ['/wallet/mobile', {}, 200],
    ['/v1/config', {}, 200],
    ['/v1/demand', {}, 200],
    ['/v1/swaps', {}, 200],
    ['/v1/asset?id=invalid', {}, 400],
    ['/v1/demand', {method: 'POST', headers: {'content-type': 'application/json', 'sec-fetch-site': 'cross-site'}, body: '{}'}, 403],
    ['/health', {}, 404],
  ];
  for (const [path, init, status] of cases) {
    const res = await get(path, init);
    assert.equal(res.status, status, path);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000', path);
    const csp = res.headers.get('content-security-policy');
    assert.ok(csp, path);
    assert.match(csp, /default-src 'none'/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
  }
  model.catchingUp = true;
  const busy = await get('/v1/swaps');
  assert.equal(busy.status, 503);
  assert.equal(busy.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.ok(busy.headers.get('content-security-policy'));
});

test('a busy asset reader can retry within a single bounded read', async (t) => {
  const {get, calls, model} = await setup(t, {contention: 1});
  const path = '/v1/asset?id=' + assetId;
  assert.equal((await get(path)).status, 200);
  assert.equal(calls.filter((c) => c.url.endsWith('/asset')).length, 2);
  model.contention = 4;
  assert.equal((await get(path)).status, 502);
  assert.equal(model.contention, 1);
});
