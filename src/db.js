/**
 * src/db.js
 *
 * SQLite via better-sqlite3.
 *
 * IDEMPOTENCY
 * -----------
 * The `idempotency_key` column has a UNIQUE constraint.  We use
 * INSERT OR IGNORE so that a concurrent or retried request never
 * creates a second row — the DB itself is the authority.  After the
 * insert we always SELECT to return the canonical row (whether we just
 * created it or it already existed).
 *
 * FAILURE SIMULATION
 * ------------------
 * DB_FAIL_RATE (0–1) makes maybeFail() throw with code SQLITE_BUSY,
 * mimicking a transient overload.  The retry logic in signals.js
 * handles this.
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

const dbPath = process.env.DATABASE_URL || './data/signals.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);

// WAL mode: better concurrent read/write throughput
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS signals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          TEXT    NOT NULL,
  type             TEXT    NOT NULL,
  payload          TEXT    NOT NULL,
  idempotency_key  TEXT    UNIQUE,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_created ON signals(user_id, created_at DESC);
`);

// ── Prepared statements ───────────────────────────────────────────────────────

const stmtInsert = db.prepare(
  'INSERT OR IGNORE INTO signals (user_id, type, payload, idempotency_key, created_at) VALUES (?,?,?,?,?)'
);
const stmtGetByIdemKey = db.prepare(
  `SELECT id, user_id as userId, type, payload,
          idempotency_key as idempotencyKey, created_at as createdAt
   FROM signals WHERE idempotency_key = ?`
);
const stmtList = db.prepare(
  `SELECT id, user_id as userId, type, payload,
          idempotency_key as idempotencyKey, created_at as createdAt
   FROM signals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`
);

// ── Failure simulation ────────────────────────────────────────────────────────

function maybeFail() {
  const rate = Number(process.env.DB_FAIL_RATE || 0);
  if (rate > 0 && Math.random() < rate) {
    const err = new Error('simulated_db_failure');
    err.code = 'SQLITE_BUSY';
    throw err;
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Atomically insert-or-ignore, then return the canonical row.
 * Safe against concurrent callers: the UNIQUE constraint + OR IGNORE
 * guarantees exactly one row per idempotency_key.
 *
 * @returns {{ row: object, created: boolean }}
 */
export function insertSignal(userId, type, payload, idemKey, nowMs) {
  maybeFail();

  if (idemKey) {
    // Atomic upsert: insert ignoring conflict, then fetch the winner.
    stmtInsert.run(userId, type, String(payload), idemKey, nowMs);
    const row = stmtGetByIdemKey.get(idemKey);
    const created = row.createdAt === nowMs;
    return { row, created };
  }

  // No idempotency key — plain insert, always new.
  const info = stmtInsert.run(userId, type, String(payload), null, nowMs);
  const row = {
    id: info.lastInsertRowid,
    userId,
    type,
    payload: String(payload),
    idempotencyKey: null,
    createdAt: nowMs,
  };
  return { row, created: true };
}

export function getByIdemKey(idemKey) {
  maybeFail();
  return stmtGetByIdemKey.get(idemKey);
}

export function listSignals(userId, limit) {
  maybeFail();
  return stmtList.all(userId, limit);
}
