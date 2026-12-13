import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LIFETIME = 2 * 60 * 60 * 1000;
const randomId = () => randomBytes(32).toString('hex');

function localKey(path, supplied) {
  if (path !== ':memory:') mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  let key = supplied;
  if (key === undefined) {
    if (path === ':memory:') return randomBytes(32);
    try {
      writeFileSync(path + '.key', randomId(), {flag: 'wx', mode: 0o600});
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    key = readFileSync(path + '.key', 'utf8');
  }
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid board key');
  return Buffer.from(key, 'hex');
}

// Only opaque indexes, public IDs and deadlines are needed outside the sealed records.
// The duplicate markers survive deletion until the original two-hour deadline.
export function createBoardStore({path, key, network, HttpError, now = Date.now}) {
  const master = localKey(path, key);
  const {chainId, genesisHash} = network;
  const net = chainId + ':' + genesisHash;
  const tag = (...fields) => createHmac('sha256', master).update(JSON.stringify([net, ...fields])).digest('hex');
  const cipherKey = Buffer.from(tag('encryption'), 'hex');

  function seal(id, value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cipherKey, iv);
    cipher.setAAD(Buffer.from(id));
    const data = cipher.update(JSON.stringify(value), 'utf8');
    return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]);
  }

  function open(id, blob) {
    const decipher = createDecipheriv('aes-256-gcm', cipherKey, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(blob.subarray(-16));
    return JSON.parse(Buffer.concat([decipher.update(blob.subarray(12, -16)), decipher.final()]));
  }

  function authorize(secret, scope, id, registered) {
    const digest = createHash('sha256').update('iceroot-swap-v1:' + scope + ':' + secret).digest('hex');
    if (!timingSafeEqual(Buffer.from(tag(scope, id, digest), 'hex'), Buffer.from(registered, 'hex'))) {
      throw new HttpError(403, 'Invalid request permission');
    }
  }

  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 150;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS requests (
        net TEXT, id TEXT, created INTEGER NOT NULL, expires INTEGER NOT NULL, height INTEGER NOT NULL,
        give TEXT NOT NULL, want TEXT NOT NULL, retry TEXT NOT NULL UNIQUE, data BLOB NOT NULL,
        PRIMARY KEY(net, id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS newest ON requests(net, created DESC, id DESC);
      CREATE INDEX IF NOT EXISTS request_clock ON requests(expires);
      CREATE INDEX IF NOT EXISTS request_height ON requests(net, height);
      CREATE TABLE IF NOT EXISTS replies (
        net TEXT, parent TEXT, id TEXT, height INTEGER NOT NULL,
        maker TEXT NOT NULL UNIQUE, retry TEXT NOT NULL UNIQUE, data BLOB NOT NULL,
        PRIMARY KEY(net, parent, id),
        FOREIGN KEY(net, parent) REFERENCES requests(net, id) ON DELETE CASCADE
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS reply_height ON replies(net, height);
      CREATE TABLE IF NOT EXISTS duplicates (
        marker TEXT PRIMARY KEY, expires INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS retention ON duplicates(expires);
      CREATE TABLE IF NOT EXISTS keys (net TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT;
    `);
    db.prepare('INSERT OR IGNORE INTO keys VALUES (?, ?)').run(net, tag('fingerprint'));
    if (db.prepare('SELECT fingerprint FROM keys WHERE net = ?').get(net).fingerprint !== tag('fingerprint')) {
      throw new Error('Board key mismatch');
    }
  } catch (error) {
    db.close();
    throw error;
  }

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function purge(height = 0) {
    const time = now();
    db.prepare('DELETE FROM duplicates WHERE expires <= ?').run(time);
    db.prepare('DELETE FROM requests WHERE expires <= ? OR (net = ? AND created > ?) OR (net = ? AND height <= ?)')
      .run(time, net, time, net, height + 1);
    db.prepare('DELETE FROM replies WHERE net = ? AND height <= ?').run(net, height + 1);
  }

  function count() {
    return db.prepare('SELECT count(*) AS n FROM requests WHERE net = ?').get(net).n;
  }

  function listing(id, scope, secret) {
    const item = db.prepare('SELECT data FROM requests WHERE net = ? AND id = ?').get(net, id);
    if (!item) throw new HttpError(410, 'Request closed or unavailable');
    const entry = open(id, item.data);
    if (scope) authorize(secret, scope, id, entry[scope]);
    return entry.row;
  }

  function list({giveAsset, wantAsset, created, id}) {
    const rows = db.prepare(`
      SELECT id, data FROM requests WHERE net = ? AND (created, id) < (?, ?)
      AND (? IS NULL OR give = ?) AND (? IS NULL OR want = ?)
      ORDER BY created DESC, id DESC LIMIT 26
    `).all(net, created, id, giveAsset, tag('pair', giveAsset), wantAsset, tag('pair', wantAsset));
    const requests = rows.slice(0, 25).map((row) => open(row.id, row.data).row);
    const last = requests.at(-1);
    return {requests, nextCursor: rows.length > 25 ? last.createdAt + '.' + last.id : null};
  }

  const seen = (marker) => db.prepare('SELECT 1 FROM duplicates WHERE marker = ?').get(marker);
  const remember = (marker, until) => db.prepare('INSERT INTO duplicates VALUES (?, ?)').run(marker, until);
  const retryTag = (input, parent) => tag('retry', parent, input.retryId);
  const payloadTag = (input) => tag('payload', Object.keys(input).sort().map((k) => [k, input[k]]));

  function previous(input, parent = null) {
    const retry = retryTag(input, parent);
    if (!seen(retry)) return;
    const saved = parent
      ? db.prepare('SELECT id, data FROM replies WHERE retry = ?').get(retry)
      : db.prepare('SELECT id, data FROM requests WHERE retry = ?').get(retry);
    if (!saved) throw new HttpError(410, 'The original submission is closed');
    const {row, payload} = open(saved.id, saved.data);
    if (payload !== payloadTag(input)) throw new HttpError(409, 'Retry changed the original submission');
    return row;
  }

  function capacity(parent, offerId, maker) {
    if (!parent) {
      if (count() >= 1000) throw new HttpError(503, 'The request board is full', '60');
      return;
    }
    const replies = db.prepare('SELECT count(*) AS n FROM replies WHERE net = ? AND parent = ?').get(net, parent);
    if (replies.n >= 8) throw new HttpError(409, 'This request has reached its reply limit');
    if (seen(tag('offer', offerId)) ||
        (maker && db.prepare('SELECT 1 FROM replies WHERE maker = ?').get(tag('maker', parent, maker)))) {
      throw new HttpError(409, 'An offer has already been submitted');
    }
  }

  function post(input) {
    return transaction(() => {
      const duplicate = previous(input);
      if (duplicate) return duplicate;
      capacity();
      const id = randomId();
      const createdAt = now();
      const expiresAt = createdAt + LIFETIME;
      const {giveAsset, giveAmount, wantAsset, wantAmount, expiryHeight} = input;
      const row = {id, chainId, genesisHash, giveAsset, giveAmount, wantAsset, wantAmount,
        expiryHeight, createdAt, expiresAt};
      const retry = retryTag(input, null);
      const data = seal(id, {row, payload: payloadTag(input),
        read: tag('read', id, input.readDigest), withdraw: tag('withdraw', id, input.withdrawDigest)});
      remember(retry, expiresAt);
      db.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        net, id, createdAt, expiresAt, expiryHeight, tag('pair', giveAsset), tag('pair', wantAsset), retry, data);
      return row;
    });
  }

  function reply(parent, input, {maker, expiryHeight}, height) {
    return transaction(() => {
      const request = listing(parent);
      if (request.expiresAt <= now() || height + 1 >= expiryHeight || expiryHeight > request.expiryHeight) {
        throw new HttpError(410, 'Request or offer expired');
      }
      const duplicate = previous(input, parent);
      if (duplicate) return duplicate;
      capacity(parent, input.offerId, maker);
      const id = randomId();
      const row = {id, offerId: input.offerId, createdAt: now()};
      const retry = retryTag(input, parent);
      remember(retry, request.expiresAt);
      remember(tag('offer', input.offerId), request.expiresAt);
      const data = seal(id, {parent, row, payload: payloadTag(input), body: input.body,
        remove: tag('remove', id, input.removeDigest)});
      db.prepare('INSERT INTO replies VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        net, parent, id, expiryHeight, tag('maker', parent, maker), retry, data);
      return row;
    });
  }

  function inbox(parent, secret) {
    const request = listing(parent, 'read', secret);
    const quotes = db.prepare('SELECT id, data FROM replies WHERE net = ? AND parent = ?')
      .all(net, parent).map(({id, data}) => {
        const entry = open(id, data);
        if (entry.parent !== parent) throw new Error('Inconsistent request');
        return {...entry.row, body: entry.body};
      });
    return {request, quotes: quotes.sort((a, b) => a.createdAt - b.createdAt)};
  }

  function remove(parent, id, secret) {
    transaction(() => {
      if (!id) {
        listing(parent, 'withdraw', secret);
        db.prepare('DELETE FROM requests WHERE net = ? AND id = ?').run(net, parent);
        return;
      }
      const record = db.prepare('SELECT data FROM replies WHERE net = ? AND parent = ? AND id = ?')
        .get(net, parent, id);
      if (!record) throw new HttpError(410, 'Reply closed or unavailable');
      authorize(secret, 'remove', id, open(id, record.data).remove);
      db.prepare('DELETE FROM replies WHERE net = ? AND parent = ? AND id = ?').run(net, parent, id);
    });
    return {closed: true};
  }

  return {purge, count, listing, list, previous, capacity, post, reply, inbox, remove, close: () => db.close()};
}
