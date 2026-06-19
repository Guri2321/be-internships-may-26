/**
 * src/signals.js
 *
 * Route handlers for POST /v1/signals and GET /v1/signals.
 *
 * RETRY / BACKOFF
 * ---------------
 * All DB calls are wrapped in withRetry(), which retries on SQLITE_BUSY
 * (the code maybeFail() uses).  We use exponential backoff with full jitter:
 *
 *   sleep = random(0, min(2000ms, 50ms × 2^attempt))
 *
 * Full jitter (vs fixed backoff) avoids thundering-herd when many requests
 * all fail at the same moment and retry simultaneously.
 *
 * Because insertSignal uses INSERT OR IGNORE, retrying is always safe —
 * a duplicate will never be created.
 */

import { insertSignal, listSignals } from './db.js';
import { checkAndConsume } from './rateLimit.js';

// ── Retry helpers ─────────────────────────────────────────────────────────────

const TRANSIENT_CODES = new Set(['SQLITE_BUSY', 'SQLITE_LOCKED', 'TRANSIENT']);
const BASE_MS  = 50;
const CAP_MS   = 2_000;
const MAX_TRIES = 4;

function isTransient(err) {
  return TRANSIENT_CODES.has(err?.code) || err?.message?.includes('simulated');
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function withRetry(fn) {
  let last;
  for (let i = 0; i < MAX_TRIES; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isTransient(err)) throw err;
      last = err;
      const ceiling = Math.min(CAP_MS, BASE_MS * 2 ** i);
      await sleep(Math.random() * ceiling);
    }
  }
  throw last;
}

// ── Handlers ──────────────────────────────────────────────────────────────────

export async function postSignal(req, reply) {
  const idem = req.headers['idempotency-key'] || null;
  const { userId, type, payload } = req.body || {};

  if (!userId || !type || typeof payload === 'undefined') {
    return reply.code(400).send({ error: 'invalid_body' });
  }

  // Rate limit — async-mutex-safe, per-userId
  const { ok, remaining, resetMs } = await checkAndConsume(userId);
  reply.header('X-RateLimit-Remaining', remaining);
  reply.header('X-RateLimit-Reset', Math.ceil(resetMs / 1000));

  if (!ok) {
    return reply.code(429).send({ error: 'rate_limited', remaining, resetMs });
  }

  try {
    const nowMs = Date.now();
    const { row, created } = await withRetry(() =>
      insertSignal(userId, type, payload, idem, nowMs)
    );
    return reply.code(created ? 201 : 200).send(row);
  } catch (err) {
    req.log.error({ err, ctx: 'insertSignal' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}

export async function getSignals(req, reply) {
  const { userId, limit = 20 } = req.query || {};
  if (!userId) return reply.code(400).send({ error: 'missing_userId' });
  const lim = Math.min(Number(limit) || 20, 100);

  try {
    const rows = await withRetry(() => listSignals(userId, lim));
    return { items: rows };
  } catch (err) {
    req.log.error({ err, ctx: 'listSignals' });
    return reply.code(503).send({ error: 'db_unavailable' });
  }
}
