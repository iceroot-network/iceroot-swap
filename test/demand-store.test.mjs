import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createDemandStore, DemandCapacityError } from '../demand-store.mjs';

const genesis = '0'.repeat(64);
const otherGenesis = '9'.repeat(64);
const asset = '1'.repeat(64);
const otherAsset = '2'.repeat(64);
const browser = 'a'.repeat(32);
const otherBrowser = 'b'.repeat(32);
const thirdBrowser = 'c'.repeat(32);
const windowMs = 24 * 60 * 60 * 1000;
const start = 1_800_000_000_000;

test('demand counts by asset, with deduplication scoped to the asset and chain', (t) => {
  const store = createDemandStore(':memory:', {now: () => start});
  t.after(() => store.close());

  assert.deepEqual(store.record(genesis, otherAsset, browser), {
    counted: true, expires_at: start + windowMs,
  });
  assert.deepEqual(store.record(genesis, otherAsset, browser), {
    counted: false, expires_at: start + windowMs,
  });
  store.record(genesis, asset, browser);
  store.record(genesis, otherAsset, otherBrowser);
  store.record(otherGenesis, otherAsset, browser);
  assert.deepEqual(store.snapshot(genesis), {
    window_hours: 24, as_of: start,
    signals: [{asset_id: otherAsset, count: 2}, {asset_id: asset, count: 1}],
  });
  assert.deepEqual(store.snapshot(otherGenesis).signals, [{asset_id: otherAsset, count: 1}]);
  store.record(genesis, asset, otherBrowser);
  assert.deepEqual(store.snapshot(genesis).signals, [
    {asset_id: asset, count: 2}, {asset_id: otherAsset, count: 2},
  ]);
});

test('the rolling window expires at exactly 24 hours and retries do not extend it', (t) => {
  let now = start;
  const store = createDemandStore(':memory:', {now: () => now});
  t.after(() => store.close());
  store.record(genesis, asset, browser);
  now += windowMs - 1;
  assert.deepEqual(store.record(genesis, asset, browser), {
    counted: false, expires_at: start + windowMs,
  });
  assert.deepEqual(store.snapshot(genesis).signals, [{asset_id: asset, count: 1}]);
  now += 1;
  assert.deepEqual(store.snapshot(genesis).signals, []);
  assert.deepEqual(store.record(genesis, asset, browser), {
    counted: true, expires_at: now + windowMs,
  });
});

test('persistence survives reopening and stores only scoped digests for browser IDs', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'iceroot-demand-test-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const path = join(directory, 'demand.sqlite');
  const first = createDemandStore(path, {now: () => start});
  first.record(genesis, asset, browser);
  first.record(genesis, otherAsset, browser);
  first.close();

  const reopened = createDemandStore(path, {now: () => start + 1});
  const database = new DatabaseSync(path, {readOnly: true});
  try {
    assert.equal(reopened.record(genesis, asset, browser).counted, false);
    assert.deepEqual(reopened.snapshot(genesis).signals, [
      {asset_id: asset, count: 1}, {asset_id: otherAsset, count: 1},
    ]);
    const rows = database.prepare('SELECT * FROM demand_signals ORDER BY asset_id').all();
    assert.deepEqual(Object.keys(rows[0]), ['token', 'genesis_hash', 'asset_id', 'expires_at']);
    assert.equal(rows[0].token.length, 32);
    assert.notDeepEqual(rows[0].token, rows[1].token);
    assert.notEqual(Buffer.from(rows[0].token).toString('hex'), browser);
  } finally {
    database.close();
    reopened.close();
  }
});

test('capacity blocks new signals while active duplicates and expiry remain usable', (t) => {
  let now = start;
  const store = createDemandStore(':memory:', {now: () => now, maxSignals: 2});
  t.after(() => store.close());
  store.record(genesis, asset, browser);
  store.record(genesis, asset, otherBrowser);
  assert.throws(() => store.record(otherGenesis, otherAsset, thirdBrowser), DemandCapacityError);
  assert.equal(store.record(genesis, asset, otherBrowser).counted, false);
  now += windowMs;
  assert.equal(store.record(otherGenesis, otherAsset, thirdBrowser).counted, true);
  assert.deepEqual(store.snapshot(genesis).signals, []);
});
