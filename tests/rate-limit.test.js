import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import http from 'node:http';

function postStatus(url, { headers = {}, body = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

test('rate limit: allow RATE_LIMIT_PER_MIN requests, then 429', async () => {
  const LIMIT = 5;
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9092', RATE_LIMIT_PER_MIN: String(LIMIT) },
    stdio: 'pipe',
  });
  await wait(400);

  const statuses = [];
  for (let i = 0; i < LIMIT + 1; i++) {
    const code = await postStatus('http://localhost:9092/v1/signals', {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'rl-user', type: 'note', payload: String(i) },
    });
    statuses.push(code);
  }
  proc.kill();

  const counts = statuses.reduce((a, c) => { a[c] = (a[c] || 0) + 1; return a; }, {});
  const successes = (counts[201] || 0) + (counts[200] || 0);
  assert.ok(successes >= LIMIT, `expected ${LIMIT} successes, got ${JSON.stringify(counts)}`);
  assert.ok(counts[429] >= 1, `expected at least one 429, got ${JSON.stringify(counts)}`);
});

test('rate limit: concurrent burst does not exceed limit', async () => {
  const LIMIT = 5;
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9093', RATE_LIMIT_PER_MIN: String(LIMIT) },
    stdio: 'pipe',
  });
  await wait(400);

  const reqs = Array.from({ length: LIMIT * 2 }, () =>
    postStatus('http://localhost:9093/v1/signals', {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'burst-user', type: 'note', payload: 'x' },
    })
  );
  const statuses = await Promise.all(reqs);
  proc.kill();

  const ok = statuses.filter((s) => s === 200 || s === 201).length;
  const rejected = statuses.filter((s) => s === 429).length;
  assert.equal(ok, LIMIT, `concurrent: expected exactly ${LIMIT} successes, got ${ok}`);
  assert.equal(rejected, LIMIT, `concurrent: expected exactly ${LIMIT} rejections, got ${rejected}`);
});

test('rate limit: independent per userId', async () => {
  const LIMIT = 5;
  const proc = spawn('node', ['src/server.js'], {
    env: { ...process.env, API_KEY: 'k', PORT: '9094', RATE_LIMIT_PER_MIN: String(LIMIT) },
    stdio: 'pipe',
  });
  await wait(400);

  for (let i = 0; i < LIMIT; i++) {
    await postStatus('http://localhost:9094/v1/signals', {
      headers: { 'x-api-key': 'k' },
      body: { userId: 'userA', type: 'n', payload: String(i) },
    });
  }

  const code = await postStatus('http://localhost:9094/v1/signals', {
    headers: { 'x-api-key': 'k' },
    body: { userId: 'userB', type: 'n', payload: '0' },
  });
  proc.kill();

  assert.ok(code === 200 || code === 201, `userB should succeed, got ${code}`);
});
