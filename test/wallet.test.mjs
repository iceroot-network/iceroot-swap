import {once} from 'node:events';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {makeServer, readConfig} from '../server.mjs';
import {browserSupported, createWalletConnector, wire} from '../web/connect.mjs';
import {mockWallet} from './wallet-harness.mjs';

const network = readConfig({});
const origin = 'https://swap.iceroot.com';
const account = 'tice1' + 'x'.repeat(58);
const offer = {offerId: '5'.repeat(64), offerFile: '{"makerNonce":9007199254740993}'};
const terms = {giveAsset: '0'.repeat(64), giveAmount: '12', wantAsset: '4'.repeat(64),
  wantAmount: '1500', makerNonce: '9007199254740993', expiryHeight: 130};
const input = {...offer, takerNonce: '2', fee: '888'};
const receipt = {offerId: offer.offerId, transactionId: '6'.repeat(64), status: 'unknown'};

function browser({approve = () => true, sign = () => offer, take = () => receipt} = {}) {
  const events = [];
  const info = [];
  const page = {postMessage(...event) { events.push(event); }, location: {origin}};
  page.top = page;
  const mock = mockWallet({origin, kind: 'browser', account, network, approve, sign, take});
  page.iceroot = mock.provider;
  const connector = createWalletConnector({page, onLink(value) { info.push(value); }});
  return {connector, page, events, info};
}

test('browser swap is explicitly advertised, scoped to the top frame and approved per method', async () => {
  const approvals = [];
  const {page, connector, info, events} = browser({approve(request) { approvals.push(request); return true; }});
  page.top = {};
  assert.equal(browserSupported(page), false);
  await assert.rejects(connector.connect('browser', network));
  page.top = page;
  page.iceroot.swapVersion = 0;
  await assert.rejects(connector.connect('browser', network));
  page.iceroot.swapVersion = 1;
  await assert.rejects(connector.connect('browser', {...network, genesisHash: 'f'.repeat(64)}));
  await assert.rejects(connector.takeSwapOffer(input));
  assert.equal(await connector.connect('browser', network), account);
  await assert.rejects(connector.connect('browser', network));
  assert.deepEqual(await connector.signSwapOffer(terms), offer);
  assert.deepEqual(await connector.takeSwapOffer(input), receipt);
  assert.equal(new Set(approvals.map((p) => p.requestId)).size, 3);
  assert.equal(new Set(approvals.map((p) => p.sessionId)).size, 1);
  assert.deepEqual(approvals.map((p) => p.method), ['connectSwap', 'signSwapOffer', 'takeSwapOffer']);
  assert.deepEqual(approvals.map((p) => p.payload), [{}, terms, input]);
  assert.ok(approvals.every((p) => p.origin === origin));
  assert.ok(info.filter(Boolean).every((value) => value.url === null));
  connector.disconnect();
  assert.equal(connector.account, null);
  assert.deepEqual(events, [[{channel: 'iceroot:provider:swap-cancel',
    sessionId: approvals[0].sessionId, requestId: null}, origin]]);
  await assert.rejects(connector.signSwapOffer(terms));
});

test('browser rejects edited, out-of-range, overly large and unsafe numeric fields before prompting', async () => {
  let count = 0;
  const {connector} = browser({approve: () => ++count});
  await connector.connect('browser', network);
  for (const invalid of [{expiryHeight: 2 ** 32}, {expiryHeight: 7.1}, {makerNonce: 25},
    {makerNonce: '18446744073709551615'}, {giveAmount: '0'}, {wantAmount: '02'},
    {wantAsset: terms.giveAsset}, {wantAmount: (2n ** 128n).toString()}, {unexpected: true}]) {
    await assert.rejects(connector.signSwapOffer({...terms, ...invalid}));
  }
  for (const invalid of [{offerFile: 'x'.repeat(16385)}, {offerFile: '"'.repeat(16384)}, {takerNonce: '0'},
    {takerNonce: '18446744073709551616'}, {fee: '-5'}, {fee: 2}]) {
    await assert.rejects(connector.takeSwapOffer({...input, ...invalid}), {possibleBroadcast: false});
  }
  assert.equal(count, 1);
});

test('denial, late approval and account changes never switch the signer or resubmit', async () => {
  const {connector, page} = browser({approve: ({method}) => method === 'connectSwap'});
  await connector.connect('browser', network);
  await assert.rejects(connector.takeSwapOffer(input), {possibleBroadcast: false});
  const request = page.iceroot.request;
  for (const override of [{account: 'tice1' + 'z'.repeat(58)}, {digest: '8'.repeat(64)}, {requestId: '1'.repeat(64)},
    {network: 'devnet'}, {genesisHash: '3'.repeat(64)}, {chainId: 1}, {result: {...receipt, offerId: '9'.repeat(64)}}]) {
    page.iceroot.request = async (message) => ({...await request(message), ...override});
    await assert.rejects(connector.takeSwapOffer(input), {possibleBroadcast: true});
  }
  const started = Promise.withResolvers();
  const wait = Promise.withResolvers();
  page.iceroot.request = async (message) => {
    started.resolve();
    await wait.promise;
    return request(message);
  };
  const job = connector.takeSwapOffer(input);
  await started.promise;
  await assert.rejects(connector.takeSwapOffer(input));
  connector.cancel();
  wait.resolve();
  await assert.rejects(job, {possibleBroadcast: true});
  assert.equal(connector.account, account);
  assert.equal(connector.kind, 'browser');
  assert.equal(connector.busy, false);
});

test('mobile pins the session signing key, rejects altered signatures, replay, wrong origins and expired digests', async () => {
  const data = {version: 1, kind: 'mobile', account: null, origin, method: 'connectSwap', network: network.network,
    genesisHash: network.genesisHash, chainId: network.chainId, payload: {}, requestId: '5'.repeat(64),
    sessionId: '4'.repeat(64), expiresAt: Date.now() + 5000};
  const request = {...data, digest: await wire.digestOf(data)};
  const wallet = () => mockWallet({network, origin, kind: 'mobile', account, approve: () => true});
  const app = wallet();
  for (const delta of [{kind: 'desktop'}, {origin: 'https://evil.example'}, {expiresAt: Date.now() - 1},
    {version: 2}, {digest: '0'.repeat(64)}, {method: 'signMessage'}]) {
    await assert.rejects(app.respond({...request, ...delta}));
  }
  const response = await app.respond(request);
  await assert.rejects(app.respond(request));
  const {publicKey} = response;
  await wire.checkReply(response, request, {publicKey});
  await assert.rejects(wire.checkReply(await wallet().respond(request), request, {publicKey}));
  await assert.rejects(wire.checkReply({...response, signature: '1'.repeat(128)}, request, {publicKey}));
  await assert.rejects(wire.checkReply({...response, account: 'tice1' + 'a'.repeat(58)}, request, {publicKey}));

  const key = await wire.keyFor('a'.repeat(64));
  const packet = await wire.seal(key, 'response', request.requestId, response);
  assert.equal(packet.includes(publicKey), false);
  assert.deepEqual(await wire.open(key, 'response', request.requestId, packet), response);
  await assert.rejects(wire.open(key, 'request', request.requestId, packet));
  await assert.rejects(wire.open(key, 'response', '2'.repeat(64), packet));
});

async function relay(t) {
  const server = makeServer({...network, demandDb: ':memory:'}, () => { throw new Error('Unexpected upstream'); });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return async (method, path, token, body, from = base) => {
    const response = await fetch(base + '/v1/wallet/' + path, {method, headers: {
      ...(from ? {Origin: from} : {}), ...(token && {Authorization: 'Bearer ' + token}),
      'Content-Type': 'application/json',
    }, body: body && JSON.stringify(body)});
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.has('access-control-allow-origin'), false);
    return {status: response.status, json: await response.json(), retry: response.headers.get('retry-after')};
  };
}

test('relay separates page, link and claim authority, cancels before signing and returns only one response', async (t) => {
  const call = await relay(t);
  const page = '1'.repeat(64);
  const link = '2'.repeat(64);
  const packet = '3'.repeat(100);
  const data = {requestId: await wire.sha(link), packet, expiresAt: Date.now() + 60000};
  assert.equal((await call('POST', 'start', page, data, 'https://evil.example')).status, 403);
  assert.equal((await call('POST', 'start', page, data, null)).status, 403);
  assert.equal((await call('POST', 'start', page, {...data, packet: 'a'.repeat(45000)})).status, 413);
  assert.equal((await call('POST', 'start', page, {...data, expiresAt: 100})).status, 400);
  assert.equal((await call('POST', 'start', page, data)).status, 201);
  assert.equal((await call('GET', 'response?token=' + link, page)).status, 400);
  assert.equal((await call('GET', 'response', '')).status, 401);
  assert.equal((await call('GET', 'response', link)).status, 404);
  assert.equal((await call('GET', 'response', page)).status, 202);
  assert.equal((await call('POST', 'request', page, {})).status, 404);
  const results = await Promise.all([call('POST', 'request', link, {}, null), call('POST', 'request', link, {}, null)]);
  assert.deepEqual(results.map(({status}) => status).sort(), [200, 404]);
  const claim = results.find((r) => r.json.packet === packet).json.claimToken;
  assert.equal((await call('POST', 'response', claim, {packet})).status, 409);
  assert.equal((await call('POST', 'claim', claim, {})).status, 200);
  assert.equal((await call('POST', 'claim', claim, {})).status, 409);
  assert.equal((await call('POST', 'response', link, {packet})).status, 404);
  assert.equal((await call('POST', 'response', claim, {packet})).status, 200);
  assert.equal((await call('POST', 'response', claim, {packet})).status, 404);
  assert.deepEqual((await call('GET', 'response', page)).json, {packet});
  assert.equal((await call('GET', 'response', page)).status, 404);
  assert.equal((await call('POST', 'start', page, data)).status, 400);
  const next = '8'.repeat(64);
  await call('POST', 'start', page, {...data, requestId: await wire.sha(next)});
  const {claimToken} = (await call('POST', 'request', next, {}, null)).json;
  assert.equal((await call('DELETE', 'response', page)).status, 200);
  assert.equal((await call('POST', 'claim', claimToken, {})).status, 404);
});

test('relay bounds new sessions independently of active results', async (t) => {
  const call = await relay(t);
  for (let i = 1; i <= 13; i++) {
    const token = String(i).padStart(64, '0');
    const result = await call('POST', 'start', token, {requestId: token,
      packet: 'a'.repeat(60), expiresAt: Date.now() + 30000});
    assert.equal(result.status, i <= 12 ? 201 : 429);
    if (i > 12) assert.ok(+result.retry > 0);
  }
  assert.equal((await call('GET', 'response', '1'.padStart(64, '0'))).status, 202);
});
