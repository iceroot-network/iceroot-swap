import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeServer, readConfig } from '../server.mjs';
import init, { TestWallet, inspect_quote } from '../web/signer/swap_signer.js';

await init({module_or_path: await readFile(new URL('../web/signer/swap_signer_bg.wasm', import.meta.url))});

const config = readConfig({SWAP_DEMAND_DB: ':memory:'});
const {chainId, genesisHash} = config;
const asset = 'a'.repeat(64);
const root = '0'.repeat(64);
const terms = {giveAsset: root, giveAmount: '200', wantAsset: asset, wantAmount: '500'};
const token = () => randomBytes(32).toString('hex');
const digest = (kind, secret) => createHash('sha256').update('iceroot-swap-v1:' + kind + ':' + secret).digest('hex');
const object = (overrides = {}) => {
  const read = token(), withdraw = token();
  const post = {...terms, chainId, genesisHash, expiryHeight: 220, retryId: token(),
    readDigest: digest('read', read), withdrawDigest: digest('withdraw', withdraw), ...overrides};
  return {read, withdraw, post};
};

function offer(wallet = new TestWallet(), changes = {}, scope = config) {
  const body = wallet.sign_quote(JSON.stringify(scope), JSON.stringify({
    giveAsset: asset, wantAsset: root, giveAmount: '500', wantAmount: '200',
    expiryHeight: 130, makerNonce: '0', carryKey: true, ...changes,
  }));
  const {offerId, maker} = JSON.parse(inspect_quote(body));
  const remove = token();
  return {maker, remove, reply: {body, offerId, retryId: token(), removeDigest: digest('remove', remove)}};
}

async function fixture(t, settings = {}) {
  const state = {height: 100, level: 'ok', supported: true, account: {}, calls: [], rows: []};
  const network = {...config, ...settings};
  const {chainId, genesisHash} = network;
  const server = makeServer(network, async (url, request) => {
    const input = JSON.parse(request.body);
    state.calls.push(url);
    const height = state.height;
    if (url.endsWith('/network/status')) return Response.json({
      current_block_timestamp: Date.now() - (state.lag ?? 0), sync_status: {synced: !state.syncing},
      current_block_identifier: {index: height}, genesis_block_identifier: {hash: state.genesis ?? genesisHash},
      metadata: {chain_id: chainId, finalized_height: Math.max(1, height - 1)},
    });
    if (url.endsWith('/network/configuration')) return Response.json({
      chain_id: chainId, genesis_hash: genesisHash, seedbed: {swaps: state.supported},
    });
    if (url.endsWith('/finality/stall')) return Response.json({enforced: true, level: state.level});
    if (url.endsWith('/asset')) {
      if (![root, asset].includes(input.asset_id)) return Response.json({}, {status: 404});
      return Response.json({asset: {currency: {metadata: {asset_id: input.asset_id}}}});
    }
    if (url.endsWith('/account/details')) {
      if (state.wait) await state.wait();
      return Response.json({
        address: input.account_identifier.address, nonce: '0', mempool_nonce: '0', exists: true,
        authentication: {state: 'none'}, balances: [{value: '500', currency: {metadata: {asset_id: asset}}}],
        ...state.account,
      });
    }
    if (url.endsWith('/swap/list')) return Response.json({swaps: state.rows, total_count: state.rows.length});
    throw new Error('Unexpected upstream call');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const close = async () => { if (server.listening) await new Promise((done) => server.close(done)); };
  t.after(close);
  async function call(method, path, data, secret, extra = {}) {
    const headers = {origin, 'content-type': 'application/json', ...extra};
    if (secret) headers.authorization = 'Bearer ' + secret;
    const body = typeof data === 'string' ? data : JSON.stringify(data);
    const result = await fetch(origin + '/v1/requests' + path, {method, headers, body});
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.has('access-control-allow-origin'), false);
    return {status: result.status, body: await result.json(), retry: result.headers.get('retry-after')};
  }
  const list = (query = '') => call('GET', query);
  const post = (data, headers) => call('POST', '', data, null, headers);
  const reply = (id, data, headers) => call('POST', '/' + id + '/quotes', data, null, headers);
  const inbox = (id, secret, headers) => call('GET', '/' + id + '/quotes', undefined, secret, headers);
  const withdraw = (id, secret) => call('DELETE', '/' + id, undefined, secret);
  const remove = (id, quote, secret) => call('DELETE', '/' + id + '/quotes/' + quote, undefined, secret);
  return {state, origin, close, list, post, reply, inbox, withdraw, remove};
}

async function database(t) {
  const directory = await mkdtemp(join(tmpdir(), 'board-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return {boardDb: join(directory, 'board.sqlite'), boardKey: token()};
}

test('public requests expose exact terms only, independently scoped capabilities authorize each action', async (t) => {
  const {post, reply, list, inbox, withdraw, remove, state} = await fixture(t);
  const a = object(), b = object();
  const result = await post(a.post);
  assert.equal(result.status, 201);
  const row = result.body;
  const {id, createdAt, expiresAt} = row;
  assert.match(id, /^[a-f0-9]{64}$/);
  assert.deepEqual(row, {id, createdAt, expiresAt, ...terms, chainId, genesisHash, expiryHeight: 220});
  assert.equal(expiresAt - createdAt, 7_200_000);
  const other = (await post(b.post)).body;
  const signed = offer();
  const delivered = await reply(id, signed.reply);
  assert.equal(delivered.status, 201);
  const receipt = delivered.body;
  assert.deepEqual(Object.keys(receipt).sort(), ['createdAt', 'id', 'offerId']);
  assert.deepEqual((await list('/' + id)).body, row);
  assert.deepEqual((await list()).body.requests.find((item) => item.id === id), row);
  assert.equal((await inbox(id)).status, 401);
  assert.equal((await inbox(id, a.withdraw)).status, 403);
  assert.equal((await inbox(id, b.read)).status, 403);
  assert.equal((await inbox(id, a.read, {'sec-fetch-site': 'cross-site'})).status, 403);
  assert.equal((await inbox(id, null, {cookie: 'token=' + a.read})).status, 401);
  assert.equal((await list('/' + id + '/quotes?token=' + a.read)).status, 400);
  assert.equal((await withdraw(id, a.read)).status, 403);
  assert.equal((await remove(id, receipt.id, a.withdraw)).status, 403);
  assert.equal((await remove(other.id, receipt.id, signed.remove)).status, 410);
  assert.deepEqual((await inbox(id, a.read)).body.quotes, [{...receipt, body: signed.reply.body}]);
  assert.deepEqual((await remove(id, receipt.id, signed.remove)).body, {closed: true});
  assert.deepEqual((await inbox(id, a.read)).body.quotes, []);
  assert.equal((await reply(id, signed.reply)).status, 410);
  assert.equal((await reply(other.id, signed.reply)).status, 409);
  assert.deepEqual((await withdraw(id, a.withdraw)).body, {closed: true});
  assert.equal((await inbox(id, a.read)).status, 410);
  assert.equal((await post(a.post)).status, 410);
  assert.ok(state.calls.every((url) => !url.endsWith('/transaction/submit')));
});

test('post and reply retries are immutable, duplicate delivery returns only the original receipt', async (t) => {
  const {post, reply, list, inbox} = await fixture(t);
  const a = object();
  const [first, second] = await Promise.all([post(a.post), post(a.post)]);
  assert.equal(first.status, 201);
  assert.deepEqual(first, second);
  assert.equal((await list()).body.requests.length, 1);
  assert.equal((await post({...a.post, giveAmount: '201'})).status, 409);
  const {id} = first.body;
  const maker = new TestWallet();
  const signed = offer(maker);
  const [one, two] = await Promise.all([reply(id, signed.reply), reply(id, signed.reply)]);
  assert.equal(one.status, 201);
  assert.deepEqual(one, two);
  assert.equal((await reply(id, {...signed.reply, removeDigest: token()})).status, 409);
  assert.equal((await reply(id, offer(maker, {expiryHeight: 131}).reply)).status, 409);
  assert.equal((await inbox(id, a.read)).body.quotes.length, 1);
});

test('deadline bounds use the next block, never reopen on a reorg, fail closed on bad status', async (t) => {
  const {post, reply, list, inbox, state, origin} = await fixture(t);
  const a = object({expiryHeight: 102});
  const row = (await post(a.post)).body;
  assert.equal((await post(object({expiryHeight: 101}).post)).status, 400);
  assert.equal((await post(object({expiryHeight: 820}).post)).status, 201);
  assert.equal((await post(object({expiryHeight: 821}).post)).status, 400);
  assert.equal((await reply(row.id, offer(undefined, {expiryHeight: 103}).reply)).status, 400);
  assert.equal((await reply(row.id, offer(undefined, {expiryHeight: 101}).reply)).status, 409);
  assert.equal((await reply(row.id, offer(undefined, {expiryHeight: 102}).reply)).status, 201);
  assert.equal((await inbox(row.id, a.read)).body.quotes.length, 1);
  state.height++;
  assert.equal((await inbox(row.id, a.read)).status, 410);
  state.height--;
  assert.equal((await list('/' + row.id)).status, 410);
  assert.equal((await post(a.post)).status, 410);
  state.level = 'paused';
  assert.equal((await fetch(origin + '/v1/status').then((r) => r.json())).swapsEnabled, false);
  const [open] = (await list()).body.requests;
  assert.equal((await list('/' + open.id)).status, 503);
  for (const height of [null, 0, 0x100000000]) {
    state.height = height;
    assert.equal((await list()).status, 503);
  }
  state.height = 100;
  state.lag = 120_001;
  assert.equal((await list()).status, 503);
  state.lag = 0;
  state.syncing = true;
  assert.equal((await list()).status, 503);
  state.syncing = false;
  state.genesis = asset;
  assert.equal((await list()).status, 503);
});

test('reject wrong terms, nonces, keys, signatures, networks and balances, recheck on read', async (t) => {
  const {post, reply, state, inbox, withdraw} = await fixture(t);
  const a = object();
  const {id} = (await post(a.post)).body;
  const maker = new TestWallet();
  const {reply: good} = offer(maker);
  const corrupted = {...good, body: good.body.slice(0, -1) + (good.body.endsWith('0') ? '1' : '0')};
  const foreign = offer(maker, {}, {chainId: 27668, genesisHash: token(), network: 'devnet'}).reply;
  const wrong = [offer(maker, terms).reply, offer(maker, {giveAmount: '499'}).reply, {...good, offerId: token()},
    {...good, body: '00'.repeat(3456)}, corrupted, foreign];
  for (const item of wrong) assert.ok([400, 409].includes((await reply(id, item)).status));
  const stale = [{exists: false}, {mempool_nonce: '1'}, {balances: []}, {authentication: {state: 'multisig'}},
    {nonce: '1', mempool_nonce: '1'}, {authentication: {state: 'key', key: 'ab'.repeat(1952)}}];
  for (const account of stale) {
    state.account = account;
    assert.equal((await reply(id, good)).status, 409);
  }
  state.account = {};
  assert.equal((await reply(id, good)).status, 201);
  for (const account of stale) {
    state.account = account;
    assert.equal((await inbox(id, a.read)).body.staleCount, 1);
  }
  state.account = {};
  assert.equal((await inbox(id, a.read)).body.quotes.length, 1);
  state.height = null;
  assert.equal((await inbox(id, a.read)).status, 503);
  assert.equal((await withdraw(id, a.withdraw)).status, 200);
});

test('reject untrusted writes and malformed or oversized input before touching the relay', async (t) => {
  const {post, reply, list, state} = await fixture(t);
  const {post: input} = object();
  for (const origin of ['null', 'https://example.org']) assert.equal((await post(input, {origin})).status, 403);
  const attempts = [
    ['x'.repeat(1025), 413], ['{"bad":', 400], [{...input, unexpected: true}, 400],
    [{...input, giveAsset: asset}, 400], [{...input, giveAmount: (1n << 128n).toString()}, 400],
  ];
  for (const [payload, expected] of attempts) assert.equal((await post(payload)).status, expected);
  assert.equal((await reply(token(), 'x'.repeat(16385))).status, 413);
  assert.equal((await list('?cursor=invalid')).status, 400);
  assert.equal((await list('?giveAsset=' + asset + '&giveAsset=' + root)).status, 400);
  assert.equal(state.calls.length, 0);
  const limited = await post(input, {'x-real-ip': '198.51.100.10'});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.retry) >= 1 && Number(limited.retry) <= 60);
});

test('trusted ingress budgets are independent, pagination is stable with pair filters and new posts', async (t) => {
  const {post, list, reply, withdraw} = await fixture(t, {boardIpHeader: 'x-real-ip'});
  const headers = (n) => ({'x-real-ip': '192.0.2.' + n});
  const a = object();
  const first = (await post(a.post, headers(1))).body;
  for (let i = 2; i <= 28; ++i) assert.equal((await post(object().post, headers(i))).status, 201);
  const page = (await list('?giveAsset=' + root + '&wantAsset=' + asset)).body;
  assert.equal(page.requests.length, 25);
  assert.equal((await list('?giveAsset=' + asset)).body.requests.length, 0);
  await post(object().post, headers(29));
  const next = (await list('?cursor=' + page.nextCursor)).body;
  assert.equal(next.requests.length, 3);
  assert.equal(new Set([...page.requests, ...next.requests].map((r) => r.id)).size, 28);
  assert.equal(next.nextCursor, null);
  for (let i = 0; i < 8; ++i) assert.equal((await reply(first.id, offer().reply)).status, 201);
  for (let i = 8; i < 20; ++i) assert.equal((await reply(first.id, offer().reply)).status, 409);
  assert.equal((await reply(first.id, offer().reply)).status, 429);
  assert.equal((await withdraw(first.id, a.withdraw)).status, 200);
});

test('withdrawal wins against pending verifications, overload leaves room for discovery and cleanup', async (t) => {
  const {post, reply, list, state, withdraw} = await fixture(t);
  const a = object();
  const {id} = (await post(a.post)).body;
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  let count = 0;
  state.wait = () => { if (++count === 4) started.resolve(); return pending.promise; };
  const writes = Array.from({length: 4}, () => reply(id, offer().reply));
  try {
    await started.promise;
    const overload = await reply(id, offer().reply);
    assert.equal(overload.status, 503);
    assert.ok(overload.retry);
    assert.equal((await list()).status, 200);
    assert.equal((await withdraw(id, a.withdraw)).status, 200);
  } finally {
    pending.resolve();
  }
  for (const result of await Promise.all(writes)) assert.equal(result.status, 410);
});

test('encrypted records survive restart, reject different keys and isolate a failed store', async (t) => {
  const settings = await database(t);
  const one = await fixture(t, settings);
  const a = object();
  const {id} = (await one.post(a.post)).body;
  const signed = offer();
  assert.equal((await one.reply(id, signed.reply)).status, 201);
  await one.close();
  const file = await readFile(settings.boardDb);
  for (const value of [a.read, a.withdraw, a.post.readDigest, signed.remove, signed.reply.body, signed.maker,
    signed.reply.removeDigest, signed.reply.offerId, asset, settings.boardKey]) {
    assert.equal(file.includes(value), false);
  }
  const wrong = await fixture(t, {...settings, boardKey: token()});
  assert.equal((await wrong.list()).status, 503);
  assert.equal((await fetch(wrong.origin + '/v1/demand')).status, 200);
  await wrong.close();
  const two = await fixture(t, {...settings, boardWrites: false});
  assert.equal((await two.inbox(id, a.read)).body.quotes.length, 1);
  assert.equal((await two.post(object().post)).status, 503);
  assert.equal((await two.withdraw(id, a.withdraw)).status, 200);
  await two.close();
  const db = new DatabaseSync(settings.boardDb);
  assert.equal(db.prepare('SELECT count(*) n FROM requests').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM replies').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM duplicates').get().n, 3);
  db.close();
  await writeFile(settings.boardDb, 'broken');
  const broken = await fixture(t, settings);
  assert.equal((await broken.list()).status, 503);
  assert.equal((await fetch(broken.origin + '/v1/config')).status, 200);
});

test('startup purges expired posts and duplicate markers before serving any traffic', async (t) => {
  const settings = await database(t);
  const first = await fixture(t, settings);
  const {id} = (await first.post(object().post)).body;
  await first.reply(id, offer().reply);
  await first.close();
  const db = new DatabaseSync(settings.boardDb);
  db.exec('UPDATE requests SET expires = 1; UPDATE duplicates SET expires = 1;');
  const second = await fixture(t, settings);
  for (const table of ['requests', 'replies', 'duplicates']) {
    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
  }
  db.close();
  assert.deepEqual((await second.list()).body.requests, []);
});

test('unknown broadcasts reconcile by offer and taker, without accepting another transaction', async (t) => {
  const {origin, state} = await fixture(t);
  const taker = new TestWallet().address(), hash = token(), id = token();
  const path = origin + '/v1/activity?offer_id=' + id + '&taker=' + taker;
  const lookup = (suffix = '') => fetch(path + suffix).then((r) => r.json());
  assert.equal((await lookup()).state, 'unseen');
  const row = {offer_id: id, taker, block_identifier: {index: 100}, transaction_identifier: {hash}};
  state.rows = [row];
  assert.equal((await lookup()).state, 'included');
  assert.equal((await lookup('&tx=' + token())).state, 'other-fill');
  state.height++;
  assert.equal((await lookup('&tx=' + hash)).state, 'finalized');
  row.taker = new TestWallet().address();
  assert.equal((await lookup()).state, 'other-fill');
  row.offer_id = token();
  assert.equal((await fetch(path)).status, 502);
});

test('registered single-key maker verifies above 2^53, rejects overflow and key substitution', async (t) => {
  const {post, reply, state, inbox} = await fixture(t);
  const a = object();
  const {id} = (await post(a.post)).body;
  const wallet = new TestWallet();
  // A first-use witness has a 141-byte offer, count, scheme, member and u16 key length.
  const keyOf = (wallet) => offer(wallet).reply.body.slice(146 * 2, (146 + 1952) * 2);
  const nonce = '9007199254740993';
  const regular = offer(wallet, {makerNonce: nonce, carryKey: false});
  state.account = {nonce, mempool_nonce: nonce, authentication: {state: 'key', key: keyOf(new TestWallet())}};
  assert.equal((await reply(id, regular.reply)).status, 409);
  state.account.authentication.key = keyOf(wallet);
  const overflow = offer(wallet, {makerNonce: '18446744073709551615', carryKey: false});
  assert.equal((await reply(id, overflow.reply)).status, 400);
  assert.equal((await reply(id, regular.reply)).status, 201);
  const {body: {quotes}} = await inbox(id, a.read);
  assert.equal(JSON.parse(inspect_quote(quotes[0].body)).makerNonce, nonce);
});

test('a concurrent removal prevents an inbox read from returning the removed signature', async (t) => {
  const {post, reply, state, inbox, remove} = await fixture(t);
  const a = object();
  const {id} = (await post(a.post)).body;
  const quote = offer();
  const receipt = await reply(id, quote.reply);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  state.wait = () => { started.resolve(); return pending.promise; };
  const read = inbox(id, a.read);
  try {
    await started.promise;
    assert.equal((await remove(id, receipt.body.id, quote.remove)).status, 200);
  } finally {
    pending.resolve();
  }
  assert.deepEqual((await read).body.quotes, []);
});

test('JSON limits apply to streamed bytes before parsing', async (t) => {
  const {origin, state} = await fixture(t);
  async function* chunks() {
    yield '{"field":"';
    yield '€'.repeat(341);
    yield '"}';
  }
  const result = await fetch(origin + '/v1/requests', {
    method: 'POST', headers: {origin, 'content-type': 'application/json'}, body: chunks(), duplex: 'half',
  });
  assert.equal(result.status, 413);
  assert.equal(state.calls.length, 0);
});

test('same store isolates chains, retry markers, signatures and inbox permissions by genesis', async (t) => {
  const shared = await database(t);
  const first = await fixture(t, shared);
  const a = object();
  const row = (await first.post(a.post)).body;
  const signed = offer();
  assert.equal((await first.reply(row.id, signed.reply)).status, 201);
  const network = {chainId: 27668, genesisHash: token(), network: 'devnet'};
  const second = await fixture(t, {...shared, ...network});
  assert.deepEqual((await second.list()).body.requests, []);
  assert.equal((await second.inbox(row.id, a.read)).status, 410);
  assert.equal((await second.withdraw(row.id, a.withdraw)).status, 410);
  assert.equal((await second.post(a.post)).status, 400);
  const other = await second.post({...a.post, chainId: network.chainId, genesisHash: network.genesisHash});
  assert.equal(other.status, 201);
  assert.notEqual(other.body.id, row.id);
  assert.equal((await second.reply(other.body.id, signed.reply)).status, 409);
  assert.equal((await first.inbox(row.id, a.read)).body.quotes.length, 1);
});

test('JSON account and activity lookups leave identifiers out of the URL', async (t) => {
  const {origin, state} = await fixture(t);
  const send = (path, payload) => fetch(origin + '/v1/' + path, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(payload),
  });
  const address = new TestWallet().address();
  const {offerId: offer_id} = offer().reply;
  const tx = token();
  state.rows = [{offer_id, taker: address, block_identifier: {index: 99}, transaction_identifier: {hash: tx}}];
  assert.equal((await (await send('account', {address})).json()).address, address);
  const result = await send('activity', {offer_id, taker: address, tx});
  assert.equal((await result.json()).state, 'finalized');
  assert.equal((await send('activity', {offer_id})).status, 400);
  assert.equal((await send('account', {address, extra: true})).status, 400);
  assert.equal((await send('account?address=' + address, {address})).status, 400);
  state.account = {address: new TestWallet().address()};
  assert.equal((await send('account', {address})).status, 502);
});

test('rate limits group IPv6 aliases and map IPv4 consistently', async (t) => {
  const {post} = await fixture(t, {boardIpHeader: 'x-real-ip'});
  const send = (ip) => post({}, {'x-real-ip': ip}).then((r) => r.status);
  for (let i = 1; i <= 5; i++) {
    assert.equal(await send('2001:db8:abcd:1234::' + i), 400);
    assert.equal(await send('::ffff:192.0.2.5'), 400);
  }
  assert.equal(await send('2001:0DB8:ABCD:1234:ffff:abcd:abcd:abcd'), 429);
  assert.equal(await send('2001:db8:abcd:1235::1'), 400);
  assert.equal(await send('192.0.2.5'), 429);
  assert.equal(await send('::ffff:c000:205'), 429);
  assert.equal(await send('192.0.2.6'), 400);
});
