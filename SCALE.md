# SCALE.md — 10k RPS Plan

## Data model / indexes

```sql
CREATE TABLE signals (
  id               BIGSERIAL PRIMARY KEY,
  user_id          TEXT    NOT NULL,
  type             TEXT    NOT NULL,
  payload          TEXT    NOT NULL,
  idempotency_key  TEXT    UNIQUE,          -- DB-enforced, no race possible
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Powers GET /v1/signals?userId= with index-only scan
CREATE INDEX idx_user_created ON signals (user_id, created_at DESC);
```

The `UNIQUE` constraint on `idempotency_key` lets us use:

```sql
INSERT INTO signals (...) VALUES (...)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING *;
```

This is atomic in Postgres — no check-then-insert race, no matter how many
pods run concurrently.

---

## Idempotency across instances

| Layer | Mechanism |
|---|---|
| DB | `INSERT ... ON CONFLICT DO NOTHING` + unique index |
| Cache (optional) | Redis `SET idem:{key} {id} EX 86400 NX` to skip DB on repeat hits |
| Retry safety | Because the insert is idempotent, retries never duplicate |

---

## Rate limiting across instances

Replace the in-process mutex + Map with a Redis Lua script (one round-trip,
atomic across all pods):

```lua
-- KEYS[1] = "rl:{userId}"
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 60) end
return n
```

Alternative: **Redis Cell** (`CL.THROTTLE`) — token bucket built into Redis,
one command, handles bursting and window expiry natively.

---

## Observability

- **Structured logs** — Fastify's built-in pino (already in use)
- **Metrics** — expose `/metrics` (Prometheus):
  - `signals_created_total`, `signals_idempotent_hits_total`
  - `rate_limit_rejected_total{userId}`
  - `db_errors_total{code}`, `db_retry_total`
  - request latency p50/p99
- **Alerts**:
  - p99 latency > 200 ms
  - 429 rate > 2% of requests
  - 503 rate > 0.1%
  - DB connection pool saturation > 80%
- **Tracing** — OpenTelemetry → Jaeger / Honeycomb for cross-service spans

---

## Failure modes

| Failure | Mitigation |
|---|---|
| Transient DB overload | Retry with exponential backoff + full jitter (up to 4 attempts) |
| DB node down | PgBouncer queues connections; circuit breaker opens after N failures; 503 returned |
| Redis down | Fall back to per-instance rate limit (slight over-admission) or fail-open |
| Pod crash mid-write | Idempotency key + unique constraint ensure no phantom duplicates on retry |
| Thundering herd on retry | Full jitter (sleep = random(0, min(cap, base×2^n))) spreads retries |

---

## 10k RPS design sketch

```
              ┌───────────────────────────────────┐
   clients ──▶│  Load balancer (nginx / ALB)      │
              └──────────────┬────────────────────┘
                             │ round-robin
              ┌──────────────▼────────────────────┐
              │  8–10 × Node/Fastify pods (2 vCPU) │  ~1k RPS each
              └──────────────┬────────────────────┘
                       │            │
              ┌─────────▼──┐  ┌─────▼──────────────┐
              │  Redis     │  │  PgBouncer          │
              │  (rate     │  │  (transaction mode, │
              │   limits + │  │   100 server conns) │
              │   idem      │  └──────┬─────────────┘
              │   cache)   │         │
              └────────────┘  ┌──────▼──────────────┐
                              │  PostgreSQL primary  │
                              │  + 1–2 read replicas │
                              └─────────────────────┘
```

**Rough numbers:**
- 10k RPS × ~5 ms avg DB time = ~50 concurrent DB queries
- PgBouncer keeps Postgres connections at ≤ 100 regardless of pod count
- Redis handles 100k+ ops/sec single node; Cluster for HA

**Cost ballpark (AWS us-east-1):**
- 10× c6g.large pods: ~$140/mo
- RDS PostgreSQL db.r6g.large: ~$180/mo
- ElastiCache Redis cache.r6g.large: ~$120/mo
- ALB + PgBouncer: ~$30/mo
- **Total ≈ $470/mo** for 10k RPS sustained

**Async path (optional, for write spikes):**
POST → validate + rate check (sync) → enqueue to SQS/Kafka → 202 Accepted
Consumer batch-writes to Postgres. Decouples ingestion from DB latency.
