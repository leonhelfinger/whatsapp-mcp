import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createServerApp } from '../src/server.js';
import { closeDatabase, getDatabase } from '../src/db/index.js';
import { ensureDirectories } from '../src/config.js';

const PASSWORD = 'correct-horse-battery-staple';

function cookiePair(setCookie: string | null): string {
  return (setCookie || '').split(';')[0].trim();
}

describe('CRM first-run password setup in the browser', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  const originalEnv: Record<string, string | undefined> = {};

  async function listen(): Promise<Server> {
    const next = createServerApp().listen(0, '127.0.0.1');
    await once(next, 'listening');
    base = `http://127.0.0.1:${(next.address() as AddressInfo).port}`;
    process.env.PUBLIC_URL = base;
    return next;
  }

  async function close(next: Server): Promise<void> {
    await new Promise<void>((resolve) => next.close(() => resolve()));
  }

  before(async () => {
    for (const key of ['STORAGE_DIR', 'CRM_PASSWORD', 'API_KEY', 'CRM_SESSION_TTL_MS', 'PUBLIC_URL', 'RATE_LIMIT_RPM']) {
      originalEnv[key] = process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-crm-setup-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.RATE_LIMIT_RPM = '0';
    delete process.env.CRM_PASSWORD;
    delete process.env.API_KEY;
    delete process.env.CRM_SESSION_TTL_MS;
    closeDatabase();
    ensureDirectories();
    getDatabase();
    server = await listen();
  });

  after(async () => {
    await close(server);
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('offers first-run setup while no env credential or stored password exists', async () => {
    const session = await fetch(`${base}/api/auth/session`);
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), {
      auth_required: false,
      authenticated: false,
      setup_required: true,
    });

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(login.status, 400);
    assert.equal(((await login.json()) as { error: string }).error, 'Browser authentication is not configured.');
  });

  it('validates length and confirmation, then creates the password and session', async () => {
    const short = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'short', confirm: 'short' }),
    });
    assert.equal(short.status, 400);
    assert.match(((await short.json()) as { error: string }).error, /at least 8/);

    const mismatch = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD, confirm: 'something-else' }),
    });
    assert.equal(mismatch.status, 400);
    assert.equal(((await mismatch.json()) as { error: string }).error, 'Passwords do not match.');

    const setup = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD, confirm: PASSWORD }),
    });
    assert.equal(setup.status, 200);
    const cookie = setup.headers.get('set-cookie') || '';
    assert.ok(cookie.includes('wa_crm_session='));
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(cookie.includes('SameSite=Lax'));
    const setupBody = (await setup.json()) as { authenticated: boolean; auth_required: boolean; setup_complete: boolean };
    assert.equal(setupBody.authenticated, true);
    assert.equal(setupBody.auth_required, true);
    assert.equal(setupBody.setup_complete, true);

    const cookieHeader = { cookie: cookiePair(cookie) };
    const session = await fetch(`${base}/api/auth/session`, { headers: cookieHeader });
    assert.deepEqual(await session.json(), { auth_required: true, authenticated: true });

    const without = await fetch(`${base}/api/profiles`);
    assert.equal(without.status, 401);
    await without.arrayBuffer();
    const withCookie = await fetch(`${base}/api/profiles`, { headers: cookieHeader });
    assert.equal(withCookie.status, 200);

    const again = await fetch(`${base}/api/auth/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'another-password' }),
    });
    assert.equal(again.status, 409);
    assert.match(((await again.json()) as { error: string }).error, /already configured/);
  });

  it('survives a server restart and accepts the stored password at login', async () => {
    const oldCookieResponse = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(oldCookieResponse.status, 200);
    const oldCookie = cookiePair(oldCookieResponse.headers.get('set-cookie'));

    await close(server);
    server = await listen();

    const anonymous = await fetch(`${base}/api/auth/session`);
    assert.deepEqual(await anonymous.json(), { auth_required: true, authenticated: false });

    // The session secret is derived from the stored password, so an existing
    // cookie remains valid across a plain service restart.
    const oldSession = await fetch(`${base}/api/auth/session`, { headers: { cookie: oldCookie } });
    assert.deepEqual(await oldSession.json(), { auth_required: true, authenticated: true });

    const wrong = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(wrong.status, 401);

    const good = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(good.status, 200);
    assert.equal(((await good.json()) as { authenticated: boolean }).authenticated, true);
  });

  it('lets an operator rotate the password with CRM_PASSWORD, invalidating old cookies', async () => {
    const originalStored = PASSWORD;
    process.env.CRM_PASSWORD = 'operator-env-secret';
    try {
      const oldCookieResponse = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: originalStored }),
      });
      assert.equal(oldCookieResponse.status, 401);
      await oldCookieResponse.arrayBuffer();

      const envCookie = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'operator-env-secret' }),
      });
      assert.equal(envCookie.status, 200);
      const envCookieHeader = cookiePair(envCookie.headers.get('set-cookie'));
      await envCookie.arrayBuffer();

      delete process.env.CRM_PASSWORD;
      const oldEnvSession = await fetch(`${base}/api/auth/session`, { headers: { cookie: envCookieHeader } });
      assert.deepEqual(await oldEnvSession.json(), { auth_required: true, authenticated: false });
    } finally {
      if (originalEnv.CRM_PASSWORD === undefined) delete process.env.CRM_PASSWORD;
      else process.env.CRM_PASSWORD = originalEnv.CRM_PASSWORD;
    }
  });
});
