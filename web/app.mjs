import { ROOT, assetId, checkFunds, fromUnits, makeQuoteLink, makeRequestLink, readLink, toUnits } from './protocol.mjs';
import { createMarkets } from './markets.mjs';
import { createBoard } from './board.mjs';
import { connector, confirmOffer, cancelApproval } from './wallet.mjs';
import { createDemand } from './demand.mjs';

const el = (id) => document.getElementById(id);
const currencies = new Map();
const assets = new Map();
const retiredIds = new Set();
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
let termsRevision = 0;
let linkRevision = 0;
let pendingRequest;
let loadedRequest = '';
let reviewRevision = 0;
let complete = false;
let activityLoading = false;

const board = createBoard({
  chain: () => chain, wallet: () => wallet?.address(), currentTerms, currencies,
  amountText, requireActiveChain, getSigner, loadAssets, signReply, reviewReply,
});

const markets = createMarkets({
  onUsePair(base, quote) {
    if (busy || !currencies.has(base) || !currencies.has(quote)) return;
    pendingRequest = undefined;
    selectTab('request');
    if (give.value !== quote || want.value !== base) {
      el('give-amount').value = '';
      el('want-amount').value = '';
    }
    give.value = quote;
    want.value = base;
    updateButtons();
    el('trade').scrollIntoView({block: 'start'});
    el('give-amount').focus({preventScroll: true});
  },
});

const demand = createDemand({
  scope: () => chain?.genesisHash,
  async read() {
    const result = await api('/v1/demand', {signal: AbortSignal.timeout(7500)});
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
  let response;
  try {
    response = await fetch(path, {signal: AbortSignal.timeout(15000), redirect: 'error', credentials: 'omit', ...options});
  } catch (cause) {
    throw Object.assign(new Error('IceRoot endpoint unavailable', {cause}), {retryable: true});
  }
  let data;
  try {
    data = await response.json();
  } catch (cause) {
    throw Object.assign(new Error('IceRoot returned an unreadable response', {cause}),
      {retryable: response.status >= 500});
  }
  if (!response.ok) {
    throw Object.assign(new Error(data.error ?? data.invalid?.[0]?.error?.details?.refusal ??
      data.excess?.[0]?.reason ?? 'IceRoot request failed'), {retryable: response.status >= 500});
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
    (tab === 'make' && (!wallet || !complete || el('request-link').value !== loadedRequest));
  want.disabled = currencies.size < 2;
  el('switch-sides').disabled = busy || !want.value || !give.value || want.value === give.value;
  el('asset-count').textContent = currencies.size ? String(currencies.size) : '';
  board.update({busy, tab});
  for (const button of document.querySelectorAll('[data-connect], #create-wallet, #disconnect-wallet')) {
    button.disabled = busy || !chain;
  }
  el('review').disabled = busy || !wallet;
  el('submit').disabled = busy || !review || Boolean(activity) || !complete;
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
  el('expiry-blocks').disabled = tab !== 'make';
  el('terms-action').textContent = tab === 'make' ? 'Review offer' : 'Share privately';
  clearShare();
  clearReview();
  notify(tradeMessage, tab === 'make' && !wallet ? 'Connect a wallet or create a temporary test wallet to sign.' :
    tab === 'take' && !wallet ? 'Connect a wallet or create a temporary test wallet to review this quote.' : '');
  updateButtons();
}

function clearReview() {
  reviewRevision++;
  review = undefined;
  el('review-panel').hidden = true;
  updateButtons();
}

function addCurrency(currency) {
  const id = assetId(currency);
  if (!id || currencies.has(id)) return;
  if (id === ROOT) currency = {...currency, symbol: nativeSymbol()};
  currencies.set(id, currency);
  if (!assets.has(id)) assets.set(id, {currency});
  for (const select of [give, want]) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = id === ROOT ? currency.symbol : currency.symbol + ' · ' + id.slice(0, 8);
    option.title = id;
    select.append(option);
  }
  if (currencies.size === 2 && !retiredIds.has(id)) want.value = id;
  updateButtons();
}

function retireAssets(listedIds) {
  const previousGive = give.value;
  const previousWant = want.value;
  const retired = [];
  for (const id of [...currencies.keys()]) {
    if (id === ROOT || listedIds.has(id)) continue;
    retired.push({id, symbol: currencies.get(id)?.symbol ?? id.slice(0, 8)});
    retiredIds.add(id);
    currencies.delete(id);
    assets.delete(id);
    for (const select of [give, want]) {
      for (const option of [...select.options]) {
        if (option.value === id) option.remove();
      }
    }
  }
  for (const id of [...assets.keys()]) {
    if (id === ROOT || listedIds.has(id)) continue;
    assets.delete(id);
  }
  if (!retired.length) return;
  showAssets();
  const byId = new Map(retired.map((item) => [item.id, item.symbol]));
  const affected = [];
  const noteSymbol = (id) => {
    const symbol = byId.get(id);
    if (symbol && !affected.includes(symbol)) affected.push(symbol);
  };
  if (byId.has(previousGive) || byId.has(previousWant)) {
    noteSymbol(previousGive);
    noteSymbol(previousWant);
    pendingRequest = undefined;
    if (loadedRequest) loadedRequest = '';
    give.value = currencies.has(ROOT) ? ROOT : '';
    want.value = '';
    clearShare();
    clearReview();
  } else if (review && (byId.has(review.terms.giveAsset) || byId.has(review.terms.wantAsset))) {
    noteSymbol(review.terms.giveAsset);
    noteSymbol(review.terms.wantAsset);
    clearShare();
    clearReview();
  }
  if (affected.length) {
    const names = affected.join(', ');
    notify(tradeMessage, names + (affected.length === 1 ? ' is no longer listed.' : ' are no longer listed.'), true);
  }
}

function addAsset(asset) {
  const id = assetId(asset?.currency);
  if (!id) return;
  if (id === ROOT) asset = {...asset, currency: {...asset.currency, symbol: nativeSymbol()}};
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
  return fromUnits(value, currency.decimals) + ' ' + (assetId(currency) === ROOT ? nativeSymbol() : currency.symbol);
}

function nativeSymbol() {
  return chain.network === 'testnet' ? 'tROOT' : 'ROOT';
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
    const module = await import('/signer/swap_signer.js');
    await module.default();
    signer = module;
  }
  return signer;
}

let statusSequence = 0;
let displayedStatusSequence = 0;

async function refreshChain() {
  const sequence = ++statusSequence;
  let status;
  try {
    status = await api('/v1/status', {signal: AbortSignal.timeout(10000)});
  } catch (error) {
    if (sequence >= displayedStatusSequence) notify(el('chain-note'), error.message, true);
    throw error;
  }
  if (sequence < displayedStatusSequence) return chainStatus;
  displayedStatusSequence = sequence;
  chainStatus = status;
  board.tip(status.height);
  const height = String(chainStatus.height);
  if (el('chain-note').dataset.height !== height) {
    el('chain-note').dataset.height = height;
    if (matchMedia('(prefers-reduced-motion: no-preference)').matches)
      document.querySelector('.chain svg').animate([{transform:'translateY(-4px)', opacity:.3}, {transform:'none',opacity:1}], {duration:480});
  }
  const start = chainStatus.height === 1 ? ' · Waiting for block production' : '';
  const features = chainStatus.paused ? ' · Consensus paused' : chainStatus.swapsEnabled ? '' : ' · Native swaps unavailable';
  el('chain-note').textContent = 'Block ' + chainStatus.height + ' · Finalized through ' +
    chainStatus.finalizedHeight + start + features;
  el('chain-note').dataset.error = 'false';
  return chainStatus;
}

async function requireActiveChain() {
  const status = await refreshChain();
  if (status.paused) throw new Error('Consensus paused. Wait before trading.');
  if (!status.swapsEnabled || !Number.isInteger(status.height) || status.height < 2 || status.height > 0xffffffff) {
    throw new Error('Native swaps are waiting for block production on this chain');
  }
  return status;
}

function lookup(path, fields) {
  return api(path, {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(fields),
  });
}

async function account(address) {
  return lookup('/v1/account', {address});
}

function auth(info) {
  const record = info.authentication;
  if (!info.exists) throw new Error('Fund the wallet before trading');
  if (record?.state !== 'none' && record?.state !== 'key') {
    throw new Error('This starter supports single-key accounts');
  }
  if (typeof info.nonce !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(info.nonce) ||
      BigInt(info.nonce) >= (1n << 64n) - 1n || (record.state === 'none') !== (info.nonce === '0') ||
      (record.state === 'key' && !record.key)) {
    throw new Error('Unsupported account nonce or key');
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

function clearShare() {
  termsRevision++;
  el('share').hidden = true;
  el('share-link').value = '';
}

async function openRequest(raw, isCurrent) {
  const terms = readLink(raw, 'request', chain);
  const [send, receive] = await Promise.all([
    lookupCurrency(terms.wantAsset), lookupCurrency(terms.giveAsset),
  ]);
  if (!isCurrent()) return;
  clearShare();
  loadedRequest = raw;
  give.value = terms.wantAsset;
  want.value = terms.giveAsset;
  el('give-amount').value = fromUnits(terms.wantAmount, send.decimals);
  el('want-amount').value = fromUnits(terms.giveAmount, receive.decimals);
  updateButtons();
  notify(tradeMessage, 'Request loaded. Review the amounts before signing.');
}

async function signTerms() {
  clearShare();
  if (tab === 'make' && loadedRequest !== el('request-link').value) {
    throw new Error('Open the new request before signing.');
  }
  const terms = currentTerms();
  if (tab === 'request') {
    return showShare(makeRequestLink(location.origin + '/', chain, terms), 'Request link',
      'Send this to your counterparty and ask them to return a signed quote.');
  }
  const revision = termsRevision;
  const address = wallet.address();
  const blocks = Number(el('expiry-blocks').value);
  if (!Number.isInteger(blocks) || blocks < 2 || blocks > 720) throw new Error('Choose 2 to 720 blocks');
  const {height} = await requireActiveChain();
  const expiryHeight = height + blocks;
  const body = await signOffer(terms, expiryHeight, address, () => revision === termsRevision, false);
  if (!body) return;
  showShare(makeQuoteLink(location.origin + '/', chain, body), 'Signed quote link',
    'Anyone with this offer can take it before block ' + expiryHeight + '. No funds are reserved.');
}

// A board action runs independently of the link form. Take the same signing lock for both.
async function exclusive(action) {
  if (busy) throw new Error('Finish your current wallet action first.');
  busy = true;
  updateButtons();
  try {
    return await action();
  } finally {
    busy = false;
    updateButtons();
  }
}

function signReply(terms, expiryHeight, address, current) {
  return exclusive(() => signOffer(terms, expiryHeight, address, current, true));
}

async function signOffer(terms, expiryHeight, address, current, forBoard) {
  const active = wallet;
  const network = JSON.stringify(chain);
  async function check() {
    if (!current() || !complete || !active || wallet !== active || active.address() !== address) {
      throw new Error('Wallet or terms changed. Start again.');
    }
    const [status, info] = await Promise.all([requireActiveChain(), account(address)]);
    const record = auth(info);
    checkFunds(info, terms.giveAsset, terms.giveAmount);
    if (!Number.isInteger(expiryHeight) || expiryHeight > 0xffffffff || expiryHeight <= status.height + 1 ||
        expiryHeight > status.height + 720) throw new Error('Choose a new expiry before signing.');
    if (!current() || wallet !== active || !complete) throw new Error('Offer review cancelled.');
    return {makerNonce: info.nonce, carryKey: record.state === 'none', key: record.key};
  }
  const codec = await getSigner();
  const initial = await check();
  const {makerNonce, carryKey, key} = initial;
  const payload = {...terms, expiryHeight, makerNonce};
  let body, offerId;
  if (active.connected) {
    const result = await connector.signSwapOffer(payload);
    body = codec.offer_body(network, result.offerFile);
    offerId = result.offerId;
  } else {
    if (!await confirmOffer([
      ['Site', location.origin], ['Network', chain.displayName], ['Maker', address],
      ['Send', amountText(terms.giveAmount, currencies.get(terms.giveAsset)), terms.giveAsset],
      ['Receive', amountText(terms.wantAmount, currencies.get(terms.wantAsset)), terms.wantAsset],
      ['Maker nonce', makerNonce], ['Expires at block', expiryHeight + ' · Last fill ' + (expiryHeight - 1)],
      ['Signing fee', '0 ' + nativeSymbol()],
    ], forBoard)) return;
    if (JSON.stringify(await check()) !== JSON.stringify(initial)) {
      throw new Error('Account changed. Review the offer again.');
    }
    body = active.sign_quote(network, JSON.stringify({...payload, carryKey}));
  }
  const signed = JSON.parse(codec.verify_quote(network, body, key));
  if (!current() || wallet !== active || signed.maker !== address || (offerId && offerId !== signed.offerId) ||
      Object.entries(payload).some(([name, value]) => signed[name] !== value)) {
    throw new Error('The signed offer does not match the approved terms. A copy may already exist.');
  }
  if (active.connected && JSON.stringify(await check()) !== JSON.stringify(initial)) {
    throw new Error('Account changed after approval. A signed copy may already exist.');
  }
  return body;
}

async function prepareTake(body, request) {
  if (!wallet || !complete || currencies.size < 2) throw new Error('Connect a wallet and refresh the asset list.');
  const active = wallet;
  const codec = await getSigner();
  const terms = JSON.parse(codec.inspect_quote(body));
  if (request) await board.check(request, body);
  const [status, maker, taker, fees, send, receive] = await Promise.all([
    requireActiveChain(), account(terms.maker), account(active.address()), api('/v1/fees'),
    lookupCurrency(terms.wantAsset), lookupCurrency(terms.giveAsset),
  ]);
  if (wallet !== active) throw new Error('Wallet changed. Review the quote again.');
  const makerAuth = auth(maker);
  auth(taker);
  if (maker.nonce !== terms.makerNonce) throw new Error('The maker nonce changed. Ask for a new quote');
  if (status.height + 1 >= terms.expiryHeight) throw new Error('The quote is past its last usable block');
  checkFunds(maker, terms.giveAsset, terms.giveAmount);
  const input = {
    body, makerKey: makerAuth.key ?? null, takerNonce: (BigInt(taker.nonce) + 1n).toString(), fees,
  };
  const fee = codec.preview_take(JSON.stringify(chain), active.address(), JSON.stringify(input));
  checkFunds(taker, terms.wantAsset, terms.wantAmount, fee);
  return {terms, input, fee, send, receive, request, active};
}

function reviewReply(body, request) {
  return exclusive(async () => {
    pendingRequest = undefined;
    selectTab('take');
    el('quote-link').value = '';
    const revision = reviewRevision;
    const next = await prepareTake(body, request);
    if (revision !== reviewRevision) return;
    displayReview(next);
    el('review-panel').scrollIntoView({block: 'center'});
    el('review-account').tabIndex = -1;
    el('review-account').focus({preventScroll: true});
  });
}

function displayReview(result) {
  const {terms, fee, send, receive, input, active} = result;
  el('review-account').textContent = (active.connected ? 'Connected · ' + connector.kind : 'Temporary · this tab') +
    ' · ' + chain.displayName + ' · ' + active.address();
  el('take-send').textContent = amountText(terms.wantAmount, send);
  el('take-receive').textContent = amountText(terms.giveAmount, receive);
  el('take-fee').textContent = amountText(fee, currencies.get(ROOT));
  el('take-expiry').textContent = terms.expiryHeight + ' · Last fill ' + (terms.expiryHeight - 1);
  el('take-maker').textContent = terms.maker;
  el('take-maker-nonce').textContent = terms.makerNonce;
  el('take-nonce').textContent = input.takerNonce;
  el('take-send-id').textContent = terms.wantAsset;
  el('take-receive-id').textContent = terms.giveAsset;
  el('submit').textContent = active.connected ? 'Review and send in wallet' : 'Sign and send swap';
  el('review-panel').hidden = false;
  review = result;
  updateButtons();
}

function track(approved, hash, unknown) {
  const {terms, active, request} = approved;
  activity = {hash, expiryHeight: terms.expiryHeight, offerId: terms.offerId, taker: active.address(), seen: false, unknown};
  clearReview();
  el('activity').hidden = false;
  el('activity-hash').textContent = hash || 'Offer ' + terms.offerId;
  pendingStatus(activity);
  if (request) void board.close(request);
}

function pendingStatus(tracked) {
  el('activity-state').textContent = tracked.seen ? 'Inclusion no longer visible' :
    tracked.unknown ? 'Submission unknown' : 'Submitted';
  el('activity-note').textContent = tracked.unknown || tracked.seen ?
    'Check your wallet. Waiting for the indexer to confirm the outcome. Do not sign again.' :
    'Waiting for inclusion in an IceRoot block.';
}

async function sendSwap() {
  if (activity || !review) return;
  const approved = review;
  const {active, request, terms, fee, input} = approved;
  let updated;
  try {
    updated = await prepareTake(input.body, request);
  } catch (error) {
    if (approved === review) clearReview();
    throw error;
  }
  if (approved !== review || active !== wallet) return;
  if (updated.fee !== fee || updated.input.takerNonce !== input.takerNonce ||
      updated.input.makerKey !== input.makerKey) {
    displayReview(updated);
    throw new Error('Wallet or fee details changed. Review the swap and approve again');
  }
  if (active.connected) {
    const offerFile = signer.offer_file(JSON.stringify(chain), input.body);
    try {
      const result = await connector.takeSwapOffer({offerFile, offerId: terms.offerId, fee, takerNonce: input.takerNonce});
      track(approved, result.transactionId, result.status === 'unknown');
    } catch (error) {
      if (error.possibleBroadcast) track(approved, null, true);
      else clearReview();
      throw error;
    }
    return;
  }
  const {hash, transaction} = JSON.parse(active.sign_take(
    JSON.stringify(chain), JSON.stringify(updated.input), fee));
  // Preserve the local transaction ID before crossing the network boundary.
  track(approved, hash, true);
  const tracked = activity;
  const result = await api('/v1/submit', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({transaction}),
  });
  if (!result.accepted?.some((row) => row.hash === hash)) {
    throw new Error('The relay did not confirm admission of this transaction');
  }
  if (tracked === activity && !tracked.seen) {
    tracked.unknown = false;
    pendingStatus(tracked);
  }
}

async function refreshActivity() {
  const tracked = activity;
  if (!tracked || activityLoading) return;
  activityLoading = true;
  try {
    const params = {offer_id: tracked.offerId, taker: tracked.taker};
    if (tracked.hash) params.tx = tracked.hash;
    const state = await lookup('/v1/activity', params);
    if (activity !== tracked) return;
    if (state.state === 'finalized' || state.state === 'included') {
      const final = state.state === 'finalized';
      tracked.seen = true;
      el('activity-state').textContent = final ? 'Finalized' : 'Included · awaiting finality';
      el('activity-note').textContent = (final ? 'Both sides settled in block ' : 'Block ') +
        state.swap.block_identifier.index + '.';
      el('activity-hash').textContent = state.swap.transaction_identifier.hash;
      if (final) {
        activity = undefined;
        await Promise.all([refreshWallet(), refreshHistory()]);
      }
    } else if (state.state === 'other-fill') {
      tracked.seen = true;
      el('activity-state').textContent = state.finalized ? 'Quote filled by another swap' : 'Another fill · awaiting finality';
      el('activity-note').textContent = 'IceRoot indexed a different transaction for the same quote.';
      if (state.finalized) activity = undefined;
    } else if (state.state === 'unseen' && Number.isSafeInteger(state.finalizedHeight) &&
        state.finalizedHeight >= tracked.expiryHeight - 1) {
      el('activity-state').textContent = 'Expired without a fill';
      el('activity-note').textContent = 'Finalized history through the last usable block contains no fill for this offer.';
      activity = undefined;
    } else {
      pendingStatus(tracked);
    }
  } catch {
    if (activity === tracked) el('activity-note').textContent = 'Tracking unavailable. Retrying automatically. Do not resubmit.';
  } finally {
    activityLoading = false;
    updateButtons();
  }
}

async function refreshWallet() {
  const active = wallet;
  if (!active) return;
  const details = await account(active.address());
  if (wallet !== active) return;
  const balances = el('wallet-balances');
  balances.replaceChildren();
  for (const balance of details.balances ?? []) {
    const row = document.createElement('li');
    row.textContent = amountText(balance.value, balance.currency);
    balances.append(row);
    addCurrency(balance.currency);
  }
  showAssets();
  notify(walletMessage, details.exists ? '' : 'Fund this address with test ' + nativeSymbol() + ' to trade.');
}

async function historyPage(offset, height) {
  const url = new URL(chain.feed, location.origin);
  url.searchParams.set('limit', '100');
  url.searchParams.set('offset', String(offset));
  if (height !== undefined) {
    url.searchParams.set('max_block', String(height));
  }
  const history = await api(url);
  if (history.genesis_hash !== chain.genesisHash || history.chain_id !== chain.chainId) {
    throw new Error('The trade feed belongs to a different chain');
  }
  if (!Array.isArray(history.swaps) || !Number.isSafeInteger(history.finalized_height) ||
      history.finalized_height < 1) {
    throw new Error('The trade feed did not report finalized swaps');
  }
  const boundary = Math.min(height ?? history.finalized_height, history.finalized_height);
  return {
    boundary,
    rows: history.swaps.filter((swap) => Number.isSafeInteger(swap.block_identifier?.index) &&
      swap.block_identifier.index > 0 && swap.block_identifier.index <= boundary),
    next: Number.isSafeInteger(history.next_offset) && history.next_offset > offset ? history.next_offset : null,
    total: history.total_count,
  };
}

async function readHistory(offset) {
  let page = await historyPage(offset, offset > 0 ? historyHeight : undefined);
  let rows = offset > 0 ? [...historyRows, ...page.rows] : page.rows;
  if (offset > 0 && page.boundary < historyHeight) {
    // Offsets belong to a particular finalized block range.
    const boundary = page.boundary;
    const target = historyRows.length + 100;
    rows = [];
    let next = 0;
    do {
      page = await historyPage(next, boundary);
      if (page.boundary !== boundary) throw new Error('Trade history is changing. Refresh and try again.');
      rows.push(...page.rows);
      next = page.next;
    } while (next !== null && next < target);
  }
  historyHeight = page.boundary;
  historyOffset = page.next;
  historyRows = rows;
  for (const swap of historyRows) {
    addCurrency(swap.gave?.currency);
    addCurrency(swap.wanted?.currency);
  }
  showAssets();
  markets.setTrades(historyRows, {totalCount: page.total, nextOffset: historyOffset});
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

async function readCatalogue() {
  const ids = new Set();
  let multiplePages = false;
  let duplicate = false;
  let offset = 0;
  do {
    const page = await api('/v1/assets?offset=' + offset, {signal: AbortSignal.timeout(10000)});
    for (const asset of page.assets) {
      const id = assetId(asset?.currency);
      if (!id) continue;
      if (ids.has(id)) duplicate = true;
      ids.add(id);
      addAsset(asset);
    }
    showAssets();
    offset = Number.isSafeInteger(page.next_offset) && page.next_offset > offset ? page.next_offset : null;
    multiplePages ||= offset !== null;
  } while (offset !== null);
  return {ids, multiplePages, duplicate};
}

async function loadAssets() {
  const retry = el('retry-assets');
  const note = el('assets-note');
  if (retry.disabled || !chain) return;
  retry.disabled = true;
  retry.hidden = true;
  notify(note, 'Loading assets…');
  try {
    let previous;
    for (let attempt = 0; attempt < 3; attempt++) {
      const {ids, multiplePages, duplicate} = await readCatalogue();
      if (!duplicate && (!multiplePages || (previous?.size === ids.size && [...ids].every((id) => previous.has(id))))) {
        retireAssets(ids);
        complete = true;
        board.catalogue(true);
        updateButtons();
        notify(note, currencies.size < 2 ? 'A pair needs a second asset.' : '');
        return;
      }
      previous = duplicate ? undefined : ids;
    }
    throw new Error('Asset list changed while loading');
  } catch {
    complete = false;
    board.catalogue(false);
    updateButtons();
    notify(note, 'Asset search results may be incomplete. Retry loading assets.', true);
    retry.hidden = false;
  } finally {
    retry.disabled = false;
  }
}

async function copy(text, message) {
  await navigator.clipboard.writeText(text);
  notify(message, 'Copied.');
}

async function loadLinkedRequest() {
  const request = pendingRequest;
  if (!request || request.loading) return;
  request.loading = true;
  const isCurrent = () => pendingRequest === request && location.hash === request.hash;
  try {
    await openRequest(request.url, isCurrent);
    if (isCurrent()) pendingRequest = undefined;
  } catch (error) {
    if (!isCurrent()) return;
    if (!error.retryable) pendingRequest = undefined;
    notify(tradeMessage, error.retryable ? 'Request assets are temporarily unavailable. Retrying…' : error.message, true);
  } finally {
    request.loading = false;
  }
}

function syncLocation() {
  const linkedTrade = location.hash.startsWith('#quote=') || location.hash.startsWith('#request=');
  const section = linkedTrade ? '#trade' : location.hash || '#markets';
  for (const link of document.querySelectorAll('.site-nav a')) {
    if (link.hash === section) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  if (!chain) return;
  linkRevision++;
  cancelApproval();
  clearShare();
  clearReview();
  pendingRequest = undefined;
  if (location.hash.startsWith('#quote=')) {
    selectTab('take');
    el('quote-link').value = location.href;
  } else if (location.hash.startsWith('#request=')) {
    selectTab('make');
    el('request-link').value = location.href;
    discardRequest();
    notify(tradeMessage, 'Loading request…');
    pendingRequest = {url: location.href, hash: location.hash, loading: false};
    void loadLinkedRequest();
  }
  // A shared link has no matching anchor. On narrow screens the chart comes first.
  if (linkedTrade && matchMedia('(max-width: 899px)').matches) {
    el('trade').scrollIntoView({block: 'start', behavior: 'instant'});
  }
}

async function boot() {
  const retry = el('retry-config');
  if (retry.disabled || chain) return;
  retry.disabled = true;
  retry.hidden = true;
  notify(el('chain-note'), 'Connecting to IceRoot…');
  markets.setLoadState('loading');
  try {
    chain = await api('/v1/config', {signal: AbortSignal.timeout(10000)});
  } catch {
    el('network').textContent = 'Unavailable';
    notify(el('chain-note'), 'IceRoot configuration is temporarily unavailable.', true);
    markets.setLoadState('error');
    retry.hidden = false;
    return;
  } finally {
    retry.disabled = false;
  }
  el('network').textContent = chain.displayName;
  el('explorer-link').hidden = chain.network !== 'testnet';
  el('feed-link').href = chain.feed;
  el('fee-unit').textContent = nativeSymbol();
  updateButtons();
  syncLocation();
  void Promise.allSettled([refreshChain(), refreshHistory(), demand.refresh(), loadAssets()]);
}

for (const button of document.querySelectorAll('[data-tab]')) {
  button.addEventListener('click', () => {
    if (busy) return;
    pendingRequest = undefined;
    selectTab(button.dataset.tab);
  });
}
el('how').addEventListener('click', () => el('guide').showModal());
el('switch-sides').addEventListener('click', () => {
  if (busy || !give.value || !want.value || give.value === want.value) return;
  [give.value, want.value] = [want.value, give.value];
  const send = el('give-amount');
  const receive = el('want-amount');
  [send.value, receive.value] = [receive.value, send.value];
  give.dispatchEvent(new Event('input', {bubbles: true}));
  el('switch-sides').classList.toggle('flipped');
});
el('terms').addEventListener('input', (event) => {
  pendingRequest = undefined;
  if (tab === 'make' && loadedRequest && event.target !== el('expiry-blocks')) {
    loadedRequest = el('request-link').value = '';
  }
  linkRevision++;
  clearShare();
  updateButtons();
  notify(tradeMessage, '');
});
el('terms').addEventListener('invalid', clearShare, true);
el('terms').addEventListener('submit', (event) => {
  event.preventDefault();
  run(signTerms);
});
function discardRequest() {
  pendingRequest = undefined;
  loadedRequest = '';
  linkRevision++;
  clearShare();
  el('give-amount').value = '';
  el('want-amount').value = '';
  give.value = ROOT;
  want.value = '';
  notify(tradeMessage, '');
  updateButtons();
}
el('load-request').addEventListener('click', () => run(() => {
  discardRequest();
  const revision = ++linkRevision;
  return openRequest(el('request-link').value, () => revision === linkRevision);
}));
el('request-link').addEventListener('input', discardRequest);
el('take-form').addEventListener('submit', (event) => {
  event.preventDefault();
  run(async () => {
    clearReview();
    const revision = reviewRevision;
    const text = el('quote-link').value.trim();
    const body = text.startsWith('{') ? (await getSigner()).offer_body(JSON.stringify(chain), text)
      : readLink(text, 'quote', chain);
    const result = await prepareTake(body);
    if (reviewRevision === revision) displayReview(result);
  });
});
el('quote-link').addEventListener('input', clearReview);
el('submit').addEventListener('click', () => run(sendSwap));
el('copy-link').addEventListener('click', () => run(async () => {
  const revision = termsRevision;
  await navigator.clipboard.writeText(el('share-link').value);
  if (revision === termsRevision) notify(tradeMessage, 'Copied.');
}));
el('copy-address').addEventListener('click', () => run(() => copy(wallet.address(), walletMessage), walletMessage));
el('wallet-refresh').addEventListener('click', () => run(() => Promise.all([refreshWallet(), loadAssets()]), walletMessage));
function setWallet(next) {
  wallet = next;
  clearReview();
  clearShare();
  const temporary = wallet && !connector.account;
  el('wallet-nav').textContent = !wallet ? 'Connect wallet' : temporary ? 'Test wallet' : 'Connected';
  el('wallet-label').textContent = temporary ? 'Temporary · this tab' : wallet ? connector.kind + ' wallet' : '';
  el('wallet-address').textContent = wallet?.address() ?? '';
  el('wallet-balances').replaceChildren();
  el('create-wallet').hidden = el('wallet-options').hidden = Boolean(wallet);
  el('disconnect-wallet').hidden = !connector.account;
  el('wallet-open').hidden = !wallet;
  for (const warning of document.querySelectorAll('.trade-card > .key-warning, #wallet > .key-warning')) {
    warning.hidden = Boolean(connector.account);
  }
  notify(walletMessage, '');
  notify(tradeMessage, '');
  updateButtons();
}

el('create-wallet').addEventListener('click', () => run(async () => {
  if (wallet) return;
  const {TestWallet} = await getSigner();
  setWallet(new TestWallet());
  await refreshWallet();
}, walletMessage));
for (const button of document.querySelectorAll('[data-connect]')) {
  button.addEventListener('click', () => run(async () => {
    if (wallet) return;
    const codec = await getSigner();
    const address = await connector.connect(button.dataset.connect, chain);
    if (!codec.valid_address(address)) {
      connector.disconnect();
      throw new Error('Wallet returned an invalid account address.');
    }
    setWallet({address: () => address, connected: true});
    await refreshWallet();
  }, walletMessage));
}
function disconnect() {
  cancelApproval();
  connector.disconnect();
  if (wallet?.connected) setWallet(undefined);
}
el('disconnect-wallet').addEventListener('click', disconnect);
window.addEventListener('pagehide', () => {
  disconnect();
  wallet?.free();
  setWallet(undefined);
});
el('more-history').addEventListener('click', () => run(() => loadHistory(historyOffset), el('history-note')));
el('refresh-history').addEventListener('click', () => run(refreshHistory, el('history-note')));
el('retry-assets').addEventListener('click', loadAssets);
el('retry-config').addEventListener('click', boot);

window.addEventListener('hashchange', syncLocation);
void boot();
setInterval(() => {
  if (!chain) return;
  void Promise.allSettled([refreshChain(), refreshActivity(), loadLinkedRequest()]);
}, 5000);
