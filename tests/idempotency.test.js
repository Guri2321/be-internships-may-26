import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

const PORT = '9091';
const BASE = `http://localhost:${PORT}`;

function postJson(url, { headers = {}, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      let chunks = '';
      res.on('data', (d) => { chunks += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(chunks || '{}') }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('idempotency: same key returns same resource (serial)', async () => {
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT },
    stdio: 'pipe',
  });
  await wait(400);

  const idem = 'idem-serial-001';
  const payload = { userId: 'u1', type: 'note', payload: 'hello' };

  const a = await postJson(`${BASE}/v1/signals`, {
    headers: { 'x-api-key': 'k', 'idempotency-key': idem },
    body: payload,
  });
  const b = await postJson(`${BASE}/v1/signals`, {
    headers: { 'x-api-key': 'k', 'idempotency-key': idem },
    body: payload,
  });

  proc.kill();

  assert.equal(a.body.id, b.body.id, 'id must match');
  assert.equal(a.body.idempotencyKey, idem);
  assert.equal(b.body.idempotencyKey, idem);
  assert.equal(a.status, 201, 'first request should be 201');
  assert.equal(b.status, 200, 'repeat request should be 200');
});

test('idempotency: concurrent requests with same key create exactly one record', async () => {
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9095' },
    stdio: 'pipe',
  });
  await wait(400);

  const idem = 'idem-concurrent-001';
  const payload = { userId: 'u2', type: 'click', payload: 'data' };

  const requests = Array.from({ length: 10 }, () =>
    postJson('http://localhost:9095/v1/signals', {
      headers: { 'x-api-key': 'k', 'idempotency-key': idem },
      body: payload,
    })
  );
  const results = await Promise.all(requests);
  proc.kill();

  const successful = results.filter((r) => r.status === 200 || r.status === 201);
  const ids = new Set(successful.map((r) => r.body.id));

  assert.equal(ids.size, 1, `all successful responses must share one id; got ${[...ids]}`);
});

test('idempotency: no key creates distinct signals', async () => {
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9096', RATE_LIMIT_PER_MIN: '10' },
    stdio: 'pipe',
  });
  await wait(400);

  const payload = { userId: 'u3', type: 'view', payload: 'page' };

  const a = await postJson('http://localhost:9096/v1/signals', {
    headers: { 'x-api-key': 'k' },
    body: payload,
  });
  const b = await postJson('http://localhost:9096/v1/signals', {
    headers: { 'x-api-key': 'k' },
    body: payload,
  });
  proc.kill();

  assert.notEqual(a.body.id, b.body.id, 'without idempotency key, ids must differ');
});
