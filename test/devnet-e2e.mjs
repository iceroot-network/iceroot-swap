import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const base = process.env.SWAP_E2E_URL ?? 'http://127.0.0.1:3400';
const relay = process.env.SWAP_RELAY_URL;
const fixture = process.env.SWAP_DEVNET_WALLETS;
if (!relay || !fixture || !['127.0.0.1', 'localhost'].includes(new URL(base).hostname) ||
    !/^127\./.test(new URL(relay).hostname)) {
  throw new Error('Provide local app/relay URLs and a disposable devnet genesis wallets file');
}
const suffix = Array.from(crypto.getRandomValues(new Uint8Array(5)), (x) => String.fromCharCode(65 + x % 26)).join('');
const copperSymbol = 'SWC' + suffix;
const nickelSymbol = 'SWN' + suffix;
const network_identifier = {blockchain: 'iceroot', network: 'devnet'};

async function request(url, init) {
  const response = await fetch(url, {...init, signal: AbortSignal.timeout(10000)});
  const result = await response.json();
  assert.ok(response.ok, JSON.stringify(result));
  return result;
}

function query(path) {
  return request(base + path);
}

function post(path, payload = {}) {
  return request(relay + path, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({network_identifier, ...payload}),
  });
}

async function until(check, description, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(1500);
  }
  throw new Error('Timed out waiting for ' + description);
}

const config = await query('/v1/config');
assert.equal(config.network, 'devnet');
const node = await post('/network/status');
assert.equal(node.metadata.chain_id, 27668);
assert.equal(node.genesis_block_identifier.hash, config.genesisHash);

const browser = await chromium.launch({
  executablePath: process.env.SWAP_CHROMIUM || undefined,
  headless: true,
});
try {
  const maker = await browser.newPage();
  const taker = await browser.newPage({viewport: {width: 390, height: 844}});
  for (const page of [maker, taker]) {
    page.on('pageerror', (error) => console.error(error));
    page.on('response', (r) => {
      if (r.status() >= 400) console.warn('HTTP', r.status(), new URL(r.url()).pathname.split('/')[2]);
    });
    await page.goto(base);
    await page.locator('#create-wallet').click();
    await page.locator('#wallet-address').filter({hasText: 'tice1'}).waitFor();
  }
  const makerAddress = await maker.locator('#wallet-address').textContent();
  const takerAddress = await taker.locator('#wallet-address').textContent();
  assert.notEqual(makerAddress, takerAddress);
  console.log('Two browser test wallets created');

  const {accounts: [genesis]} = JSON.parse(await readFile(fixture, 'utf8'));
  const [funding, {fees}] = await Promise.all([
    post('/account/details', {account_identifier: {address: genesis.address}}), post('/network/fees'),
  ]);
  const fee = (operation) => ({
    minFee: fees.min_fee, witnessAllowance: fees.witness_allowance['ml-dsa-65'],
    addonBytes: fees.add_on_bytes[operation],
  });
  const signed = spawnSync('target/debug/examples/devnet_fund', [], {
    encoding: 'utf8',
    input: JSON.stringify({
      network: config, seed: genesis.seed, maker: makerAddress, taker: takerAddress,
      copper: copperSymbol, nickel: nickelSymbol,
      nonce: (BigInt(funding.mempool_nonce) + 1n).toString(),
      transferFees: fee('TRANSFER'), createFees: fee('ASSET_CREATE'),
    }),
  });
  assert.equal(signed.status, 0, signed.stderr);
  const fundingResult = await post('/transaction/submit', {transactions: JSON.parse(signed.stdout)
    .map(({transaction}) => ({signed_transaction: transaction}))});
  assert.equal(fundingResult.accepted.length, 3);
  const lookupAccount = (address) => query('/v1/account?' + new URLSearchParams({address}));
  const amount = (account, symbol) => account.balances?.find((line) => line.currency.symbol === symbol);
  const [makerStart, takerStart] = await until(async () => {
    const accounts = await Promise.all([lookupAccount(makerAddress), lookupAccount(takerAddress)]);
    return amount(accounts[0], copperSymbol) && amount(accounts[1], nickelSymbol) && accounts;
  }, 'fixture transfers and asset issuance');
  const copper = amount(makerStart, copperSymbol).currency.metadata.asset_id;
  const nickel = amount(takerStart, nickelSymbol).currency.metadata.asset_id;
  const root = '0'.repeat(64);
  console.log('Devnet ROOT and two fixed-supply assets credited');

  async function quote(send, receive, sendAmount, receiveAmount, expiry = '120') {
    await maker.locator('[data-tab=make]').click();
    await maker.locator('#give-asset').selectOption(send);
    await maker.locator('#want-asset').selectOption(receive);
    await maker.locator('#give-amount').fill(sendAmount);
    await maker.locator('#want-amount').fill(receiveAmount);
    await maker.locator('#expiry-blocks').fill(expiry);
    await maker.locator('#terms-action').click();
    await maker.locator('#approve-offer').click();
    await maker.locator('#share-link').waitFor();
    return maker.locator('#share-link').inputValue();
  }

  async function take(link, sendLabel, receiveLabel) {
    if (typeof link === 'string') {
      await taker.locator('[data-tab=take]').click();
      await taker.locator('#quote-link').fill(link);
      await taker.locator('#review').click();
    }
    await taker.locator('#review-panel').waitFor();
    assert.equal(await taker.locator('#take-send').textContent(), sendLabel);
    assert.equal(await taker.locator('#take-receive').textContent(), receiveLabel);
    const body = typeof link !== 'string' ? link : await taker.evaluate(async (link) => {
      const {readLink} = await import('/protocol.mjs');
      const signer = await import('/signer/swap_signer.js');
      await signer.default();
      const config = await fetch('/v1/config').then((reply) => reply.json());
      return JSON.parse(signer.inspect_quote(readLink(link, 'quote', config)));
    }, link);
    const submitted = taker.waitForResponse((reply) => reply.url() === base + '/v1/submit');
    await taker.locator('#submit').click();
    const response = await submitted;
    const answer = await response.json();
    assert.ok(response.ok(), JSON.stringify(answer));
    const hash = answer.accepted[0].hash;
    const path = '/v1/activity?' + new URLSearchParams({offer_id: body.offerId, tx: hash});
    const row = await until(async () => {
      const result = await query(path);
      return ['included', 'finalized'].includes(result.state) && result;
    }, 'on-chain inclusion');
    const feed = await query('/v1/swaps?' + new URLSearchParams({offer_id: body.offerId}));
    if (feed.finalized_height < row.swap.block_identifier.index) assert.deepEqual(feed.swaps, []);
    console.log('Swap included at block ' + row.swap.block_identifier.index + ' (' + hash + ')');
    const fee = await taker.locator('#take-fee').textContent();
    const paid = await taker.evaluate(async (fee) => (await import('/protocol.mjs')).toUnits(fee.split(' ')[0], 18), fee);
    return {path, hash, body, fee: BigInt(paid)};
  }

  for (const page of [maker, taker]) {
    await page.locator('#wallet-refresh').click();
    await page.locator('#post-request:enabled').waitFor();
    await page.locator('#wallet-balances li').first().waitFor();
    // Refreshing wallet balances discovers held assets. Explicitly load the maker's counterasset.
  }
  await taker.locator('#give-asset').selectOption(root);
  await taker.locator('#want-asset').selectOption(nickel);
  // Request the maker's asset by ID via the chain-scoped RFQ link.
  const rfq = await taker.evaluate(async ({root, copper}) => {
    const {makeRequestLink} = await import('/protocol.mjs');
    const chain = await fetch('/v1/config').then((response) => response.json());
    return makeRequestLink(location.origin + '/', chain, {
      giveAsset: root, giveAmount: '2000000000000000000', wantAsset: copper, wantAmount: '500',
    });
  }, {root, copper});
  await maker.locator('[data-tab=make]').click();
  await maker.locator('#request-link').fill(rfq);
  await maker.locator('#load-request').click();
  await maker.locator('#trade-message').filter({hasText: 'Request loaded'}).waitFor();
  assert.equal(await maker.locator('#give-amount').inputValue(), '5');
  assert.equal(await maker.locator('#want-amount').inputValue(), '2');

  const button = (page, name) => page.getByRole('button', {name, exact: true});
  await taker.locator('#want-asset').selectOption(copper);
  await taker.locator('#give-amount').fill('2');
  await taker.locator('#want-amount').fill('5');
  await taker.locator('#post-request').click();
  const posted = taker.waitForResponse((r) => r.url().endsWith('/requests') && r.request().method() === 'POST');
  await taker.locator('#board-confirm').click();
  assert.equal((await posted).status(), 201);
  await button(taker, 'View replies').click();
  await taker.locator('#board-local').filter({hasText: 'No replies yet'}).waitFor();
  await maker.locator('#board-refresh').click();
  await button(maker, 'Reply with quote').click();
  await maker.locator('#board-confirm').click();
  const delivered = maker.waitForResponse((r) => r.url().endsWith('/quotes') && r.request().method() === 'POST');
  await maker.locator('#approve-offer').click();
  const receipt = await delivered;
  assert.equal(receipt.status(), 201);
  const {offerId} = await receipt.json();
  await button(taker, 'Refresh replies').click();
  await button(taker, 'Review quote').click();
  const first = await take({offerId}, '2 ROOT', '5 ' + copperSymbol);
  assert.equal((await query('/v1/requests')).requests.length, 0);
  console.log('Restricted reply taken, listing withdrawn');
  const [afterMaker, afterTaker] = await Promise.all([lookupAccount(makerAddress), lookupAccount(takerAddress)]);
  assert.equal(afterMaker.nonce, '1');
  assert.equal(afterTaker.nonce, '1');
  assert.equal(amount(afterTaker, copperSymbol).value, '500');
  assert.equal(amount(afterMaker, copperSymbol).value, '29500');

  const native = (account) => BigInt(amount(account, 'ROOT').value);
  assert.equal(native(afterMaker), native(makerStart) + 2000000000000000000n);
  assert.equal(native(afterTaker), native(takerStart) - 2000000000000000000n - first.fee);
  await taker.locator('#activity-state').filter({hasText: 'Finalized'}).waitFor({timeout: 20 * 60 * 1000});
  const alternateRequest = await taker.evaluate(async ({nickel, copper}) => {
    const {makeRequestLink} = await import('/protocol.mjs');
    const chain = await fetch('/v1/config').then((response) => response.json());
    return makeRequestLink(location.origin + '/', chain, {
      giveAsset: nickel, giveAmount: '400', wantAsset: copper, wantAmount: '300',
    });
  }, {nickel, copper});
  await maker.locator('#request-link').fill(alternateRequest);
  await maker.locator('#load-request').click();
  await maker.locator('#trade-message').filter({hasText: 'Request loaded'}).waitFor();
  const secondLink = await quote(copper, nickel, '3', '4');
  const alternativeLink = await quote(copper, nickel, '2', '4');
  const second = await take(secondLink, '4 ' + nickelSymbol, '3 ' + copperSymbol);
  await taker.locator('#quote-link').fill(alternativeLink);
  await taker.locator('#review').click();
  await taker.locator('#trade-message').filter({hasText: 'maker nonce changed'}).waitFor();
  const [finalMaker, finalTaker] = await Promise.all([lookupAccount(makerAddress), lookupAccount(takerAddress)]);
  assert.equal(native(finalMaker), native(afterMaker));
  assert.equal(native(finalTaker), native(afterTaker) - second.fee);
  assert.equal(finalMaker.nonce, '2');
  assert.equal(finalTaker.nonce, '2');
  assert.equal(amount(finalTaker, copperSymbol).value, '800');
  assert.equal(amount(finalTaker, nickelSymbol).value, '29600');
  assert.equal(amount(finalMaker, copperSymbol).value, '29200');
  assert.equal(amount(finalMaker, nickelSymbol).value, '400');
  console.log('Exact asset balances and stale alternate quote verified');

  await Promise.all([first, second].map(async ({path, hash, body}) => {
    await until(async () => (await query(path)).state === 'finalized', 'swap finality', 20 * 60 * 1000);
    const feed = await query('/v1/swaps?' + new URLSearchParams({offer_id: body.offerId}));
    assert.equal(feed.swaps[0].transaction_identifier.hash, hash);
    console.log('Finalized trade present in the JSON feed (' + hash + ')');
  }));
} finally {
  await browser.close();
}
