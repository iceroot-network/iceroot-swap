import assert from 'node:assert/strict';
import { once } from 'node:events';
import {engine} from './engine.mjs';
import { makeServer, readConfig } from '../server.mjs';
import { ROOT } from '../web/protocol.mjs';

export const asset = 'a'.repeat(64);
export const currencies = [
  {symbol: 'ROOT', decimals: 8, metadata: {asset_id: ROOT}},
  {symbol: 'ALPHA', decimals: 2, metadata: {asset_id: asset}},
];

export async function fixture(t) {
  const model = {assets: currencies, height: 100, submitted: [], paused: false, nonce: '0'};
  const config = readConfig({SWAP_DEMAND_DB: ':memory:'});
  // Run the actual browser signer, HTTP service, verifier and store. Only the chain is simulated.
  const server = makeServer(config, async (url, options) => {
    const input = JSON.parse(options.body);
    const reply = Response.json.bind(Response);
    if (url.endsWith('/network/status')) return reply({
      current_block_identifier: {index: model.height},
      current_block_timestamp: Date.now(),
      genesis_block_identifier: {hash: config.genesisHash},
      metadata: {chain_id: config.chainId, finalized_height: model.height - 1},
    });
    if (url.endsWith('/network/configuration')) return reply({
      genesis_hash: config.genesisHash, chain_id: config.chainId, seedbed: {swaps: true},
    });
    if (url.endsWith('/finality/stall')) return reply({enforced: true, level: model.paused ? 'paused' : 'ok'});
    if (url.endsWith('/asset/list')) return reply({assets: model.assets.map((currency) => ({currency}))});
    if (url.endsWith('/asset')) return reply({asset: {
      currency: model.assets.find((currency) => currency.metadata.asset_id === input.asset_id),
    }});
    if (url.endsWith('/account/details')) return reply({
      exists: true, address: input.account_identifier.address, authentication: {state: 'none'},
      nonce: model.nonce, mempool_nonce: model.nonce,
      balances: currencies.map((currency) => ({currency, value: '800000000'})),
    });
    if (url.endsWith('/network/fees')) return reply({fees: {
      min_fee: '1', witness_allowance: {'ml-dsa-65': 3309}, add_on_bytes: {SWAP: 30},
    }});
    if (url.endsWith('/transaction/submit')) {
      model.submitted.push(input.transactions[0].signed_transaction);
      throw new Error('Connection lost after broadcast');
    }
    if (url.endsWith('/swap/list')) return reply({swaps: [], total_count: 0});
    throw new Error('Unexpected chain request');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await engine.launch();
  t.after(() => browser.close());
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  async function open(width = 390) {
    const page = await browser.newPage({viewport: {width, height: 800}, reducedMotion: 'reduce'});
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(base);
    await page.locator('#board-refresh:enabled').waitFor();
    return page;
  }
  return {open, model, base};
}
