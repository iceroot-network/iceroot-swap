import { ROOT, assetId, checkFunds, fromUnits, makeQuoteLink, makeRequestLink, readLink, toUnits } from './protocol.mjs';
import { createMarkets } from './markets.mjs';
import { createDemand } from './demand.mjs';

const el = (id) => document.getElementById(id);
const currencies = new Map();
const assets = new Map();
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
let historyHeight;
let historyRows = [];
let historyLoad;
let busy = false;

const markets = createMarkets({
  onUsePair(base, quote) {
    if (busy || !currencies.has(base) || !currencies.has(quote)) return;
    selectTab('request');
    if (give.value !== quote || want.value !== base) {
      el('give-amount').value = '';
      el('want-amount').value = '';
    }
    give.value = quote;
    want.value = base;
    el('trade').scrollIntoView({block: 'start'});
    el('give-amount').focus({preventScroll: true});
  },
});

const demand = createDemand({
  scope: () => chain?.genesisHash,
  async read() {
    const result = await api('/v1/demand');
    if (result.genesis_hash !== chain.genesisHash || result.chain_id !== chain.chainId) {
      throw new Error('The interest board belongs to a different chain');
    }
    return result;
  },
  publish(payload) {
    return api('/v1/demand', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(payload),
    });
  },
});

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
  want.disabled = currencies.size < 2;
  el('create-wallet').disabled = busy || !chain;
  el('review').disabled = busy || !wallet;
  el('submit').disabled = busy || !review;
  el('refresh-history').disabled = busy || !chain || Boolean(historyLoad);
  el('more-history').disabled = busy || Boolean(historyLoad);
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
  if (!assets.has(id)) assets.set(id, {currency});
  for (const select of [give, want]) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = id === ROOT ? 'ROOT' : currency.symbol + ' · ' + id.slice(0, 8);
    option.title = id;
    select.append(option);
  }
  if (currencies.size === 2) want.value = id;
  updateButtons();
}

function addAsset(asset) {
  const id = assetId(asset?.currency);
  if (!id) return;
  assets.set(id, asset);
  addCurrency(asset.currency);
}

function showAssets() {
  const records = [...assets.values()];
  markets.setAssets(records);
  demand.setAssets(records);
}

async function lookupCurrency(id) {
  if (!currencies.has(id)) {
    const asset = await api('/v1/asset?id=' + id);
    if (assetId(asset.currency) !== id) throw new Error('IceRoot returned a different asset');
    addAsset(asset);
    showAssets();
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
  el('chain-note').dataset.error = 'false';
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
    await Promise.all([refreshWallet(), refreshHistory()]);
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
  showAssets();
  if (!details.exists) {
    notify(walletMessage, 'Fund this address with test ROOT to trade.');
  } else {
    notify(walletMessage, '');
  }
}

async function readHistory(offset) {
  const url = new URL(chain.feed, location.origin);
  url.searchParams.set('limit', '100');
  url.searchParams.set('offset', String(offset));
  if (offset > 0 && Number.isSafeInteger(historyHeight)) {
    url.searchParams.set('max_block', String(historyHeight));
  }
  const history = await api(url);
  if (history.genesis_hash !== chain.genesisHash || history.chain_id !== chain.chainId) {
    throw new Error('The trade feed belongs to a different chain');
  }
  if (!Array.isArray(history.swaps) || !Number.isSafeInteger(history.finalized_height) ||
      history.finalized_height < 1) {
    throw new Error('The trade feed did not report finalized swaps');
  }
  const boundary = offset > 0 ? Math.min(historyHeight, history.finalized_height) : history.finalized_height;
  const rows = history.swaps.filter((swap) => Number.isSafeInteger(swap.block_identifier?.index) &&
    swap.block_identifier.index > 0 && swap.block_identifier.index <= boundary);
  if (offset === 0) historyHeight = boundary;
  historyOffset = Number.isSafeInteger(history.next_offset) && history.next_offset > offset
    ? history.next_offset : null;
  historyRows = offset === 0 ? rows : [...historyRows, ...rows];
  for (const swap of rows) {
    addCurrency(swap.gave?.currency);
    addCurrency(swap.wanted?.currency);
  }
  showAssets();
  markets.setTrades(historyRows, {totalCount: history.total_count, nextOffset: historyOffset});
  el('more-history').hidden = historyOffset === null;
  notify(el('history-note'), '');
}

async function loadHistory(offset) {
  if (historyLoad) return historyLoad;
  historyLoad = readHistory(offset);
  updateButtons();
  try {
    await historyLoad;
  } catch (error) {
    if (offset === 0) markets.setLoadState('error');
    throw error;
  } finally {
    historyLoad = undefined;
    updateButtons();
  }
}

async function refreshHistory() {
  try {
    await loadHistory(0);
  } catch (error) {
    notify(el('history-note'), error.message, true);
  }
}

async function loadAssets() {
  let offset = 0;
  do {
    const page = await api('/v1/assets?offset=' + offset);
    for (const asset of page.assets) addAsset(asset);
    showAssets();
    offset = Number.isSafeInteger(page.next_offset) && page.next_offset > offset ? page.next_offset : null;
  } while (offset !== null);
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
    refreshHistory(),
    demand.refresh(),
    loadAssets().catch(() => {
      if (!assets.size) el('token-list').firstElementChild.textContent = 'The asset list is temporarily unavailable.';
    }),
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
el('refresh-history').addEventListener('click', () => run(refreshHistory, el('history-note')));

boot().catch((error) => notify(el('chain-note'), error.message, true));
setInterval(async () => {
  if (!chain) return;
  try {
    await Promise.all([refreshChain(), refreshActivity()]);
  } catch (error) {
    notify(el('chain-note'), error.message, true);
  }
}, 5000);
