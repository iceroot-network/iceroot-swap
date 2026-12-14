import {ROOT} from './protocol.mjs';

const el = (id) => document.getElementById(id);
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const randomId = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const idPattern = /^[0-9a-f]{64}$/;
const lifetime = 2 * 60 * 60 * 1000;
const validAmount = (s) => typeof s === 'string' && /^[1-9][0-9]{0,38}$/.test(s) && BigInt(s) < 2n ** 128n;
const heightOK = (n) => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const time = (ms) => new Date(ms).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'});
const fields = ['giveAsset', 'giveAmount', 'wantAsset', 'wantAmount'];
const matches = (a, b) => fields.every((key) => a[key] === b[key]);
const inverse = (r) => ({
  giveAsset: r.wantAsset, giveAmount: r.wantAmount, wantAsset: r.giveAsset, wantAmount: r.giveAmount,
});

async function digest(purpose, secret) {
  const input = new TextEncoder().encode('iceroot-swap-v1:' + purpose + ':' + secret);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', input)));
}

async function api(path = '', method = 'GET', payload, secret) {
  const headers = {};
  if (secret) headers.Authorization = 'Bearer ' + secret;
  if (payload) headers['Content-Type'] = 'application/json';
  let response, data;
  try {
    response = await fetch('/v1/requests' + path, {
      method, headers, body: JSON.stringify(payload), mode: 'same-origin', redirect: 'error',
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'origin', signal: AbortSignal.timeout(15000),
    });
    data = await response.json();
  } catch {
    throw new Error('The request board is unavailable. Try again shortly.');
  }
  if (!response.ok) {
    const delay = Number(response.headers.get('Retry-After'));
    const message = response.status === 429 ? 'Too many requests.' :
      response.status === 410 ? 'This listing or reply has closed.' :
      data.error || 'The board could not complete this action.';
    throw Object.assign(new Error(message + (delay > 0 ? ' Try again in ' + delay + ' seconds.' : '')),
      {status: response.status});
  }
  return data;
}

function node(tag, text = '', className = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}

function message(id, text, error = false) {
  el(id).textContent = text;
  el(id).dataset.error = String(error);
}

function deadline(row) {
  return 'Request closes at block ' + (row.expiryHeight - 1) + ' or ' + time(row.expiresAt) + ' local time, whichever comes first.';
}

function copies(height) {
  return 'Copies may still be used before block ' + height + '.';
}

export function createBoard({chain, wallet, currentTerms, currencies, amountText, requireActiveChain,
  getSigner, loadAssets, signReply, reviewReply}) {
  const give = el('board-give');
  const want = el('board-want');
  const dialog = el('board-preview');
  const details = el('board-details');
  const confirm = el('board-confirm');
  const post = el('post-request');
  const local = new Map(); // No persistence. Each secret is used only for its own authorized operation.
  const listings = new Map();
  let ready = false;
  let busy = false;
  let working = false;
  let tab = 'request';
  let pageSequence = 0;
  let revision = 0;
  let cursor;
  let tipHeight;
  let draft;
  let lastWallet;

  function scoped(row) {
    return row?.chainId === chain()?.chainId && row.genesisHash === chain().genesisHash;
  }

  function active(row, height) {
    return row.expiresAt > Date.now() && row.expiryHeight > height + 1;
  }

  function validate(row, height, expected) {
    if (!scoped(row) || !idPattern.test(row.id) || !heightOK(height) || !heightOK(row.expiryHeight) ||
        !Number.isSafeInteger(row.createdAt) || row.expiresAt !== row.createdAt + lifetime ||
        !currencies.has(row.giveAsset) || !currencies.has(row.wantAsset) || row.giveAsset === row.wantAsset ||
        !validAmount(row.giveAmount) || !validAmount(row.wantAmount) ||
        (expected && (!matches(row, expected) || row.expiryHeight !== expected.expiryHeight ||
          (expected.id && (row.id !== expected.id || row.expiresAt !== expected.expiresAt))))) {
      throw new Error('The request data or asset list is incomplete. Refresh and try again.');
    }
    if (!active(row, height)) throw new Error('This request has expired. Refresh the board.');
  }

  function buttons() {
    post.hidden = tab !== 'request';
    post.disabled = busy || working || !ready;
    el('board-new').disabled = post.disabled;
    give.disabled = want.disabled = !ready;
    el('board-reverse').disabled = !ready || give.value === want.value;
    for (const button of document.querySelectorAll('#requests [data-action]')) {
      button.disabled = working || busy || (!ready && button.dataset.action !== 'remove');
    }
  }

  function report(text, error = false) {
    message('board-message', text, error);
    el('board-message').focus();
  }

  async function run(action, isPost = false) {
    if (working || busy) return;
    const previousFocus = document.activeElement;
    const start = revision;
    const current = () => start === revision;
    working = true;
    buttons();
    message('board-message', '');
    try {
      await action(current);
    } catch (error) {
      if (isPost) message('trade-message', error.message, true);
      else report(error.message, true);
    } finally {
      working = false;
      buttons();
      if (document.activeElement === document.body) previousFocus?.focus();
    }
  }

  function action(label, task, kind = 'open') {
    const button = node('button', label, 'secondary');
    button.type = 'button';
    button.dataset.action = kind;
    button.addEventListener('click', () => run(task));
    return button;
  }

  function pair(row, personal = false) {
    const result = node('div', '', 'board-pair');
    for (const side of ['give', 'want']) {
      const id = row[side + 'Asset'];
      const currency = currencies.get(id);
      const text = node('strong', currency ? amountText(row[side + 'Amount'], currency) : row[side + 'Amount'] + ' ' + id.slice(0, 8));
      const verb = side === 'give' ? 'send' : 'receive';
      text.prepend(node('b', (personal ? 'You ' + verb : 'Requester ' + verb + 's') + ' ', 'sr-only'));
      text.title = id;
      text.append(node('small', id === ROOT ? 'Native' : id.slice(0, 8) + '…' + id.slice(-4)));
      if (side === 'want') result.append(node('span', '→'));
      result.append(text);
    }
    return result;
  }

  function render() {
    const list = el('board-list');
    const mine = new Map();
    for (const item of local.values()) {
      if (!item.reply && !item.payload) mine.set(item.row.id, 'Your request');
      if (item.reply?.maker && item.reply.maker === lastWallet) {
        mine.set(item.row.id, item.payload ? 'Check delivery above' : 'Your reply sent');
      }
    }
    list.replaceChildren();
    for (const row of listings.values()) {
      const item = node('li');
      const heading = node('div', '', 'board-row');
      heading.append(pair(row), mine.has(row.id) ? node('span', mine.get(row.id), 'count') :
        action('Reply with quote', (current) => reply(row, current)));
      const ids = node('details');
      ids.append(node('summary', 'Asset IDs'), node('p', 'Requester sends'),
        node('code', row.giveAsset, 'identifier'), node('p', 'Requester receives'),
        node('code', row.wantAsset, 'identifier'));
      item.append(heading, node('p', 'Posted ' + time(row.createdAt) + ' · ' + deadline(row), 'board-time'), ids);
      list.append(item);
    }
    list.tabIndex = list.scrollHeight > list.clientHeight ? 0 : -1;
    el('board-more').hidden = !cursor;
    buttons();
  }

  function counts() {
    message('board-state', listings.size ? 'Newest first · ' + listings.size + ' shown' :
      cursor ? 'Load older requests to see more.' :
      'No open requests for this pair. Post yours or share a private link.');
  }

  async function browse(older = false) {
    if (!ready) return;
    const sequence = ++pageSequence;
    const filters = new URLSearchParams();
    if (give.value) filters.set('giveAsset', give.value);
    if (want.value) filters.set('wantAsset', want.value);
    if (older && cursor) filters.set('cursor', cursor);
    if (!older) listings.clear();
    cursor = null;
    render();
    if (give.value && give.value === want.value) {
      return message('board-state', 'Choose two different assets.');
    }
    message('board-state', 'Loading public requests…');
    try {
      const data = await api(filters.size ? '?' + filters : '');
      if (sequence !== pageSequence) return;
      if (!scoped(data) || !heightOK(data.height) || !Array.isArray(data.requests) || data.requests.length > 25 ||
          !(data.nextCursor === null || typeof data.nextCursor === 'string')) {
        throw new Error('Request data is incomplete or belongs to a different network.');
      }
      for (const row of data.requests) validate(row, data.height);
      for (const row of data.requests) listings.set(row.id, row);
      cursor = data.nextCursor;
      render();
      counts();
    } catch (error) {
      if (sequence !== pageSequence) return;
      message('board-state', 'Requests unavailable. ' + error.message, true);
    }
  }

  function catalogue(complete) {
    ready = complete && currencies.size > 1;
    el('board-refresh').disabled = false;
    if (!ready) {
      pageSequence++;
      listings.clear();
      cursor = null;
      render();
      message('board-state', complete ? 'A pair needs a second asset. Refresh to check again.' :
        'The asset list is incomplete. Refresh to try again.', !complete);
      return;
    }
    for (const filter of [give, want]) {
      const saved = filter.value;
      filter.replaceChildren(new Option('Any asset', ''));
      for (const [id, currency] of currencies) {
        const option = new Option(currency.symbol + (id === ROOT ? '' : ' · ' + id.slice(0, 8)), id);
        option.title = id;
        filter.append(option);
      }
      filter.value = currencies.has(saved) ? saved : '';
    }
    void browse();
  }

  function preview(title, label, terms, extra) {
    details.replaceChildren(node('p', chain().displayName + ' · Chain ' + chain().chainId));
    for (const side of ['give', 'want']) {
      const id = terms[side + 'Asset'];
      details.append(node('strong', (side === 'give' ? 'You send ' : 'You receive ') +
        amountText(terms[side + 'Amount'], currencies.get(id))), node('span', id, 'identifier'));
    }
    extra();
    el('board-preview-title').textContent = title;
    confirm.textContent = label;
    dialog.showModal();
    return new Promise((resolve) => { draft = resolve; });
  }

  function finish(approved) {
    if (!draft) return;
    dialog.close();
    draft(approved);
    draft = undefined;
    details.replaceChildren();
  }

  function expiry(height, row) {
    const section = node('div', '', 'board-expiry');
    const label = node('label', row ? 'Quote expiry block' : 'Request lifetime (2–720 blocks)');
    const input = node('input');
    input.id = 'board-expiry';
    input.type = 'number';
    input.required = true;
    input.min = row ? height + 2 : 2;
    input.max = row ? row.expiryHeight : Math.min(720, 0xffffffff - height);
    input.value = Math.min(Number(input.max), row ? height + 30 : 120);
    const hint = node('p');
    const value = () => input.valueAsNumber + (row ? 0 : height);
    const update = () => {
      hint.textContent = !input.validity.valid ? 'Choose a whole number from ' + input.min + ' to ' + input.max + '.' :
        row ? 'Last possible fill in block ' + (value() - 1) + '. ' + deadline(row) :
          'Expiry block ' + value() + '. Closes at block ' + (value() - 1) + ' or two hours after posting, whichever comes first.';
    };
    update();
    input.addEventListener('input', update);
    label.append(input);
    section.append(label, hint);
    details.append(section);
    return value;
  }

  async function postPublic(current) {
    const terms = currentTerms();
    const {height} = await requireActiveChain();
    if (!current() || tab !== 'request' || !matches(terms, currentTerms())) return;
    if (!heightOK(height + 2)) throw new Error('The next usable expiry is outside the supported height range.');
    let getExpiry;
    if (!await preview('Review public request', 'Post public request', terms, () => {
      getExpiry = expiry(height);
      details.append(node('strong', 'Anyone can see these terms and copy them. Posting moves no funds.'),
        node('p', 'The host sees connection details. Rare terms and timing may identify you. Settlement makes both accounts and amounts public. Encrypted backups can outlast a withdrawal.'),
        node('p', 'Only this tab can open your inbox or withdraw. Reloading or closing it loses access until automatic removal. To change terms, withdraw and post again.'));
    })) return;
    const expiryHeight = getExpiry();
    if (!current() || tab !== 'request' || !matches(terms, currentTerms()) || !ready) return;
    const read = randomId(), withdraw = randomId(), retryId = randomId();
    const {chainId, genesisHash} = chain();
    const payload = {...terms, chainId, genesisHash, expiryHeight, retryId,
      readDigest: await digest('read', read), withdrawDigest: await digest('withdraw', withdraw)};
    if (!current()) return;
    await deliver({read, withdraw, retryId, payload, row: {...terms, expiryHeight, expiresAt: Date.now() + lifetime}});
  }

  function needWallet() {
    if (wallet()) return false;
    report('Connect a wallet or create a temporary test wallet, then come back to Requests.');
    const link = node('a', 'Choose wallet');
    link.href = '#wallet';
    el('board-message').append(' ', link);
    return true;
  }

  function inspect(signer, row, body, height) {
    if (typeof body !== 'string' || body.length > 16384 || !/^[0-9a-f]+$/.test(body)) {
      throw new Error('Invalid signed reply.');
    }
    const offer = JSON.parse(signer.inspect_quote(body));
    if (!matches(offer, inverse(row)) || !idPattern.test(offer.offerId) || !heightOK(offer.expiryHeight) ||
        offer.expiryHeight > row.expiryHeight || offer.expiryHeight <= height + 1) {
      throw new Error('The quote is stale or does not match the request.');
    }
    return offer;
  }

  async function reply(row, current) {
    if (needWallet()) return;
    const address = wallet();
    const terms = inverse(row);
    const {height} = await requireActiveChain();
    if (!current() || address !== wallet()) return;
    validate(row, height);
    let getExpiry;
    if (!await preview('Reply with quote', 'Review and sign', terms, () => {
      getExpiry = expiry(height, row);
      details.append(node('p', el('wallet-label').textContent), node('span', address, 'identifier'),
        node('strong', 'Anyone with this offer can take it. No funds are reserved. Another transaction can invalidate all your offers at this nonce.'),
        node('p', 'Signing costs no chain fee. The host can read, withhold, leak or use this offer. The requester can forward it. Another taker may win even after submission.'),
        node('p', 'Reloading or closing this tab loses removal access. Copies can outlast the board’s time limit if blocks stall. Encrypted backups can outlast removal.'));
    })) return;
    const expiryHeight = getExpiry();
    const [live, status, signer] = await Promise.all([api('/' + row.id), requireActiveChain(), getSigner()]);
    validate(live, status.height, row);
    if (expiryHeight <= status.height + 1 || expiryHeight > row.expiryHeight) {
      throw new Error('Choose a new expiry before replying.');
    }
    const isCurrent = () => current() && ready && address === wallet() && active(row, tipHeight ?? status.height);
    if (!isCurrent()) return;
    const body = await signReply(terms, expiryHeight, address, isCurrent);
    if (!body) return;
    const offer = inspect(signer, row, body, status.height);
    if (!isCurrent() || offer.maker !== address || offer.expiryHeight !== expiryHeight) {
      throw new Error('The account, request or approval changed. Delivery stopped. A signed copy may already exist.');
    }
    const remove = randomId(), retryId = randomId();
    const payload = {body, offerId: offer.offerId, retryId, removeDigest: await digest('remove', remove)};
    if (!isCurrent()) throw new Error('Delivery stopped. A signed copy may already exist.');
    await deliver({row, remove, retryId, payload, reply: offer});
  }

  // Keep the original bytes and capabilities across a lost HTTP response. Retrying never signs again.
  async function deliver(entry) {
    const {row, reply, payload, retryId} = entry;
    const uncertain = local.has(retryId);
    try {
      const result = await api(reply ? '/' + row.id + '/quotes' : '', 'POST', payload);
      if (reply) {
        if (!idPattern.test(result.id) || result.offerId !== reply.offerId) {
          throw new Error('Could not verify the reply receipt.');
        }
        entry.replyId = result.id;
      } else {
        validate(result, tipHeight, row);
        entry.row = result;
      }
      delete entry.payload;
      local.set(retryId, entry);
      report(reply ? 'Signed quote delivered. ' + copies(reply.expiryHeight) :
        'Request posted. Use View replies to check your inbox.');
    } catch (error) {
      const retryable = !error.status || error.status >= 500 || error.status === 429;
      if (retryable || uncertain) local.set(retryId, entry);
      if (error.status === 410) local.delete(retryId);
      report(error.message + (reply ? ' A signed copy may already exist.' : '') +
        (local.has(retryId) ? ' Delivery unconfirmed. Retry this exact submission below.' : ''), true);
    }
    renderLocal();
    void browse();
  }

  async function readInbox(entry) {
    const {row} = entry;
    const data = await api('/' + row.id + '/quotes', 'GET', undefined, entry.read);
    validate(data.request, data.height, row);
    if (!Array.isArray(data.quotes) || data.quotes.length > 8) throw new Error('Invalid inbox response.');
    const signer = data.quotes.length ? await getSigner() : undefined;
    const quotes = data.quotes.map(({body, offerId}) => {
      const offer = inspect(signer, row, body, data.height);
      if (offerId !== offer.offerId) throw new Error('The quote ID does not match its signature data.');
      return {body, offer};
    });
    if (entry.closing || !local.has(entry.retryId)) throw new Error('Request closed.');
    return {quotes, stale: data.staleCount > 0};
  }

  async function check(row, body) {
    const entry = Array.from(local.values()).find((item) => item.row === row && !item.reply);
    if (!ready || !entry || entry.closing) throw new Error('Request closed or unavailable.');
    const {quotes} = await readInbox(entry);
    if (!quotes.some((item) => item.body === body)) {
      throw new Error('This reply was removed or is no longer usable. Check your inbox again.');
    }
  }

  async function view(entry) {
    const seen = entry.inbox?.quotes.length || entry.inbox?.stale;
    delete entry.inbox;
    renderLocal();
    entry.inbox = await readInbox(entry);
    if (seen) entry.inbox.stale = true;
    renderLocal();
    report(entry.inbox.quotes.length ? 'Review a reply below. Other takers may compete for the same quote.' :
      entry.inbox.stale ? 'No usable quotes remain. Request a fresh quote.' : 'No replies yet.');
  }

  function renderInbox(entry) {
    const list = node('ul', '', 'board-inbox');
    for (const {body, offer} of entry.inbox.quotes) {
      const item = node('li');
      const heading = node('div', '', 'board-row');
      heading.append(node('strong', 'Expires at block ' + offer.expiryHeight), action('Review quote', () => {
        if (needWallet()) return;
        return reviewReply(body, entry.row);
      }));
      item.append(heading, node('span', 'Maker ' + offer.maker + ' · Nonce ' + offer.makerNonce, 'identifier'));
      list.append(item);
    }
    return list;
  }

  async function remove(entry, automatic = false) {
    const {row, reply, replyId} = entry;
    entry.closing = true;
    delete entry.inbox;
    renderLocal();
    const output = automatic ? 'board-withdrawal' : 'board-message';
    const path = '/' + row.id + (reply ? '/quotes/' + replyId : '');
    try {
      const result = await api(path, 'DELETE', undefined, reply ? entry.remove : entry.withdraw);
      if (result.closed !== true) throw new Error('Could not confirm removal.');
    } catch (error) {
      if (error.status !== 410) {
        entry.failed = true;
        const warning = reply ? 'Your reply may still be available.' : 'Your request may still be open.';
        message(output, warning + ' Retry only the removal under Requests. ' + error.message, true);
        renderLocal();
        return;
      }
    }
    local.delete(entry.retryId);
    if (entry.automatic) message('board-withdrawal', 'Request withdrawn. Track your swap separately.');
    message('board-message', (reply ? 'Hosted reply removed. ' : 'Request closed. ') +
      copies(reply?.expiryHeight ?? row.expiryHeight));
    renderLocal();
    void browse();
  }

  async function confirmRemoval(entry) {
    const {row, reply, payload} = entry;
    const label = payload ? 'Forget retry' : reply ? 'Remove my reply' : 'Withdraw request';
    const approved = await preview(label, label, reply ?? row, () => {
      details.append(node('p', payload ? 'This forgets your retry and access keys. If delivery succeeded, the hosted copy stays until automatic removal.' :
        reply ? 'Only your hosted reply will be removed.' : 'This closes your listing and removes every hosted reply.'),
        node('strong', copies(reply?.expiryHeight ?? row.expiryHeight)),
        node('p', 'Removal cannot revoke a signature, recall a pending transaction or erase a fill.'));
      if (reply) details.append(node('p', 'Wait for expiry or for your account nonce to advance. A separate transaction can cost a fee, race a fill and affect every offer at this nonce.'));
    });
    if (!approved) return;
    if (!payload) return remove(entry);
    local.delete(entry.retryId);
    renderLocal();
    render();
  }

  async function close(row) {
    const entry = Array.from(local.values()).find((item) => item.row === row && !item.reply);
    if (!entry || entry.closing) return;
    entry.automatic = true;
    await remove(entry, true);
  }

  function renderLocal() {
    const list = el('board-local');
    list.replaceChildren();
    el('board-mine').hidden = !local.size;
    const usage = new Map();
    const key = (offer) => offer.maker + ':' + offer.makerNonce;
    for (const {reply} of local.values()) {
      if (reply) usage.set(key(reply), 1 + (usage.get(key(reply)) ?? 0));
    }
    for (const entry of local.values()) {
      const {row, reply, payload, inbox} = entry;
      const item = node('li');
      const heading = node('div', '', 'board-row');
      heading.append(pair(reply ?? row, true), node('span', (reply ? 'Your reply' : 'Your request') +
        (payload ? ' · Unconfirmed' : ''), 'count'));
      const actions = node('div', '', 'board-actions');
      if (entry.failed) {
        actions.append(action(reply ? 'Retry removal' : 'Retry withdrawal', () => remove(entry), 'remove'));
      } else if (entry.closing) {
        actions.append(node('p', 'Removing…'));
      } else if (payload) {
        actions.append(action('Retry delivery', () => deliver(entry)),
          action('Forget retry', () => confirmRemoval(entry), 'remove'));
      } else {
        if (!reply) actions.append(action(inbox ? 'Refresh replies' : 'View replies', () => view(entry)));
        actions.append(action(reply ? 'Remove my reply' : 'Withdraw request', () => confirmRemoval(entry), 'remove'));
      }
      item.append(heading, node('p', reply ? 'Quote expires at block ' + reply.expiryHeight + '. ' + deadline(row) :
        payload ? 'Request expiry block ' + row.expiryHeight : deadline(row), 'board-time'), actions);
      if (reply && usage.get(key(reply)) > 1) {
        item.append(node('p', 'Competing offers at nonce ' + reply.makerNonce + '. Only one can fill.'));
      }
      if (inbox) item.append(inbox.quotes.length ? renderInbox(entry) :
        node('p', inbox.stale ? 'No usable quotes remain. Request a fresh quote.' : 'No replies yet.'));
      list.append(item);
    }
    buttons();
  }

  function tip(height) {
    if (!heightOK(height)) return;
    tipHeight = height;
    const prior = listings.size;
    for (const [id, row] of listings) if (!active(row, height)) listings.delete(id);
    if (prior !== listings.size) {
      render();
      counts();
    }
    let changed = false;
    for (const [id, entry] of local) {
      if (!active(entry.row, height) || entry.reply?.expiryHeight <= height + 1) {
        local.delete(id);
        changed = true;
      } else if (entry.inbox?.quotes.some(({offer}) => offer.expiryHeight <= height + 1)) {
        entry.inbox.quotes = entry.inbox.quotes.filter(({offer}) => offer.expiryHeight > height + 1);
        entry.inbox.stale = true;
        changed = true;
      }
    }
    if (changed) {
      renderLocal();
      render();
    }
  }

  el('board-back').addEventListener('click', () => finish(false));
  dialog.addEventListener('cancel', () => finish(false));
  el('board-form').addEventListener('submit', (event) => {
    event.preventDefault();
    finish(true);
  });
  post.addEventListener('click', () => {
    if (el('terms').reportValidity()) run(postPublic, true);
  });
  el('board-refresh').addEventListener('click', loadAssets);
  el('board-more').addEventListener('click', () => browse(true));
  give.addEventListener('change', () => browse());
  want.addEventListener('change', () => browse());
  el('board-reverse').addEventListener('click', () => {
    [give.value, want.value] = [want.value, give.value];
    void browse();
  });
  el('board-new').addEventListener('click', () => {
    document.querySelector('[data-tab="request"]').click();
    el('trade').scrollIntoView({block: 'start'});
    el('give-amount').focus({preventScroll: true});
  });
  function invalidate() {
    revision++;
    finish(false);
  }
  window.addEventListener('hashchange', invalidate);
  window.addEventListener('pagehide', invalidate);
  setInterval(() => tip(tipHeight), 15000);

  function update(state) {
    busy = state.busy;
    tab = state.tab;
    const address = wallet();
    if (lastWallet !== address) {
      lastWallet = address;
      render();
    } else buttons();
  }
  return {update, catalogue, tip, check, close};
}
