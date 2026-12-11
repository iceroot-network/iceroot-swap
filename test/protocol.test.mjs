import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOT, checkFunds, fromUnits, makeQuoteLink, makeRequestLink, readLink, toUnits } from '../web/protocol.mjs';

const chain = {genesisHash: 'a'.repeat(64)};
const other = {genesisHash: 'b'.repeat(64)};
const native = 'c'.repeat(64);
const base = 'https://swap.example/';

test('amounts use exact base units and enforce precision and u128', () => {
  assert.equal(toUnits('2.000000000000000001', 18), '2000000000000000001');
  assert.equal(fromUnits('2000000000000000001', 18), '2.000000000000000001');
  assert.equal(fromUnits('1000000', 2), '10000');
  assert.equal(fromUnits('0', 18), '0');
  for (const value of ['0', '01', '2.001', '1e5', '-1', (2n ** 128n).toString()]) {
    assert.throws(() => toUnits(value, 2));
  }
});

test('requests and signed quotes round-trip through chain-bound URL fragments', () => {
  const terms = {giveAsset: ROOT, giveAmount: '1', wantAsset: native, wantAmount: '50'};
  const request = makeRequestLink(base, chain, terms);
  const quote = makeQuoteLink(base, chain, '5028ff00');
  assert.equal(new URL(request).pathname, '/');
  assert.equal(new URL(quote).search, '');
  assert.deepEqual(readLink(request, 'request', chain), terms);
  assert.equal(readLink(quote, 'quote', chain), '5028ff00');
  assert.throws(() => readLink(quote, 'quote', other));
  assert.throws(() => readLink(quote, 'request', chain));
  assert.throws(() => readLink(makeRequestLink(base, chain, {...terms, wantAsset: ROOT}), 'request', chain));
});

test('wallet reserves the ROOT fee for both ROOT and native-asset spends', () => {
  const balance = (value, id) => ({value, currency: {metadata: {asset_id: id}}});
  const account = {balances: [balance('50', ROOT), balance('500', native)]};
  assert.doesNotThrow(() => checkFunds(account, ROOT, '49', '1'));
  assert.throws(() => checkFunds(account, ROOT, '50', '1'));
  assert.doesNotThrow(() => checkFunds(account, native, '500', '50'));
  assert.throws(() => checkFunds(account, native, '500', '51'));
});
