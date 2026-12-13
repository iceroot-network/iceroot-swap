import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test} from 'node:test';
import {engine} from './engine.mjs';
import {makeServer, readConfig} from '../server.mjs';
import {mockWallet} from './wallet-harness.mjs';

const account = 'tice1' + 'x'.repeat(58);
const offer = {offerId: '5'.repeat(64), offerFile: '{"makerNonce":9007199254740993}'};
const terms = {giveAsset: '0'.repeat(64), giveAmount: '12', wantAsset: '4'.repeat(64),
  wantAmount: '1500', makerNonce: '9007199254740993', expiryHeight: 130};
const receipt = {offerId: offer.offerId, transactionId: '6'.repeat(64), status: 'submitted'};

for (const kind of ['mobile', 'desktop']) {
  test(kind + ' encrypted exchange, pinning, one-use link, signed result and pre-claim cancellation', async (t) => {
    const network = readConfig({});
    const server = makeServer({...network, demandDb: ':memory:'}, () => { throw new Error('No upstream'); });
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const requests = [];
    const links = [];
    const answers = [];
    const mock = mockWallet({network, origin, kind, account,
      approve(params) {
        requests.push(params);
        return true;
      },
      sign() { return offer; },
      take() { return receipt; },
    });
    await page.exposeFunction('wallet', (data) => {
      if (data) {
        links.push(data);
        if (links.length < 4) {
          const answer = mock.openLink(data.url);
          answer.catch(() => page.evaluate(() => window.connector.cancel()));
          answers.push(answer);
        }
      }
    });
    const fallback = await page.goto(origin + '/wallet/' + kind);
    assert.equal(fallback.status(), 200);
    const setup = await page.evaluate(async ({kind, network}) => {
      const {createWalletConnector} = await import('/connect.mjs');
      window.connector = createWalletConnector({onLink: window.wallet});
      return window.connector.connect(kind, network);
    }, {kind, network});
    assert.equal(setup, account);
    await assert.rejects(mock.openLink(links[0].url));
    await assert.rejects(mock.openLink(links[0].url.replace('/wallet/', '/wallet/../wallet/')));
    const result = await page.evaluate((terms) => window.connector.signSwapOffer(terms), terms);
    assert.deepEqual(result, offer);
    const input = {...offer, takerNonce: '3', fee: '100'};
    assert.deepEqual(await page.evaluate((terms) => window.connector.takeSwapOffer(terms), input), receipt);
    const responses = await Promise.all(answers);
    assert.equal(new Set(responses.map((r) => r.publicKey)).size, 1);
    assert.deepEqual(requests.map((r) => r.payload), [{}, terms, input]);
    assert.deepEqual(links.map((info) => info.code), requests.map((r) => r.digest.slice(0, 8)));
    const pending = page.evaluate((terms) =>
      window.connector.takeSwapOffer(terms).catch((error) => error.possibleBroadcast), input);
    const wait = Date.now() + 5000;
    while (links.length < 4 && Date.now() < wait) await new Promise((resolve) => setTimeout(resolve, 20));
    const closed = page.waitForResponse((r) => r.url().endsWith('/v1/wallet/response') &&
      r.request().method() === 'DELETE', {timeout: 5000});
    await page.evaluate(() => window.connector.cancel());
    assert.equal(await pending, false);
    assert.equal((await closed).status(), 200);
    await assert.rejects(mock.openLink(links[3].url));
    assert.equal(requests.length, 3);
  });
}

test('browser maker and mobile taker approve a board swap without a second page submission', async (t) => {
  const {readFile} = await import('node:fs/promises');
  const {asset, fixture} = await import('./board-fixture.mjs');
  const signer = await import('../web/signer/swap_signer.js');
  await signer.default({module_or_path: await readFile(new URL('../web/signer/swap_signer_bg.wasm', import.meta.url))});
  const {open, model, base} = await fixture(t);
  const network = readConfig({});
  const chain = JSON.stringify(network);
  const maker = new signer.TestWallet();
  const taker = new signer.TestWallet();
  t.after(() => { maker.free(); taker.free(); });
  const approvals = [];
  const submissions = [];
  let decline = true;
  const rootId = '0'.repeat(64);
  const extension = mockWallet({
    kind: 'browser', origin: base, network, account: maker.address(),
    approve(request) {
      approvals.push(request.method);
      return !decline;
    },
    sign(terms) {
      assert.deepEqual(terms, {makerNonce: '0', giveAsset: asset, giveAmount: '501',
        wantAsset: rootId, wantAmount: '200000000', expiryHeight: 130});
      const body = maker.sign_quote(chain, JSON.stringify({...terms, carryKey: true}));
      const {offerId} = JSON.parse(signer.verify_quote(chain, body));
      return {offerId, offerFile: signer.offer_file(chain, body)};
    },
  });
  const mobile = mockWallet({
    kind: 'mobile', origin: base, network, account: taker.address(),
    approve(request) {
      approvals.push(request.method);
      return !decline;
    },
    take({offerFile, offerId, fee, takerNonce}) {
      const body = signer.offer_body(chain, offerFile);
      const terms = JSON.parse(signer.verify_quote(chain, body));
      assert.equal(terms.offerId, offerId);
      assert.equal(terms.maker, maker.address());
      assert.equal(takerNonce, '1');
      const fees = {minFee: '1', witnessAllowance: 3309, addonBytes: 30};
      const transaction = JSON.parse(taker.sign_take(chain, JSON.stringify({body, takerNonce, fees}), fee));
      submissions.push(transaction);
      return {offerId, transactionId: transaction.hash, status: 'submitted'};
    },
  });

  const button = (page, name) => page.getByRole('button', {name, exact: true});
  const shows = (page, selector, hasText) => page.locator(selector).filter({hasText}).waitFor();
  const buyer = await open();
  await buyer.locator('#give-asset').selectOption(rootId);
  await buyer.locator('#want-asset').selectOption(asset);
  await buyer.locator('#give-amount').fill('2');
  await buyer.locator('#want-amount').fill('5.01');
  await buyer.locator('#post-request').click();
  await buyer.locator('#board-confirm').click();
  await button(buyer, 'View replies').click();

  const seller = await open(1280);
  await seller.locator('#connect-browser').click();
  await shows(seller, '#wallet-message', 'Website access');
  assert.equal(await seller.locator('#wallet-open').isVisible(), false);
  await seller.exposeFunction('requestFromExtension', (message) => extension.provider.request(message));
  await seller.evaluate(() => {
    window.iceroot = {isIceRoot: true, swapVersion: 1, request: window.requestFromExtension};
  });
  await seller.locator('#connect-browser').click();
  await shows(seller, '#wallet-message', 'declined');
  assert.equal(await seller.locator('#wallet-open').isVisible(), false);
  assert.equal(await seller.locator('#create-wallet').isVisible(), true);
  decline = false;
  await seller.locator('#connect-browser').click();
  await shows(seller, '#wallet-address', maker.address());
  assert.equal(await seller.locator('.trade-card > .key-warning').isVisible(), false);
  await button(seller, 'Reply with quote').click();
  await seller.locator('#board-confirm').click();
  await shows(seller, '#board-message', 'Signed quote delivered');

  async function returnFromMobile() {
    await buyer.locator('#open-wallet').waitFor();
    const url = await buyer.locator('#open-wallet').getAttribute('href');
    assert.equal(await buyer.locator('#link-qr').evaluate((canvas) => canvas.width > 150), true);
    const code = await buyer.locator('#link-code').textContent();
    const answer = await mobile.openLink(url);
    assert.ok(code.includes(answer.digest.slice(0, 8)));
    await buyer.locator('#wallet-link-dialog').waitFor({state: 'hidden'});
  }
  await buyer.locator('#connect-mobile').click();
  await returnFromMobile();
  await shows(buyer, '#wallet-address', taker.address());
  await button(buyer, 'Refresh replies').click();
  await button(buyer, 'Review quote').click();
  await shows(buyer, '#take-send', '2 tROOT');
  await shows(buyer, '#take-receive', '5.01 ALPHA');
  decline = true;
  await buyer.locator('#submit').click();
  await returnFromMobile();
  await shows(buyer, '#trade-message', 'declined');
  assert.equal(submissions.length, 0);
  assert.equal((await (await fetch(base + '/v1/requests')).json()).requests.length, 1);

  decline = false;
  await button(buyer, 'Review quote').click();
  await buyer.locator('#submit').click();
  await returnFromMobile();
  await shows(buyer, '#activity-state', 'Submitted');
  await shows(buyer, '#board-withdrawal', 'withdrawn');
  assert.equal(submissions.length, 1);
  assert.match(submissions[0].transaction, /^01030000000b00/);
  assert.equal(await buyer.locator('#activity-hash').textContent(), submissions[0].hash);
  assert.deepEqual(approvals, ['connectSwap', 'connectSwap', 'signSwapOffer', 'connectSwap', 'takeSwapOffer', 'takeSwapOffer']);
  assert.equal(model.submitted.length, 0);
  await seller.locator('#disconnect-wallet').click();
  assert.equal(await seller.locator('#wallet-open').isVisible(), false);
  assert.equal(await seller.locator('.trade-card > .key-warning').isVisible(), true);
});
