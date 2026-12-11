import { ROOT, assetId, checkFunds, fromUnits, makeQuoteLink, makeRequestLink, readLink, toUnits } from './protocol.mjs';

const el = (id) => document.getElementById(id);
const currencies = new Map();
const give = el('give-asset');
const want = el('want-asset');
const tradeMessage = el('trade-message');
const walletMessage = el('wallet-message');
let chain;
let chainStatus;
let signer;
let wallet;
let tab = 'request';
let review;
let activity;
let historyOffset;
let busy = false;

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error ?? data.invalid?.[0]?.error?.details?.refusal ??
      data.excess?.[0]?.reason ?? 'IceRoot request failed');
  }
  return data;
}

function notify(element, text, error = false) {
  element.textContent = text;
  element.dataset.error = String(error);
}

async function run(action, message = tradeMessage) {
  if (busy) return;
  busy = true;
  notify(message, '');
  updateButtons();
  try {
    await action();
  } catch (error) {
    notify(message, error.message, true);
  } finally {
    busy = false;
    updateButtons();
  }
}

function updateButtons() {
  el('terms-action').disabled = busy || !chain || currencies.size < 2 ||
    (tab === 'make' && !wallet);
  el('create-wallet').disabled = busy || !chain;
  el('review').disabled = busy || !wallet;
  el('submit').disabled = busy || !review;
}

function selectTab(next) {
  tab = next;
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.setAttribute('aria-pressed', String(button.dataset.tab === tab));
    el(button.dataset.tab).hidden = button.dataset.tab !== tab;
  }
  el('terms').hidden = tab === 'take';
  el('expiry').hidden = tab !== 'make';
  el('terms-action').textContent = tab === 'make' ? 'Sign quote' : 'Create request link';
  el('share').hidden = true;
  clearReview();
  notify(tradeMessage, tab === 'make' && !wallet ? 'Create a test wallet to sign a quote.' :
    tab === 'take' && !wallet ? 'Create a test wallet to review and accept this quote.' : '');
  updateButtons();
}

function clearReview() {
  review = undefined;
  el('review-panel').hidden = true;
  updateButtons();
}

function addCurrency(currency) {
  const id = assetId(currency);
  if (!id || currencies.has(id)) return;
  currencies.set(id, currency);
  for (const select of [give, want]) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = id === ROOT ? 'ROOT' : currency.symbol + ' · ' + id.slice(0, 8);
    option.title = id;
    select.append(option);
  }
  if (currencies.size === 2) want.selectedIndex = 1;
  updateButtons();
}

async function lookupCurrency(id) {
  if (!currencies.has(id)) {
    const asset = await api('/v1/asset?id=' + id);
    if (assetId(asset.currency) !== id) throw new Error('IceRoot returned a different asset');
    addCurrency(asset.currency);
  }
  return currencies.get(id);
}

function amountText(value, currency) {
  return fromUnits(value, currency.decimals) + ' ' + currency.symbol;
}

function currentTerms() {
  if (!currencies.has(give.value) || !currencies.has(want.value) || give.value === want.value) {
    throw new Error('Choose two different IceRoot assets');
  }
  return {
    giveAsset: give.value, giveAmount: toUnits(el('give-amount').value, currencies.get(give.value).decimals),
    wantAsset: want.value, wantAmount: toUnits(el('want-amount').value, currencies.get(want.value).decimals),
  };
}

async function getSigner() {
  if (!signer) {
    signer = await import('/signer/swap_signer.js');
    try {
      await signer.default();
    } catch (error) {
      signer = undefined;
      throw error;
    }
  }
  return signer;
}

async function refreshChain() {
  chainStatus = await api('/v1/status');
  const start = chainStatus.height === 1 ? ' · Waiting for block production' : '';
  const features = chainStatus.swapsEnabled ? '' : ' · Native swaps unavailable';
  el('chain-note').textContent = 'Block ' + chainStatus.height + ' · Finalized through ' +
    chainStatus.finalizedHeight + start + features;
  return chainStatus;
}

async function requireActiveChain() {
  const status = await refreshChain();
  if (!status.swapsEnabled || status.height === 1) {
    throw new Error('Native swaps are waiting for block production on this chain');
  }
  return status;
}

async function account(address) {
  return api('/v1/account?' + new URLSearchParams({address}));
}

function auth(info) {
  const record = info.authentication;
  if (!info.exists) throw new Error('Fund the wallet before trading');
  if (record?.state !== 'none' && record?.state !== 'key') {
    throw new Error('This starter supports single-key accounts');
  }
  if (info.nonce !== info.mempool_nonce) {
    throw new Error('An earlier wallet transaction is pending. Wait for inclusion and try again');
  }
  return record;
}

function showShare(link, kind, note) {
  el('share-label').textContent = kind;
  el('share-link').value = link;
  el('share-note').textContent = note;
  el('share').hidden = false;
}

async function openRequest() {
  const terms = readLink(el('request-link').value, 'request', chain);
  const [send, receive] = await Promise.all([
    lookupCurrency(terms.wantAsset), lookupCurrency(terms.giveAsset),
  ]);
  give.value = terms.wantAsset;
  want.value = terms.giveAsset;
  el('give-amount').value = fromUnits(terms.wantAmount, send.decimals);
  el('want-amount').value = fromUnits(terms.giveAmount, receive.decimals);
  notify(tradeMessage, 'Request loaded. Review the amounts before signing.');
}

async function signTerms() {
  const terms = currentTerms();
  if (tab === 'request') {
    return showShare(makeRequestLink(location.origin + '/', chain, terms), 'Request link',
      'Send this to your counterparty and ask them to return a signed quote.');
  }
  const [status, info] = await Promise.all([requireActiveChain(), account(wallet.address())]);
  const record = auth(info);
  checkFunds(info, terms.giveAsset, terms.giveAmount);
  const expiryHeight = status.height + Number(el('expiry-blocks').value);
  const body = wallet.sign_quote(JSON.stringify(chain), JSON.stringify({
    ...terms, expiryHeight, makerNonce: info.nonce, carryKey: record.state === 'none',
  }));
  showShare(makeQuoteLink(location.origin + '/', chain, body), 'Signed quote link',
    'Valid before block ' + expiryHeight + ' while your nonce and available balance allow the swap.');
}

async function prepareTake(body) {
  const {inspect_quote} = await getSigner();
  const terms = JSON.parse(inspect_quote(body));
  const [status, maker, taker, fees, send, receive] = await Promise.all([
    requireActiveChain(), account(terms.maker), account(wallet.address()), api('/v1/fees'),
    lookupCurrency(terms.wantAsset), lookupCurrency(terms.giveAsset),
  ]);
  const makerAuth = auth(maker);
  auth(taker);
  if (maker.nonce !== terms.makerNonce) throw new Error('The maker nonce changed. Ask for a new quote');
  if (status.height + 1 >= terms.expiryHeight) throw new Error('The quote is past its last usable block');
  checkFunds(maker, terms.giveAsset, terms.giveAmount);
  const input = {
    body, makerKey: makerAuth.key ?? null, takerNonce: (BigInt(taker.nonce) + 1n).toString(), fees,
  };
  const {fee} = JSON.parse(wallet.review_take(JSON.stringify(chain), JSON.stringify(input)));
  checkFunds(taker, terms.wantAsset, terms.wantAmount, fee);
  return {terms, input, fee, send, receive};
}

function displayReview(result) {
  const {terms, fee, send, receive} = result;
  el('take-send').textContent = amountText(terms.wantAmount, send);
  el('take-receive').textContent = amountText(terms.giveAmount, receive);
  el('take-fee').textContent = amountText(fee, currencies.get(ROOT));
  el('take-expiry').textContent = terms.expiryHeight;
  el('take-maker').textContent = terms.maker;
  el('take-send-id').textContent = terms.wantAsset;
  el('take-receive-id').textContent = terms.giveAsset;
  el('review-panel').hidden = false;
  review = result;
  updateButtons();
}

async function sendSwap() {
  const approved = review;
  const updated = await prepareTake(approved.input.body);
  if (updated.fee !== approved.fee || updated.input.takerNonce !== approved.input.takerNonce) {
    displayReview(updated);
    throw new Error('Wallet or fee details changed. Review the swap and approve again');
  }
  const {hash, transaction} = JSON.parse(wallet.sign_take(
    JSON.stringify(chain), JSON.stringify(updated.input), approved.fee));
  const result = await api('/v1/submit', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({transaction}),
  });
  if (!result.accepted?.some((row) => row.hash === hash)) {
    throw new Error('The relay did not confirm admission of this transaction');
  }
  activity = {hash, offerId: updated.terms.offerId, seen: false};
  clearReview();
  el('activity').hidden = false;
  el('activity-state').textContent = 'Submitted';
  el('activity-note').textContent = 'Waiting for inclusion in an IceRoot block.';
  el('activity-hash').textContent = hash;
}

async function refreshActivity() {
  const tracked = activity;
  if (!tracked) return;
  const state = await api('/v1/activity?' + new URLSearchParams({offer_id: tracked.offerId, tx: tracked.hash}));
  if (activity !== tracked) return;
  if (state.state === 'finalized') {
    el('activity-state').textContent = 'Finalized';
    el('activity-note').textContent = 'Both sides settled in block ' + state.swap.block_identifier.index + '.';
    activity = undefined;
    await Promise.all([refreshWallet(), loadHistory(0)]);
  } else if (state.state === 'included') {
    tracked.seen = true;
    el('activity-state').textContent = 'Included · awaiting finality';
    el('activity-note').textContent = 'Block ' + state.swap.block_identifier.index + '.';
  } else if (state.state === 'other-fill') {
    tracked.seen = true;
    el('activity-state').textContent = state.finalized ? 'Quote filled by another swap' : 'Another fill · awaiting finality';
    el('activity-note').textContent = 'IceRoot indexed a different transaction for the same quote.';
    if (state.finalized) activity = undefined;
  } else {
    el('activity-state').textContent = tracked.seen ? 'Inclusion no longer visible' : 'Submitted';
    el('activity-note').textContent = tracked.seen ? 'The swap is absent from the current indexed chain.' :
      'Waiting for inclusion in an IceRoot block.';
  }
}

async function refreshWallet() {
  if (!wallet) return;
  const details = await account(wallet.address());
  const balances = el('wallet-balances');
  balances.replaceChildren();
  for (const balance of details.balances ?? []) {
    const row = document.createElement('li');
    row.textContent = amountText(balance.value, balance.currency);
    balances.append(row);
    addCurrency(balance.currency);
  }
  if (!details.exists) {
    notify(walletMessage, 'Fund this address with test ROOT to trade.');
  } else {
    notify(walletMessage, '');
  }
}

async function loadHistory(offset) {
  const url = new URL(chain.feed, location.origin);
  url.searchParams.set('limit', '10');
  url.searchParams.set('offset', String(offset));
  const history = await api(url);
  if (history.genesis_hash !== chain.genesisHash || history.chain_id !== chain.chainId) {
    throw new Error('The trade feed belongs to a different chain');
  }
  const list = el('history');
  if (offset === 0) list.replaceChildren();
  for (const swap of history.swaps) {
    const row = document.createElement('li');
    row.textContent = amountText(swap.gave.value, swap.gave.currency) + ' ↔ ' +
      amountText(swap.wanted.value, swap.wanted.currency);
    const block = document.createElement('small');
    block.textContent = 'Block ' + swap.block_identifier.index;
    block.title = swap.transaction_identifier.hash;
    row.append(block);
    list.append(row);
  }
  el('history-note').textContent = list.childElementCount ? '' : 'No finalized trades yet.';
  historyOffset = history.next_offset;
  el('more-history').hidden = historyOffset === null;
}

async function copy(text, message) {
  await navigator.clipboard.writeText(text);
  notify(message, 'Copied.');
}

async function boot() {
  chain = await api('/v1/config');
  el('network').textContent = chain.displayName;
  el('feed-link').href = chain.feed;
  updateButtons();
  await Promise.all([
    refreshChain(),
    loadHistory(0).catch((error) => notify(el('history-note'), error.message, true)),
    (async () => {
      let offset = 0;
      do {
        const page = await api('/v1/assets?offset=' + offset);
        for (const asset of page.assets) addCurrency(asset.currency);
        offset = page.next_offset;
      } while (Number.isSafeInteger(offset));
    })(),
  ]);
  if (location.hash.startsWith('#quote=')) {
    selectTab('take');
    el('quote-link').value = location.href;
  } else if (location.hash.startsWith('#request=')) {
    selectTab('make');
    el('request-link').value = location.href;
    await openRequest();
  }
}

for (const button of document.querySelectorAll('[data-tab]')) {
  button.addEventListener('click', () => { if (!busy) selectTab(button.dataset.tab); });
}
el('terms').addEventListener('submit', (event) => {
  event.preventDefault();
  run(signTerms);
});
el('load-request').addEventListener('click', () => run(openRequest));
el('take-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    clearReview();
    const body = readLink(el('quote-link').value, 'quote', chain);
    displayReview(await prepareTake(body));
  });
});
el('quote-link').addEventListener('input', clearReview);
el('submit').addEventListener('click', () => run(sendSwap));
el('copy-link').addEventListener('click', () => run(() => copy(el('share-link').value, tradeMessage)));
el('copy-address').addEventListener('click', () => run(() => copy(wallet.address(), walletMessage), walletMessage));
el('wallet-refresh').addEventListener('click', () => run(refreshWallet, walletMessage));
el('create-wallet').addEventListener('click', () => run(async () => {
  const {TestWallet} = await getSigner();
  wallet = new TestWallet();
  el('wallet-address').textContent = wallet.address();
  el('create-wallet').hidden = true;
  el('wallet-open').hidden = false;
  if (tab !== 'request') notify(tradeMessage, '');
  await refreshWallet();
}, walletMessage));
el('more-history').addEventListener('click', () => run(() => loadHistory(historyOffset), el('history-note')));

boot().catch((error) => notify(el('chain-note'), error.message, true));
setInterval(async () => {
  if (!chain) return;
  try {
    await Promise.all([refreshChain(), refreshActivity()]);
  } catch (error) {
    notify(el('chain-note'), error.message, true);
  }
}, 5000);
