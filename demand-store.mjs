import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const WINDOW_HOURS = 24;
const WINDOW_MS = WINDOW_HOURS * 60 * 60 * 1000;
const MAX_SIGNALS = 100_000;

export class DemandCapacityError extends Error {
  constructor() {
    super('The demand board has reached its temporary capacity');
    this.name = 'DemandCapacityError';
  }
}

function checkHex(value, length, name) {
  if (typeof value !== 'string' || value.length !== length || /[^a-f0-9]/.test(value)) {
    throw new TypeError('Invalid ' + name);
  }
}

function demandToken(genesisHash, assetId, browserId) {
  return createHash('sha256').update('iceroot-swap/demand/v1\0')
    .update(genesisHash, 'hex')
    .update(assetId, 'hex')
    .update(browserId, 'hex')
    .digest();
}

export function createDemandStore(path, {now = Date.now, maxSignals = MAX_SIGNALS} = {}) {
  if (!Number.isSafeInteger(maxSignals) || maxSignals < 1 || maxSignals > MAX_SIGNALS) {
    throw new RangeError('Invalid demand store capacity');
  }

  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS demand_signals (
        token BLOB PRIMARY KEY,
        genesis_hash TEXT NOT NULL,
        asset_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS demand_expiry ON demand_signals (expires_at);
      CREATE INDEX IF NOT EXISTS demand_assets ON demand_signals (genesis_hash, asset_id);
    `);
  } catch (error) {
    database.close();
    throw error;
  }

  const purge = database.prepare('DELETE FROM demand_signals WHERE expires_at <= ?');
  const hasExpired = database.prepare('SELECT 1 FROM demand_signals WHERE expires_at <= ? LIMIT 1');
  const previous = database.prepare('SELECT expires_at FROM demand_signals WHERE token = ?');
  const size = database.prepare('SELECT COUNT(*) AS count FROM demand_signals');
  const insert = database.prepare(`
    INSERT INTO demand_signals (token, genesis_hash, asset_id, expires_at) VALUES (?, ?, ?, ?)
  `);
  const aggregate = database.prepare(`
    SELECT asset_id, COUNT(*) AS count
    FROM demand_signals
    WHERE genesis_hash = ? AND expires_at > ?
    GROUP BY asset_id
    ORDER BY count DESC, asset_id ASC
  `);

  function timestamp() {
    const currentTime = now();
    if (!Number.isSafeInteger(currentTime) || currentTime < 0 ||
        currentTime > Number.MAX_SAFE_INTEGER - WINDOW_MS) {
      throw new RangeError('Invalid demand store timestamp');
    }
    return currentTime;
  }

  function record(genesisHash, assetId, browserId) {
    checkHex(genesisHash, 64, 'genesis hash');
    checkHex(assetId, 64, 'asset ID');
    checkHex(browserId, 32, 'browser ID');
    const token = demandToken(genesisHash, assetId, browserId);
    database.exec('BEGIN IMMEDIATE');
    try {
      const currentTime = timestamp();
      purge.run(currentTime);
      const existing = previous.get(token);
      if (existing) {
        database.exec('COMMIT');
        return {counted: false, expires_at: existing.expires_at};
      }
      if (size.get().count >= maxSignals) throw new DemandCapacityError();
      const expiresAt = currentTime + WINDOW_MS;
      insert.run(token, genesisHash, assetId, expiresAt);
      database.exec('COMMIT');
      return {counted: true, expires_at: expiresAt};
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }

  function snapshot(genesisHash) {
    checkHex(genesisHash, 64, 'genesis hash');
    const asOf = timestamp();
    if (hasExpired.get(asOf)) purge.run(asOf);
    return {
      window_hours: WINDOW_HOURS,
      as_of: asOf,
      signals: aggregate.all(genesisHash, asOf).map(({asset_id, count}) => ({asset_id, count})),
    };
  }

  return {record, snapshot, close: () => database.close()};
}
