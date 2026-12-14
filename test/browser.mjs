import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import {engine} from './engine.mjs';
import { makeServer, readConfig } from '../server.mjs';
import { ROOT, makeRequestLink, readLink } from '../web/protocol.mjs';

const config = readConfig({});
const root = {symbol: 'ROOT', decimals: 8, metadata: {asset_id: ROOT}};
const alpha = {symbol: 'ALPHA', decimals: 2, metadata: {asset_id: 'a'.repeat(64)}};
const beta = {symbol: 'BETA', decimals: 5, metadata: {asset_id: 'b'.repeat(64)}};
const alphaId = alpha.metadata.asset_id;
const betaId = beta.metadata.asset_id;
const scope = {genesis_hash: config.genesisHash, chain_id: config.chainId};

async function fixture(t, routes = {}, contextOptions = {}, network = config) {
  const server = makeServer({...network, demandDb: ':memory:'}, () => {
    throw new Error('Unexpected upstream request');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const defaults = {
    '/v1/status': () => ({height: 43, finalizedHeight: 42, swapsEnabled: true}),
    '/v1/demand': () => ({genesis_hash: network.genesisHash, chain_id: network.chainId, window_hours: 24, signals: []}),
    '/v1/assets': () => ({assets: [root, alpha, beta].map((currency) => ({currency}))}),
    '/v1/asset': (url) => ({currency: [root, alpha, beta].find((asset) =>
      asset.metadata.asset_id === url.searchParams.get('id'))}),
    '/v1/swaps': () => ({...scope, finalized_height: 42, swaps: [], total_count: 0}),
  };
  const browser = await engine.launch();
  t.after(() => browser.close());
  async function newTab() {
    const context = await browser.newContext(contextOptions);
    await context.route('**/v1/**', async (route) => {
      const url = new URL(route.request().url());
      const handler = routes[url.pathname] ?? defaults[url.pathname];
      if (!handler) return route.continue();
      const result = await handler(url);
      await route.fulfill({status: result.status ?? 200, json: result.body ?? result});
    });
    return context.newPage();
  }
  return {page: await newTab(), newTab, origin};
}

async function textMatches(page, selector, text) {
  await page.waitForFunction(([selector, text]) =>
    document.querySelector(selector).textContent.includes(text), [selector, text]);
}

async function valuesMatch(page, selectors, values) {
  await page.waitForFunction(([selectors, values]) => selectors.every((selector, index) =>
    document.querySelector(selector).value === values[index]), [selectors, values]);
}

const termsFields = ['#give-asset', '#give-amount', '#want-asset', '#want-amount'];
const requestFields = ['#request-link', ...termsFields];

test('reversing a pair moves both amounts and clears the previous request link', async (t) => {
  const {page, origin} = await fixture(t);
  await page.goto(origin);
  await page.locator('#give-asset').selectOption(ROOT);
  await page.locator('#want-asset').selectOption(alphaId);
  await page.locator('#give-amount').fill('1.23456789');
  await page.locator('#want-amount').fill('7.21');
  await page.locator('#terms-action').click();
  await page.locator('#copy-link').waitFor();
  const reverse = page.getByRole('button', {name: 'Reverse assets and amounts'});
  await reverse.click();
  await valuesMatch(page, termsFields, [alphaId, '7.21', ROOT, '1.23456789']);
  assert.equal(await page.locator('#share-link').inputValue(), '');
  assert.equal(await page.locator('#copy-link').isVisible(), false);
  await page.locator('#terms-action').click();
  const terms = readLink(await page.locator('#share-link').inputValue(), 'request', config);
  assert.deepEqual(terms, {giveAsset: alphaId, giveAmount: '721', wantAsset: ROOT, wantAmount: '123456789'});
  await page.locator('#give-asset').selectOption(ROOT);
  assert.equal(await reverse.isDisabled(), true);
});

test('mobile guide returns focus and shared requests open at the trade panel', async (t) => {
  const {page, origin} = await fixture(t, {}, {viewport: {width: 360, height: 640}});
  await page.goto(origin);
  const help = page.getByRole('button', {name: 'How swaps work'});
  await help.click();
  const guide = page.getByRole('dialog', {name: 'How swaps work'});
  assert.equal(await guide.isVisible(), true);
  await page.keyboard.press('Escape');
  assert.equal(await guide.isVisible(), false);
  assert.equal(await page.locator(':focus').getAttribute('id'), 'how');
  const link = makeRequestLink(origin + '/', config,
    {giveAsset: ROOT, giveAmount: '100000000', wantAsset: alphaId, wantAmount: '721'});
  await page.goto(link);
  await valuesMatch(page, requestFields, [link, alphaId, '7.21', ROOT, '1']);
  assert.equal(await page.locator('.site-nav [aria-current]').getAttribute('href'), '#trade');
  const box = await page.locator('#request-link').boundingBox();
  assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height);
});

test('editing or failing to regenerate clears a share link, and a copied request opens with the new terms', async (t) => {
  const {page, newTab, origin} = await fixture(t);
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: {async writeText(value) { window.copied = value; }},
  }));
  await page.goto(origin);
  await page.getByRole('button', {name: 'Make quote'}).click();
  await page.locator('#expiry-blocks').fill('');
  assert.equal(await page.locator('#expiry-blocks').evaluate((input) => input.validity.valueMissing), true);
  await page.getByRole('button', {name: 'Request quote'}).click();
  await page.locator('#give-amount').fill('6');
  await page.locator('#want-amount').fill('3.16');
  await page.locator('#terms-action').click();
  await page.locator('#copy-link').click();
  await textMatches(page, '#trade-message', 'Copied.');
  await page.locator('#want-amount').fill('3.164');
  assert.equal(await page.locator('#copy-link').isVisible(), false);
  await page.locator('#terms-action').click();
  await textMatches(page, '#trade-message', '2 decimal places');
  assert.equal(await page.locator('#copy-link').isVisible(), false);
  await page.locator('#give-amount').fill('7.12');
  await page.locator('#want-asset').selectOption(betaId);
  await page.locator('#want-amount').fill('4.70815');
  await page.locator('#terms-action').click();
  await page.locator('#copy-link').click();
  const copied = await page.evaluate(() => window.copied);
  const recipient = await newTab();
  await recipient.goto(copied);
  await textMatches(recipient, '#trade-message', 'Request loaded');
  await valuesMatch(recipient, requestFields, [copied, betaId, '4.70815', ROOT, '7.12']);
  await page.getByRole('button', {name: 'Make quote'}).click();
  assert.equal(await page.locator('#expiry-blocks').evaluate((input) => input.validity.valueMissing), true);
});

test('request terms follow same-tab navigation, Back and Forward after transient reads', async (t) => {
  let statusReads = 0;
  let betaReads = 0;
  const {page, origin} = await fixture(t, {
    '/v1/status': () => ++statusReads === 1 ? {status: 503, body: {error: 'Unavailable'}} :
      {height: 44, finalizedHeight: 43, swapsEnabled: true},
    '/v1/assets': () => ({assets: [{currency: root}]}),
    '/v1/asset': (url) => {
      if (url.searchParams.get('id') === alphaId) return {currency: alpha};
      return ++betaReads === 1 ? {status: 503, body: {error: 'Unavailable'}} : {currency: beta};
    },
  });
  const first = makeRequestLink(origin + '/', config,
    {giveAsset: ROOT, giveAmount: '600000000', wantAsset: betaId, wantAmount: '470815'});
  const second = makeRequestLink(origin + '/', config,
    {giveAsset: ROOT, giveAmount: '312000000', wantAsset: alphaId, wantAmount: '316'});
  await page.goto(first);
  await textMatches(page, '#trade-message', 'Retrying');
  await textMatches(page, '#trade-message', 'Request loaded');
  await valuesMatch(page, requestFields, [first, betaId, '4.70815', ROOT, '6']);
  await page.goto(second);
  await valuesMatch(page, requestFields, [second, alphaId, '3.16', ROOT, '3.12']);
  await page.goBack();
  await valuesMatch(page, requestFields, [first, betaId, '4.70815', ROOT, '6']);
  await page.goForward();
  await valuesMatch(page, requestFields, [second, alphaId, '3.16', ROOT, '3.12']);
});

test('configuration and a partial catalogue recover in place, including an insertion between pages', async (t) => {
  let configReads = 0;
  let failed = true;
  let firstPages = 0;
  const assets = Array.from({length: 102}, (_, index) => ({currency: {
    symbol: 'Asset' + index, decimals: 2, metadata: {asset_id: index.toString(16).padStart(64, '0')},
  }}));
  const {page, origin} = await fixture(t, {
    '/v1/config': () => ++configReads === 1 ? {status: 503, body: {error: 'Unavailable'}} :
      {...config, feed: '/v1/swaps'},
    '/v1/assets': (url) => {
      if (url.searchParams.get('offset') === '0') {
        firstPages++;
        return {assets: assets.slice(firstPages >= 3 ? 0 : 1, firstPages >= 3 ? 100 : 101), next_offset: 100};
      }
      return failed ? {status: 503, body: {error: 'Unavailable'}} : {assets: assets.slice(100)};
    },
  });
  await page.goto(origin);
  await page.getByRole('button', {name: 'Retry connection'}).click();
  await textMatches(page, '#assets-note', 'may be incomplete');
  await page.locator('#token-search').fill('Asset101');
  await textMatches(page, '#token-list', 'No matching assets');
  failed = false;
  await page.getByRole('button', {name: 'Retry assets'}).click();
  await textMatches(page, '#token-list', 'Asset101');
  await page.locator('#token-search').fill('');
  await page.waitForFunction(() => document.querySelector('#assets-note').textContent === '');
  const ids = await page.locator('#token-list button').evaluateAll((buttons) => buttons.map((button) => button.title));
  assert.equal(ids.length, 102);
  assert.deepEqual(new Set(ids), new Set(assets.map(({currency}) => currency.metadata.asset_id)));
});

test('mobile tab order follows the trading panel and decimal comma gets specific guidance', async (t) => {
  const {page, origin} = await fixture(t, {}, {viewport: {width: 390, height: 800}, locale: 'fr-CA'});
  await page.goto(origin);
  const shortcut = page.locator('#market-use-pair:enabled');
  await shortcut.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator(':focus').getAttribute('data-tab'), 'request');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.locator(':focus').getAttribute('id'), 'market-use-pair');
  await shortcut.press('Enter');
  assert.equal(await page.locator(':focus').getAttribute('id'), 'give-amount');
  await page.locator('#give-amount').fill('1,25');
  await page.locator('#want-amount').fill('2');
  await page.locator('#terms-action').click();
  await textMatches(page, '#trade-message', 'decimal point');
  await page.locator('#give-amount').fill('1.25');
  const selected = await page.locator('#give-asset').inputValue();
  await page.locator('#terms-action').click();
  const terms = readLink(await page.locator('#share-link').inputValue(), 'request', config);
  assert.equal(terms.giveAmount, selected === ROOT ? '125000000' : '125');
  await page.locator('#terms-action').focus();
  const order = ['terms-action', 'post-request', 'share-link', 'copy-link', 'board-refresh'];
  for (const id of order.slice(1)) {
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus').getAttribute('id'), id);
  }
  for (const id of order.slice(0, -1).reverse()) {
    await page.keyboard.press('Shift+Tab');
    assert.equal(await page.locator(':focus').getAttribute('id'), id);
  }
});

test('interest labels previous figures during a stalled refresh and clears them after recovery', async (t) => {
  let reads = 0;
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const {page, origin} = await fixture(t, {
    '/v1/demand': async () => {
      if (++reads === 2) await stalled;
      return {...scope, window_hours: 24, signals: reads === 1 ? [{asset_id: alphaId, count: 6}] : []};
    },
  });
  await page.goto(origin);
  await textMatches(page, '#demand-state', '6 signals');
  await page.locator('#demand-refresh').click();
  await textMatches(page, '#demand-state', 'previous totals');
  await textMatches(page, '#demand-state', 'out of date');
  release();
  await page.locator('#demand-refresh').click();
  await textMatches(page, '#demand-state', 'No buy interest');
  assert.equal(await page.locator('#demand-chart').isVisible(), false);
});

test('a late earlier status cannot replace the latest rendered status', async (t) => {
  let reads = 0;
  let release;
  const stalled = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const {page, origin} = await fixture(t, {
    '/v1/status': async () => {
      const index = ++reads;
      if (index === 1) await stalled;
      return {height: index === 1 ? 41 : index === 2 ? 43 : 44,
        finalizedHeight: index === 1 ? 40 : index === 2 ? 42 : 43, swapsEnabled: true};
    },
  });
  await page.goto(origin);
  await textMatches(page, '#chain-note', 'Block 43 · Finalized through 42');
  const delayed = page.waitForResponse((response) => response.url().endsWith('/v1/status'));
  release();
  await (await delayed).finished();
  assert.match(await page.locator('#chain-note').textContent(), /Block 43 · Finalized through 42/);
  await textMatches(page, '#chain-note', 'Block 44 · Finalized through 43');
});

test('history restarts from the first page when finality falls between pages', async (t) => {
  const calls = [];
  const swaps = Array.from({length: 106}, (_, index) => ({
    block_identifier: {index: 120 - index},
    gave: {currency: alpha, value: '5'},
    wanted: {currency: root, value: '10'},
  }));
  const {page, origin} = await fixture(t, {
    '/v1/swaps': (url) => {
      const offset = Number(url.searchParams.get('offset'));
      const max = Number(url.searchParams.get('max_block') ?? 120);
      const boundary = calls.length ? 115 : 120;
      const rows = swaps.filter((swap) => swap.block_identifier.index <= Math.min(boundary, max));
      calls.push([offset, max]);
      return {...scope, finalized_height: boundary, swaps: rows.slice(offset, offset + 100),
        total_count: rows.length, next_offset: offset + 100 < rows.length ? offset + 100 : null};
    },
  });
  await page.goto(origin);
  await page.locator('#more-history').click();
  await textMatches(page, '#market-count', '101');
  assert.deepEqual(calls.slice(0, 4), [[0, 120], [100, 120], [0, 115], [100, 115]]);
  assert.equal(await page.locator('#more-history').isVisible(), false);
  assert.match(await page.locator('#market-activity').textContent(), /tROOT/);
  assert.equal(await page.locator('#give-asset option[value="' + ROOT + '"]').textContent(), 'tROOT');
  const prior = await page.locator('#market-activity').textContent();
  await page.locator('#refresh-history').click();
  await page.locator('#more-history').click();
  await textMatches(page, '#market-count', '101');
  assert.equal(await page.locator('#market-activity').textContent(), prior);
});

test('native asset labels remain ROOT on Devnet', async (t) => {
  const network = readConfig({
    SWAP_NETWORK: 'devnet', SWAP_GENESIS_HASH: 'd'.repeat(64),
    SWAP_RELAY_URL: 'http://127.0.0.1:1/api', SWAP_INDEXER_URL: 'http://127.0.0.1:1/api',
  });
  const {page, origin} = await fixture(t, {
    '/v1/swaps': () => ({
      genesis_hash: network.genesisHash, chain_id: network.chainId, finalized_height: 42,
      swaps: [{block_identifier: {index: 41}, gave: {currency: alpha, value: '5'},
        wanted: {currency: root, value: '10'}}],
      total_count: 1,
    }),
  }, {}, network);
  await page.goto(origin);
  await textMatches(page, '#market-activity', 'ROOT');
  assert.doesNotMatch(await page.locator('#market-activity').textContent(), /tROOT/);
  assert.equal(await page.locator('#give-asset option[value="' + ROOT + '"]').textContent(), 'ROOT');
});

test('a complete refresh retires missing assets and clears stale terms, while an incomplete read keeps them', async (t) => {
  let mode = 'three';
  const {page, origin} = await fixture(t, {
    '/v1/assets': () => {
      if (mode === 'incomplete') return {status: 503, body: {error: 'Unavailable'}};
      const list = mode === 'two' ? [root, alpha] : [root, alpha, beta];
      return {assets: list.map((currency) => ({currency}))};
    },
    '/v1/asset': (url) => {
      const id = url.searchParams.get('id');
      const list = mode === 'two' ? [root, alpha] : [root, alpha, beta];
      const currency = list.find((item) => item.metadata.asset_id === id);
      return currency ? {currency} : {status: 404, body: {error: 'Not found'}};
    },
    '/v1/requests': () => ({...scope, height: 43, requests: [], nextCursor: null}),
  });
  await page.goto(origin);
  await page.locator('#give-asset').selectOption(betaId);
  await page.locator('#want-asset').selectOption(ROOT);
  await page.locator('#give-amount').fill('1.777');
  await page.locator('#want-amount').fill('9');
  await page.locator('#board-give').selectOption(betaId);
  await page.locator('#terms-action').click();
  await page.locator('#copy-link').waitFor();
  assert.match(await page.locator('#share-link').inputValue(), /#request=/);

  // An incomplete refresh must preserve the current selection and catalogue.
  mode = 'incomplete';
  await page.locator('#board-refresh').click();
  await textMatches(page, '#assets-note', 'may be incomplete');
  assert.equal(await page.locator('#give-asset').inputValue(), betaId);
  assert.equal(await page.locator('#want-asset').inputValue(), ROOT);
  assert.equal(await page.locator('#give-asset option[value="' + betaId + '"]').count(), 1);
  assert.match(await page.locator('#share-link').inputValue(), /#request=/);

  // Two complete refreshes without BETA retire it from selectors, board filters, markets, demand and share links.
  mode = 'two';
  await page.locator('#board-refresh').click();
  await textMatches(page, '#trade-message', 'BETA is no longer listed');
  await page.locator('#board-refresh').click();
  await page.waitForFunction(() => document.querySelector('#asset-count').textContent === '2');
  for (const selector of ['#give-asset', '#want-asset', '#board-give', '#board-want', '#market-base', '#market-quote', '#demand-asset']) {
    assert.equal(await page.locator(selector + ' option[value="' + betaId + '"]').count(), 0, selector);
  }
  assert.equal(await page.locator('#board-give').inputValue(), '');
  assert.equal(await page.locator('#token-list button[title="' + betaId + '"]').count(), 0);
  assert.equal(await page.locator('#share').isVisible(), false);
  assert.equal(await page.locator('#share-link').inputValue(), '');
  await page.locator('#terms-action').click();
  await textMatches(page, '#trade-message', 'Choose two different IceRoot assets');
  assert.equal(await page.locator('#share').isVisible(), false);
  assert.equal(await page.locator('#share-link').inputValue(), '');

  // If BETA returns on a later complete read, it is listed again without auto-selecting and can be deliberately chosen.
  mode = 'three';
  await page.locator('#board-refresh').click();
  await page.waitForFunction(() => document.querySelector('#asset-count').textContent === '3');
  assert.equal(await page.locator('#give-asset option[value="' + betaId + '"]').count(), 1);
  assert.equal(await page.locator('#want-asset').inputValue(), '');
  await page.locator('#give-asset').selectOption(betaId);
  await page.locator('#want-asset').selectOption(ROOT);
  await page.locator('#terms-action').click();
  await page.locator('#copy-link').waitFor();
  const terms = readLink(await page.locator('#share-link').inputValue(), 'request', config);
  assert.deepEqual(terms, {giveAsset: betaId, giveAmount: '177700', wantAsset: ROOT, wantAmount: '900000000'});
});
