import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { getRateLimitRpm } from '../src/config.js';
import { createRateLimiter } from '../src/middleware/rate-limit.js';
import { closeDatabase } from '../src/db/index.js';
import { createServerApp } from '../src/server.js';

interface FakeResponseState {
  status: number;
  headers: Map<string, string>;
  body: unknown;
}

function fakeContext(ip: string) {
  const state: FakeResponseState = { status: 200, headers: new Map(), body: undefined };
  const res = {
    setHeader(name: string, value: unknown) {
      state.headers.set(name.toLowerCase(), String(value));
      return res;
    },
    status(code: number) {
      state.status = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
  };
  const req = { ip, socket: { remoteAddress: ip } };
  return { req, res, state };
}

describe('rate limiter middleware', () => {
  it('allows the configured budget, then returns 429 with Retry-After', () => {
    let now = 1_000_000;
    const limiter = createRateLimiter({ rpm: 2, windowMs: 60_000, now: () => now });
    let nextCalls = 0;
    const next = () => {
      nextCalls += 1;
    };

    const allowed1 = fakeContext('1.1.1.1');
    limiter(allowed1.req as never, allowed1.res as never, next);
    const allowed2 = fakeContext('1.1.1.1');
    limiter(allowed2.req as never, allowed2.res as never, next);
    assert.equal(nextCalls, 2);

    const blockedContext = fakeContext('1.1.1.1');
    limiter(blockedContext.req as never, blockedContext.res as never, next);
    assert.equal(nextCalls, 2);
    assert.equal(blockedContext.state.status, 429);
    assert.equal(blockedContext.state.headers.get('retry-after'), '60');
    assert.deepEqual(blockedContext.state.body, {
      error: 'Too Many Requests',
      retry_after_seconds: 60,
    });

    now += 1_000;
    const stillBlocked = fakeContext('1.1.1.1');
    limiter(stillBlocked.req as never, stillBlocked.res as never, next);
    assert.equal(stillBlocked.state.headers.get('retry-after'), '59');

    now += 59_000;
    const reset = fakeContext('1.1.1.1');
    limiter(reset.req as never, reset.res as never, next);
    assert.equal(nextCalls, 3);
  });

  it('counts each IP independently', () => {
    const limiter = createRateLimiter({ rpm: 1, windowMs: 60_000, now: () => 5000 });
    let nextCalls = 0;
    const a1 = fakeContext('a');
    limiter(a1.req as never, a1.res as never, () => nextCalls++);
    const a2 = fakeContext('a');
    limiter(a2.req as never, a2.res as never, () => nextCalls++);
    const b1 = fakeContext('b');
    limiter(b1.req as never, b1.res as never, () => nextCalls++);
    assert.equal(nextCalls, 2);
  });

  it('is disabled when rpm is 0', () => {
    const limiter = createRateLimiter({ rpm: 0 });
    let nextCalls = 0;
    for (let i = 0; i < 50; i++) {
      const context = fakeContext('x');
      limiter(context.req as never, context.res as never, () => nextCalls++);
    }
    assert.equal(nextCalls, 50);
  });

  it('parses RATE_LIMIT_RPM with a default of 120', () => {
    const previous = process.env.RATE_LIMIT_RPM;
    try {
      delete process.env.RATE_LIMIT_RPM;
      assert.equal(getRateLimitRpm(), 120);
      process.env.RATE_LIMIT_RPM = '0';
      assert.equal(getRateLimitRpm(), 0);
      process.env.RATE_LIMIT_RPM = '45';
      assert.equal(getRateLimitRpm(), 45);
      process.env.RATE_LIMIT_RPM = 'nonsense';
      assert.equal(getRateLimitRpm(), 120);
    } finally {
      if (previous === undefined) delete process.env.RATE_LIMIT_RPM;
      else process.env.RATE_LIMIT_RPM = previous;
    }
  });
});

describe('rate limiter HTTP integration', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-rate-limit-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.RATE_LIMIT_RPM = '2';
    closeDatabase();

    const app = createServerApp();
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
    delete process.env.RATE_LIMIT_RPM;
  });

  it('returns 429 with Retry-After after the budget and leaves /health unthrottled', async () => {
    const first = await fetch(`${base}/api/accounts`);
    assert.equal(first.status, 200);
    await first.arrayBuffer();

    const second = await fetch(`${base}/api/accounts`);
    assert.equal(second.status, 200);
    await second.arrayBuffer();

    const third = await fetch(`${base}/api/accounts`);
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) >= 1);
    await third.arrayBuffer();

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    await health.arrayBuffer();
  });
});
