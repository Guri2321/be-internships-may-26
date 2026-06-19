# Signals Challenge (Node.js + Fastify)

Build a minimal production-leaning service that can **handle load**, **rate limit**, and **avoid duplicates** via idempotency.

## Quick Start

```bash
cp .env.example .env
npm install
npm run dev       # starts on :8080
npm test          # runs all tests
```

## Endpoints

### `POST /v1/signals`
**Headers:** `X-API-Key` (required), `Idempotency-Key` (optional)
**Body:** `{ "userId": "string", "type": "string", "payload": "string" }`

| Status | Meaning |
|---|---|
| 201 | Signal created |
| 200 | Idempotency key matched — original signal returned |
| 400 | Missing/invalid body |
| 401 | Missing/wrong API key |
| 429 | Rate limit exceeded (`X-RateLimit-Remaining`, `X-RateLimit-Reset` headers set) |
| 503 | DB unavailable after retries |

### `GET /v1/signals?userId=...&limit=...`
Returns `{ items: [...] }` newest first, max 100 results.

### `GET /healthz`
Returns `{ ok: true }`.

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `API_KEY` | `change-me` | Required `X-API-Key` value |
| `PORT` | `8080` | Server port |
| `DATABASE_URL` | `./data/signals.db` | SQLite file path |
| `RATE_LIMIT_PER_MIN` | `5` | Max signals per userId per minute |
| `DB_FAIL_RATE` | `0` | 0–1 probability of simulated transient DB failure |

---

## Implementation Notes

### Rate Limiter (`src/rateLimit.js`)
Sliding-window counter per `userId` with a **per-key async mutex**.

The mutex serializes the read-modify-write on the bucket so two concurrent
requests for the same userId can never both pass as "the 5th allowed request".

**Multi-instance:** swap the in-memory Map for a Redis `INCR + EXPIRE` Lua
script — atomic across all pods, O(1) per request.

### Idempotency (`src/db.js`)
`INSERT OR IGNORE INTO signals ... WHERE idempotency_key = ?` + `SELECT` after.

The SQLite `UNIQUE` constraint is the authority — no application-level race
possible. In Postgres this becomes `INSERT ... ON CONFLICT DO NOTHING RETURNING *`.

### Retry / Backoff (`src/signals.js`)
All DB calls use `withRetry()`:
- Up to **4 attempts**
- **Exponential backoff + full jitter**: `sleep = random(0, min(2000ms, 50ms × 2^attempt))`
- Only retries `SQLITE_BUSY` / `SQLITE_LOCKED` (transient codes)
- Safe to retry because `INSERT OR IGNORE` is idempotent

### Scale Plan
See [`SCALE.md`](./SCALE.md) — covers Postgres unique constraints, Redis rate
limiting, PgBouncer, horizontal pod scaling, failure modes, and a cost ballpark
for 10k RPS.
