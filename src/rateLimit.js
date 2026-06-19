/**
 * src/rateLimit.js
 *
 * Sliding-window rate limiter, concurrency-safe for a single Node process.
 *
 * HOW THE MUTEX WORKS
 * -------------------
 * JavaScript is single-threaded, but async functions yield at every `await`.
 * Without a lock, two concurrent requests for the same userId can both read
 * cnt=4, both increment to 5, and both pass — giving 6 allowed requests
 * instead of 5.
 *
 * We solve it with a per-userId promise chain (a "mutex"):
 *   - Each caller appends to the chain and only runs after the previous one
 *     resolves.
 *   - The read-modify-write of `buckets` is synchronous inside the lock, so
 *     it can never interleave with another caller.
 *
 * MULTI-INSTANCE (production)
 * ---------------------------
 * Replace the in-memory `buckets` Map with a single Redis INCR + EXPIRE Lua
 * script. That is atomic across every pod with no mutex needed:
 *
 *   local n = redis.call('INCR', KEYS[1])
 *   if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
 *   return n
 */

const RATE = Number(process.env.RATE_LIMIT_PER_MIN || 5);
const WINDOW_MS = 60_000;
const buckets = new Map();   // userId -> { ts, cnt }
const mutexes = new Map();   // userId -> Promise (tail of the chain)

function withMutex(userId, fn) {
  const prev = mutexes.get(userId) ?? Promise.resolve();
  let release;
  const current = new Promise((res) => { release = res; });
  mutexes.set(userId, current);

  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (mutexes.get(userId) === current) mutexes.delete(userId);
    }
  });
}

/**
 * @param {string} userId
 * @param {number} [nowMs]
 * @returns {Promise<{ ok: boolean, remaining: number, resetMs: number }>}
 */
export function checkAndConsume(userId, nowMs = Date.now()) {
  return withMutex(userId, () => {
    const wStart = nowMs - WINDOW_MS;
    let ent = buckets.get(userId);

    if (!ent || ent.ts < wStart) {
      ent = { ts: nowMs, cnt: 0 };
    }

    const resetMs = ent.ts + WINDOW_MS;

    if (ent.cnt >= RATE) {
      buckets.set(userId, ent);
      return { ok: false, remaining: 0, resetMs };
    }

    ent.cnt += 1;
    buckets.set(userId, ent);
    return { ok: true, remaining: RATE - ent.cnt, resetMs };
  });
}
