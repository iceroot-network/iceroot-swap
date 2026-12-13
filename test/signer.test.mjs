import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import init, {
  TestWallet, inspect_quote, offer_body, offer_file, preview_take, valid_address, verify_quote,
} from '../web/signer/swap_signer.js';
import {ROOT, makeQuoteLink, readLink} from '../web/protocol.mjs';

await init({module_or_path: await readFile(new URL('../web/signer/swap_signer_bg.wasm', import.meta.url))});
const config = {network: 'devnet', chainId: 27668, genesisHash: 'b'.repeat(64)};
const chain = JSON.stringify(config);
const terms = {
  giveAmount: '500', giveAsset: 'a'.repeat(64), wantAmount: '2000000000000000000',
  wantAsset: ROOT, expiryHeight: 130, makerNonce: '0', carryKey: true,
};
const maker = new TestWallet();
const taker = new TestWallet();
const body = maker.sign_quote(chain, JSON.stringify(terms));
const file = offer_file(chain, body);
const key = body.slice(146 * 2, (146 + 1952) * 2);
const fees = {minFee: '1000000', witnessAllowance: 0, addonBytes: 0};

test('lossless v1 file, provider and fragment round trip with a nonce above 2^53', () => {
  const large = '9007199254740993';
  const signed = maker.sign_quote(chain, JSON.stringify({...terms, makerNonce: large, carryKey: false}));
  const text = offer_file(chain, signed);
  assert.match(text, /"makerNonce":9007199254740993,/);
  const envelope = JSON.parse(JSON.stringify({offerFile: text}));
  const recovered = offer_body(chain, envelope.offerFile);
  assert.equal(recovered, signed);
  const link = makeQuoteLink('https://swap.example/', config, recovered);
  const unpacked = readLink(link, 'quote', config);
  assert.equal(unpacked, signed);
  assert.equal(verify_quote(chain, unpacked, key), inspect_quote(signed));
  assert.equal(JSON.parse(inspect_quote(signed)).makerNonce, large);
  assert.throws(() => verify_quote(chain, unpacked));
  assert.throws(() => offer_body(chain, text.replace(large, '18446744073709551616')));
});

test('parse, ID and signature checks are independent and fail closed', () => {
  assert.equal(offer_body(chain, file), body);
  assert.equal(verify_quote(chain, body), inspect_quote(body));
  assert.throws(() => verify_quote(chain, body, key));
  assert.throws(() => verify_quote(JSON.stringify({...config, genesisHash: 'c'.repeat(64)}), body));
  const corrupt = body.slice(0, -2) + (body.endsWith('00') ? '01' : '00');
  assert.throws(() => verify_quote(chain, corrupt));
  for (const change of [
    file.replace('"500"', '"0500"'), file.replace('"500"', '"501"'),
    file.replace('"version":1', '"version":1,"version":1'),
    file.replace('"version":1', '"version":2'), file.replace('"expiryHeight":130', '"expiryHeight":4294967296'),
    file.replace('"witness":"', '"witness":"00'), file + ' '.repeat(16384),
  ]) assert.throws(() => offer_body(chain, change));
  assert.ok(valid_address(maker.address()));
  assert.equal(valid_address('tice1' + 'a'.repeat(58)), false);
});

test('first and subsequent taker fee previews match the signed SWAP and reject changed fees', () => {
  for (const takerNonce of ['1', '2']) {
    const input = JSON.stringify({body, fees, takerNonce});
    const fee = preview_take(chain, taker.address(), input);
    assert.equal(JSON.parse(taker.review_take(chain, input)).fee, fee);
    assert.throws(() => taker.sign_take(chain, input, String(BigInt(fee) + 1n)));
    assert.throws(() => preview_take(chain, maker.address(), input));
    const {transaction} = JSON.parse(taker.sign_take(chain, input, fee));
    assert.ok(transaction.length <= 65536 && transaction.includes(body));
    assert.match(transaction, /^01030000000b00/);
  }
});
