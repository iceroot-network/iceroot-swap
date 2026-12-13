import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROOT } from '../web/protocol.mjs';
import { asset, currencies, fixture } from './board-fixture.mjs';

const button = (page, name) => page.getByRole('button', {name, exact: true});
const shows = (page, selector, hasText) => page.locator(selector).filter({hasText}).waitFor();
async function createKey(page) {
  await page.locator('#create-wallet').click();
  await shows(page, '#wallet-address', 'tice1');
  await page.locator('#wallet-balances li').first().waitFor();
  return page.locator('#wallet-address').textContent();
}

async function publicDraft(page) {
  await page.locator('#give-asset').selectOption(ROOT);
  await page.locator('#want-asset').selectOption(asset);
  await page.locator('#give-amount').fill('2');
  await page.locator('#want-amount').fill('5.01');
  await page.locator('#post-request').click();
  await shows(page, '#board-details', 'Anyone can see these terms and copy them.');
  assert.equal(await page.locator('#board-expiry').inputValue(), '120');
  assert.match(await page.locator('#board-details').textContent(), /Expiry block 220/);
  assert.match(await page.locator('#board-details').textContent(), new RegExp(asset));
}

async function tradePair(t, lifetime = 120, loseReceipt = false) {
  const fixtureData = await fixture(t);
  const taker = await fixtureData.open();
  await publicDraft(taker);
  await taker.locator('#board-expiry').fill(String(lifetime));
  await taker.locator('#board-confirm').click();
  await button(taker, 'View replies').click();
  await shows(taker, '#board-local', 'No replies yet');
  const maker = await fixtureData.open(1280);
  const makerAddress = await createKey(maker);
  const attempts = [];
  if (loseReceipt) {
    await maker.route('**/v1/requests/*/quotes', async (route) => {
      attempts.push(route.request().postData());
      if (attempts.length !== 1) return route.continue();
      const delivered = await route.fetch();
      assert.equal(delivered.status(), 201);
      await route.abort();
    });
  }
  await button(maker, 'Reply with quote').click();
  await shows(maker, '#board-details', 'You send 5.01 ALPHA');
  await shows(maker, '#board-details', 'You receive 2 tROOT');
  await shows(maker, '#board-details', 'No funds are reserved');
  assert.equal(await maker.locator('#board-expiry').inputValue(), String(Math.min(130, 100 + lifetime)));
  await maker.locator('#board-confirm').click();
  await maker.locator('#approve-offer').click();
  if (loseReceipt) {
    await shows(maker, '#board-message', 'A signed copy may already exist');
    await button(maker, 'Retry delivery').click();
  }
  await shows(maker, '#board-message', 'Signed quote delivered');
  if (loseReceipt) {
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
  }
  await button(taker, 'Refresh replies').click();
  await shows(taker, '#board-local', makerAddress);
  const takerAddress = await createKey(taker);
  assert.notEqual(takerAddress, makerAddress);
  return {...fixtureData, maker, taker};
}

test('wallet-free public posting, keyboard cancellation, direction filters and withdrawal', async (t) => {
  const {open, model, base} = await fixture(t);
  model.assets = currencies.slice(0, 1);
  const page = await open();
  await shows(page, '#board-state', 'A pair needs a second asset');
  assert.equal(await page.locator('#post-request').isDisabled(), true);
  model.assets = currencies;
  await page.locator('#board-refresh').click();
  await publicDraft(page);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#post-request').evaluate((el) => el === document.activeElement), true);
  assert.equal((await (await fetch(base + '/v1/requests')).json()).requests.length, 0);
  await page.locator('#post-request').click();
  for (const value of ['1', '721', '2.5']) {
    await page.locator('#board-expiry').fill(value);
    assert.equal(await page.locator('#board-expiry').evaluate((input) => input.validity.valid), false);
  }
  const submitted = [];
  await page.route('**/v1/requests', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    submitted.push(route.request().postData());
    if (submitted.length !== 1) return route.continue();
    const created = await route.fetch();
    assert.equal(created.status(), 201);
    await route.abort();
  });
  await page.locator('#board-expiry').fill('720');
  await page.locator('#board-confirm').click();
  await button(page, 'Retry delivery').click();
  await shows(page, '#board-message', 'Request posted');
  assert.equal(submitted.length, 2);
  assert.equal(submitted[0], submitted[1]);
  const {requests} = await (await fetch(base + '/v1/requests')).json();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].expiryHeight, 820);
  assert.deepEqual(Object.keys(requests[0]).sort(), ['chainId', 'createdAt', 'expiresAt', 'expiryHeight',
    'genesisHash', 'giveAmount', 'giveAsset', 'id', 'wantAmount', 'wantAsset']);
  await page.locator('#board-give').selectOption(ROOT);
  await page.locator('#board-want').selectOption(asset);
  await shows(page, '#board-list', 'Your request');
  await page.locator('#board-list summary').click();
  assert.deepEqual(await page.locator('#board-list code').allTextContents(), [ROOT, asset]);
  await page.locator('#board-reverse').click();
  await shows(page, '#board-state', 'No open requests for this pair');
  await button(page, 'Withdraw request').click();
  await shows(page, '#board-details', 'Copies may still be used before block 820');
  await page.locator('#board-confirm').click();
  await shows(page, '#board-message', 'Request closed');
  assert.equal((await (await fetch(base + '/v1/requests')).json()).requests.length, 0);
  assert.equal(model.submitted.length, 0);
});

test('two test keys exchange a real signed offer and submit once despite lost responses', async (t) => {
  const {maker, taker, base, model} = await tradePair(t, 120, true);
  for (const page of [maker, taker]) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  }
  const {requests: [request]} = await (await fetch(base + '/v1/requests')).json();
  assert.equal((await fetch(base + '/v1/requests/' + request.id + '/quotes')).status, 403);
  await button(taker, 'Review quote').click();
  await shows(taker, '#take-send', '2 tROOT');
  await shows(taker, '#take-receive', '5.01 ALPHA');
  await shows(taker, '#take-fee', 'tROOT');
  let attempts = 0;
  await taker.route('**/v1/requests/' + request.id, async (route) => {
    if (route.request().method() === 'DELETE' && ++attempts === 1) return route.abort();
    return route.continue();
  });
  await taker.locator('#submit').click();
  await shows(taker, '#activity-state', 'Submission unknown');
  await shows(taker, '#board-withdrawal', 'may still be open');
  await button(taker, 'Retry withdrawal').click();
  await shows(taker, '#board-withdrawal', 'withdrawn');
  assert.equal(attempts, 2);
  assert.equal(model.submitted.length, 1);
  assert.match(model.submitted[0], /^01030000000b00/);
  assert.equal((await (await fetch(base + '/v1/requests')).json()).requests.length, 0);
});

test('changed listing terms and a consensus pause stop a reviewed trade before broadcast', async (t) => {
  const {taker, model} = await tradePair(t);
  const inbox = taker.waitForResponse('**/v1/requests/*/quotes');
  await button(taker, 'Review quote').click();
  await shows(taker, '#take-send', '2 tROOT');
  const data = await (await inbox).json();
  data.request.giveAmount = '1';
  await taker.route('**/v1/requests/*/quotes', (route) => route.fulfill({json: data}), {times: 1});
  await taker.locator('#submit').click();
  await shows(taker, '#trade-message', 'request data');
  assert.equal(model.submitted.length, 0);
  await button(taker, 'Review quote').click();
  await shows(taker, '#take-send', '2 tROOT');
  model.paused = true;
  await taker.locator('#submit').click();
  await shows(taker, '#trade-message', /unavailable|paused/i);
  assert.equal(model.submitted.length, 0);
});

test('server rechecks the maker nonce and a removed reply cannot be taken from a stale inbox', async (t) => {
  const {maker, taker, model} = await tradePair(t, 2);
  model.nonce = '1';
  await button(taker, 'Refresh replies').click();
  await shows(taker, '#board-local', 'No usable quotes remain');
  model.nonce = '0';
  await button(taker, 'Refresh replies').click();
  await button(taker, 'Review quote').waitFor();
  await button(maker, 'Remove my reply').click();
  await shows(maker, '#board-details', 'Copies may still be used before block 102');
  await maker.locator('#board-confirm').click();
  await shows(maker, '#board-message', 'Hosted reply removed');
  await button(taker, 'Review quote').click();
  await shows(taker, '#board-message', 'removed or is no longer usable');
  assert.equal(await taker.locator('#submit').isVisible(), false);
  model.height = 101;
  await taker.locator('#board-refresh').click();
  await shows(taker, '#board-state', 'No open requests');
  await taker.reload();
  await shows(taker, '#board-state', 'No open requests');
  assert.equal(await taker.locator('#wallet-open').isVisible(), false);
  assert.equal(await taker.locator('#board-mine').isVisible(), false);
  assert.equal(model.submitted.length, 0);
});

test('a new or invalid private request clears the previous signed offer and all copy controls', async (t) => {
  const {open, base} = await fixture(t);
  const page = await open();
  const previous = await createKey(page);
  await page.locator('[data-tab=make]').click();
  const request = await page.evaluate(async ({asset, ROOT, base}) => {
    const {makeRequestLink} = await import('/protocol.mjs');
    const config = await fetch('/v1/config').then((r) => r.json());
    return makeRequestLink(base + '/', config, {
      giveAsset: ROOT, giveAmount: '200000000', wantAsset: asset, wantAmount: '501',
    });
  }, {asset, ROOT, base});
  await page.locator('#request-link').fill(request);
  assert.ok(await page.locator('#terms-action').isDisabled());
  await page.locator('#load-request').click();
  await page.locator('#terms-action').click();
  await shows(page, '#offer-terms', '5.01 ALPHA');
  await page.locator('#approve-offer').click();
  await page.locator('#copy-link').waitFor();
  assert.match(await page.locator('#share-link').inputValue(), /#quote=/);
  await page.locator('#request-link').fill('invalid');
  assert.equal(await page.locator('#share-link').inputValue(), '');
  await page.locator('#load-request').click();
  await shows(page, '#trade-message', 'connected chain');
  assert.equal(await page.locator('#give-amount').inputValue(), '');
  assert.ok(await page.locator('#copy-link').isHidden());
  assert.ok(await page.locator('#terms-action').isDisabled());
  await page.goto(request);
  await shows(page, '.trade-card > .key-warning', 'Reloading or closing');
  await page.reload();
  await shows(page, '#trade-message', 'Request loaded');
  assert.equal(await page.locator('#wallet-address').textContent(), '');
  assert.notEqual(await createKey(page), previous);
});

test('unconfirmed broadcast stays blocked until the last usable block is finalized', async (t) => {
  const {taker, model} = await tradePair(t, 2);
  await button(taker, 'Review quote').click();
  await taker.locator('#submit').click();
  await shows(taker, '#activity-state', 'Submission unknown');
  await shows(taker, '#board-withdrawal', 'withdrawn');
  model.height = 102;
  await shows(taker, '#activity-state', 'Expired without a fill');
  assert.equal(model.submitted.length, 1);
});
