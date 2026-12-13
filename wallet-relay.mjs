import { createHash, createHmac, randomBytes } from 'node:crypto';

const TTL = 180_000;
const token = () => randomBytes(32).toString('hex');
const hash = (secret) => createHash('sha256').update(secret).digest('hex');
const validId = (id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
const validPacket = (packet) => typeof packet === 'string' && /^[A-Za-z0-9_-]{38,44000}$/.test(packet);
const budgets = {
  start: [12, 120],
  claim: [48, 1000],
  poll: [240, 16000],
  finish: [48, 1000],
};

// The link, the wallet processing that link and the originating tab have
// separate one-use access. The relay has no packet decryption key.
export function createWalletRelay({writeJson, readJson, HttpError, source}) {
  const pages = new Map();
  const links = new Map();
  const claims = new Map();
  const used = new Set();
  const counts = new Map();
  let windowStart = Date.now();
  let salt = randomBytes(32);

  let resetTimer;
  function rotate() {
    clearTimeout(resetTimer);
    resetTimer = null;
    windowStart = Date.now();
    counts.clear();
    salt = randomBytes(32);
  }

  function limit(request, group) {
    const now = Date.now();
    if (now < windowStart || now - windowStart >= 60_000) rotate();
    resetTimer ??= setTimeout(rotate, windowStart + 60_000 - now).unref();
    const [local, global] = budgets[group];
    const bucket = group + createHmac('sha256', salt).update(source(request)).digest('hex');
    if ((counts.get(group) ?? 0) >= global || (counts.get(bucket) ?? 0) >= local) {
      throw new HttpError(429, 'Too many wallet requests. Try again later.',
        String(Math.ceil((windowStart + 60_000 - now) / 1000)));
    }
    counts.set(group, (counts.get(group) ?? 0) + 1);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  function remove(item) {
    clearTimeout(item.timer);
    pages.delete(item.page);
    if (links.get(item.requestId) === item) links.delete(item.requestId);
    if (item.claim) claims.delete(item.claim);
    item.request = item.response = null;
  }

  function get(map, id) {
    const item = map.get(id);
    if (!item || item.expiresAt <= Date.now()) {
      if (item) remove(item);
      throw new HttpError(404, 'Wallet request closed or missing.');
    }
    return item;
  }

  function badRequest() {
    throw new HttpError(400, 'Invalid wallet request.');
  }

  return async (request, response, url) => {
    const {origin, host, 'sec-fetch-site': site} = request.headers;
    const fromPage = origin === 'https://swap.iceroot.com' && host === 'swap.iceroot.com' ||
      /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin) && origin === 'http://' + host;
    if ((site && site !== 'same-origin') || (origin !== undefined && !fromPage) ||
        (url.pathname === '/v1/wallet/start' && !fromPage)) {
      throw new HttpError(403, 'Use the Swap page or the wallet.');
    }
    if (url.search || url.hash) badRequest();
    const auth = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.authorization);
    if (!auth) throw new HttpError(401, 'Wallet authorization required.');
    const id = hash(auth[1]);
    const route = request.method + ' ' + url.pathname;
    if (route === 'POST /v1/wallet/start') {
      limit(request, 'start');
      const data = await readJson(request, 44256);
      if (!validId(data?.requestId) || !validPacket(data.packet) ||
          Object.keys(data).length !== 3 || !Number.isSafeInteger(data.expiresAt) ||
          data.expiresAt <= Date.now() || data.expiresAt > Date.now() + TTL + 5000) badRequest();
      if (pages.size >= 256) throw new HttpError(503, 'Wallet relay busy.', '10');
      if (pages.has(id) || used.has(data.requestId) || id === data.requestId) badRequest();
      // Do not reopen a link after retrieval, cancellation or a completed exchange.
      const {requestId} = data;
      used.add(requestId);
      setTimeout(() => used.delete(requestId), TTL + 5000).unref();
      const item = {page: id, requestId: data.requestId, request: data.packet, expiresAt: data.expiresAt};
      item.timer = setTimeout(() => remove(item), item.expiresAt - Date.now());
      item.timer.unref();
      pages.set(id, item);
      links.set(item.requestId, item);
      return writeJson(response, 201, {ready: true});
    }
    if (route === 'POST /v1/wallet/request' || route === 'POST /v1/wallet/claim') {
      limit(request, 'claim');
      const body = await readJson(request, 32);
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) badRequest();
      if (route.endsWith('/request')) {
        const item = get(links, id);
        links.delete(id);
        const claimToken = token();
        item.claim = hash(claimToken);
        claims.set(item.claim, item);
        const packet = item.request;
        item.request = null;
        return writeJson(response, 200, {packet, claimToken});
      }
      const item = get(claims, id);
      if (item.claimed) throw new HttpError(409, 'Wallet request already claimed.');
      item.claimed = true;
      return writeJson(response, 200, {claimed: true});
    }
    if (route === 'POST /v1/wallet/response') {
      limit(request, 'finish');
      const body = await readJson(request, 44256);
      if (!validPacket(body?.packet) || Object.keys(body).length !== 1) badRequest();
      const item = get(claims, id);
      if (!item.claimed) throw new HttpError(409, 'Claim the wallet request first.');
      claims.delete(id);
      item.response = body.packet;
      return writeJson(response, 200, {received: true});
    }
    if (route === 'GET /v1/wallet/response' || route === 'DELETE /v1/wallet/response') {
      const cancel = request.method === 'DELETE';
      limit(request, cancel ? 'finish' : 'poll');
      const item = get(pages, id);
      if (!cancel && !item.response) return writeJson(response, 202, {pending: true});
      const packet = item.response;
      // Only an atomic cancellation before the wallet claims can rule out submission.
      if (cancel && !item.claimed) response.setHeader('X-Swap-Unclaimed', '1');
      remove(item);
      return writeJson(response, 200, cancel ? {closed: true} : {packet});
    }
    throw new HttpError(404, 'Unknown wallet route.');
  };
}
