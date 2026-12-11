import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { makeServer, readConfig } from '../server.mjs';

const config = readConfig();
const hash = '2'.repeat(64);
const offerId = '7'.repeat(64);
const row = {
  offer_id: offerId,
  transaction_identifier: {hash},
  block_identifier: {index: 6, hash: '8'.repeat(64)},
};

async function setup(t, changes = {}) {
  const calls = [];
  const model = {relayFinal: 8, indexerFinal: 5, relayTip: 10, indexerTip: 9, rows: [row], ...changes};
  const reply = (data, status = 200) => Response.json(data, {status});
  const server = makeServer(config, async (url, request) => {
    const input = JSON.parse(request.body);
    const indexed = url.startsWith(config.indexer);
    calls.push({url, input});
    assert.deepEqual(input.network_identifier, {blockchain: 'iceroot', network: 'testnet'});
    if (url.endsWith('/network/status')) {
      return reply({
        current_block_identifier: {index: indexed ? model.indexerTip : model.relayTip},
        genesis_block_identifier: {hash: (indexed && model.otherChain) || config.genesisHash},
        metadata: {
          chain_id: config.chainId, finalized_height: indexed ? model.indexerFinal : model.relayFinal,
        },
      });
    }
    if (url.endsWith('/swap/list')) {
      const rows = model.badIndex ? model.rows :
        model.rows.filter((swap) => swap.block_identifier.index <= input.max_block &&
          swap.block_identifier.index >= input.min_block && (!input.offer_id || input.offer_id === swap.offer_id));
      return reply({swaps: rows, total_count: rows.length});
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
  assert.equal((await (await get(path)).json()).state, 'unseen');
  model.rows = [{...row, transaction_identifier: {hash: '1'.repeat(64)}}];
  model.indexerFinal = 7;
  const other = await (await get(path)).json();
  assert.equal(other.state, 'other-fill');
  assert.equal(other.finalized, true);
});

test('relay forwards only SWAP envelopes and preserves consensus refusals', async (t) => {
  const {get, calls} = await setup(t);
  const post = (transaction) => get('/v1/submit', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({transaction}),
  });
  assert.equal((await post('01010000000800' + '00'.repeat(100))).status, 400);
  assert.equal(calls.length, 0);
  const transaction = '01030000000b00' + '00'.repeat(100);
  const refused = await post(transaction);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).invalid[0].error.details.refusal, 'offer_nonce_mismatch');
  assert.deepEqual(calls.at(-1).input.transactions, [{signed_transaction: transaction}]);
});
