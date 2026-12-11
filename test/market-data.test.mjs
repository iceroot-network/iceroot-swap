import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetActivity, pairTrades, pricePositions, priceText } from '../web/market-data.mjs';
import { ROOT } from '../web/protocol.mjs';

const copper = 'a'.repeat(64);
const nickel = 'b'.repeat(64);

function amount(id, value, decimals = 0) {
  return {value, currency: {decimals, metadata: {asset_id: id}}};
}

function swap(height, gave, wanted, timestamp = 1790000000000 + height * 10000) {
  return {block_identifier: {index: height}, timestamp, gave, wanted};
}

test('pair prices use token decimals, include both swap directions and preserve order within a block', () => {
  const first = swap(100, amount(copper, '125', 2), amount(ROOT, '500000000000000000', 18));
  const second = swap(100, amount(ROOT, '700000000000000000', 18), amount(copper, '100', 2));
  const third = swap(101, amount(copper, '200', 2), amount(ROOT, '1200000000000000000', 18));
  const unrelated = swap(102, amount(copper, '10', 2), amount(nickel, '13'));
  const trades = pairTrades([unrelated, third, second, first], copper, ROOT);
  assert.deepEqual(trades.map(({swap}) => swap), [first, second, third]);
  assert.deepEqual(trades.map(({price}) => priceText(price)), ['0.4', '0.7', '0.6']);
  assert.equal(priceText(pairTrades([first], ROOT, copper)[0].price), '2.5');
  assert.equal(trades[0].timestamp, first.timestamp);
  assert.equal(trades[0].baseValue, 125n);
  assert.equal(trades[0].quoteValue, 500000000000000000n);
});

test('normalized prices remain distinct above Number precision and handle flat and empty series', () => {
  const high = 170141183460469231731687303715884105728n;
  const rows = [2n, 1n, 0n].map((increment) =>
    swap(1, amount(copper, '1'), amount(ROOT, (high + increment).toString())));
  const trades = pairTrades(rows, copper, ROOT);
  assert.deepEqual(pricePositions(trades), [0, 0.5, 1]);
  assert.equal(priceText(trades[2].price), (high + 2n).toString());
  assert.deepEqual(pricePositions([trades[0], trades[0]]), [0.5, 0.5]);
  assert.deepEqual(pricePositions([]), []);
  assert.equal(priceText({numerator: 1n, denominator: 3n}), '0.33333333');
  assert.equal(priceText({numerator: 2n, denominator: 3n}), '0.66666667');
  assert.equal(priceText({numerator: 1n, denominator: 10n ** 18n}), '<0.00000001');
});

test('asset activity counts each executed pair participant and records its newest block', () => {
  const older = swap(5, amount(copper, '400', 2), amount(ROOT, '20', 18));
  const newer = swap(7, amount(nickel, '5'), amount(copper, '20', 2));
  const missingTimestamp = swap(6, amount(ROOT, '30', 18), amount(nickel, '10'), undefined);
  delete missingTimestamp.timestamp;
  const invalidRows = [null,
    swap(8, amount(copper, '0', 2), amount(ROOT, '10', 18)),
    swap(8, amount(copper, '9', 2), amount(copper, '10', 2)),
    swap(8, amount(copper, '9', 2), amount(ROOT, '10', 19)),
  ];
  const rows = [...invalidRows, older, newer, missingTimestamp];
  const activity = assetActivity(rows);
  assert.deepEqual(activity.get(copper), {count: 2, lastHeight: 7, lastTimestamp: newer.timestamp});
  assert.deepEqual(activity.get(nickel), {count: 2, lastHeight: 7, lastTimestamp: newer.timestamp});
  assert.deepEqual(activity.get(ROOT), {count: 2, lastHeight: 6, lastTimestamp: null});
  assert.deepEqual(pairTrades(invalidRows, copper, ROOT), []);
});
