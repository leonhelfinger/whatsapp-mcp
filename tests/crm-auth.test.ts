import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  buildClearedCrmSessionCookie,
  buildCrmSessionCookie,
  constantTimeStringEqual,
  createCrmSessionToken,
  parseCookies,
  verifyCrmSessionToken,
  CRM_SESSION_COOKIE,
} from '../src/middleware/session.js';
import { createLoginAttemptLimiter } from '../src/middleware/login-attempts.js';
import { getCrmSessionTtlMs, ensureDirectories, resolvePaths } from '../src/config.js';
import { closeDatabase, getDatabase, saveMessage } from '../src/db/index.js';
import { createServerApp } from '../src/server.js';
import { renderQrSvg } from '../src/whatsapp/qr-svg.js';

const SECRET = 'correct-horse-battery-staple';
const API_KEY = 'crm-auth-test-api-key';
const PAIRING_PAYLOAD = '2@LOCAL-PAIRING-SECRET-TEST,1,3,abCdEf';

function cookiePair(setCookie: string | null): string {
  return (setCookie || '').split(';')[0].trim();
}

describe('CRM session token signing', () => {
  it('creates a token that verifies and carries iat/exp', () => {
    const now = 1_700_000_000_000;
    const token = createCrmSessionToken(SECRET, 60_000, now);
    const payload = verifyCrmSessionToken(token, SECRET, now + 59_999);
    assert.ok(payload);
    assert.equal(payload.v, 1);
    assert.equal(payload.iat, now);
    assert.equal(payload.exp, now + 60_000);
  });

  it('rejects tampered payloads, signatures, wrong secrets and malformed tokens', () => {
    const token = createCrmSessionToken(SECRET, 60_000, 1000);
    const [body, sig] = token.split('.');
    assert.equal(verifyCrmSessionToken(token, 'different-secret', 2000), null);
    const flipFirst = (value: string) => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);
    assert.equal(verifyCrmSessionToken(`${body}.${flipFirst(sig)}`, SECRET, 2000), null);
    assert.equal(verifyCrmSessionToken(`${flipFirst(body)}.${sig}`, SECRET, 2000), null);
    const tamperLast = (value: string) => value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A');
    assert.equal(verifyCrmSessionToken(`${body}.${tamperLast(sig)}`, SECRET, 2000), null);
    assert.equal(verifyCrmSessionToken('not-a-token', SECRET, 2000), null);
    assert.equal(verifyCrmSessionToken('', SECRET, 2000), null);
    assert.equal(verifyCrmSessionToken(null, SECRET, 2000), null);

    const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    decoded.exp = decoded.exp + 999_999;
    const forgedBody = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    assert.equal(verifyCrmSessionToken(`${forgedBody}.${sig}`, SECRET, 2000), null);
  });

  it('rejects expired tokens and accepts the instant before expiry', () => {
    const token = createCrmSessionToken(SECRET, 5_000, 10_000);
    assert.ok(verifyCrmSessionToken(token, SECRET, 14_999));
    assert.equal(verifyCrmSessionToken(token, SECRET, 15_000), null);
    assert.equal(verifyCrmSessionToken(token, SECRET, 15_001), null);
  });

  it('builds HttpOnly SameSite=Lax cookies with Max-Age and optional Secure', () => {
    const plain = buildCrmSessionCookie('abc.def', 604800, false);
    assert.equal(
      plain,
      'wa_crm_session=abc.def; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800'
    );
    const secure = buildCrmSessionCookie('abc.def', 604800, true);
    assert.ok(secure.endsWith('; Secure'));
    assert.ok(secure.includes('HttpOnly'));
    assert.ok(secure.includes('SameSite=Lax'));
    assert.ok(secure.includes('Path=/'));
    assert.ok(secure.includes('Max-Age=604800'));
    assert.equal(buildClearedCrmSessionCookie(false).includes('Max-Age=0'), true);
    assert.ok(buildClearedCrmSessionCookie(true).endsWith('; Secure'));
  });

  it('parses cookies and does constant-time string equality', () => {
    assert.deepEqual(parseCookies(`a=1; ${CRM_SESSION_COOKIE}=${encodeURIComponent('abc.def')}`), {
      a: '1',
      [CRM_SESSION_COOKIE]: 'abc.def',
    });
    assert.equal(constantTimeStringEqual('same', 'same'), true);
    assert.equal(constantTimeStringEqual('same', 'diff'), false);
    assert.equal(constantTimeStringEqual('', 'x'), false);
  });

  it('defaults CRM session TTL to 7 days and honours the environment', () => {
    const previous = process.env.CRM_SESSION_TTL_MS;
    try {
      delete process.env.CRM_SESSION_TTL_MS;
      assert.equal(getCrmSessionTtlMs(), 604800000);
      process.env.CRM_SESSION_TTL_MS = '12345';
      assert.equal(getCrmSessionTtlMs(), 12345);
      process.env.CRM_SESSION_TTL_MS = 'nonsense';
      assert.equal(getCrmSessionTtlMs(), 604800000);
    } finally {
      if (previous === undefined) delete process.env.CRM_SESSION_TTL_MS;
      else process.env.CRM_SESSION_TTL_MS = previous;
    }
  });
});

describe('login attempt limiter', () => {
  it('locks an IP after five failures, reports Retry-After and expires after 15 minutes', () => {
    let now = 1_000_000;
    const limiter = createLoginAttemptLimiter({ maxFailures: 5, windowMs: 900_000, now: () => now });
    for (let i = 0; i < 4; i++) {
      const failed = limiter.recordFailure('203.0.113.9');
      assert.equal(failed.locked, false);
      assert.equal(failed.attemptsRemaining, 4 - i);
    }
    const fifth = limiter.recordFailure('203.0.113.9');
    assert.equal(fifth.failures, 5);
    assert.equal(fifth.attemptsRemaining, 0);

    const locked = limiter.check('203.0.113.9');
    assert.equal(locked.locked, true);
    assert.equal(locked.retryAfterSeconds, 900);
    assert.equal(limiter.check('203.0.113.10').locked, false);

    now += 899_999;
    assert.equal(limiter.check('203.0.113.9').locked, true);
    now += 1;
    assert.equal(limiter.check('203.0.113.9').locked, false);
  });

  it('resets the failure count on a successful login', () => {
    const limiter = createLoginAttemptLimiter({ maxFailures: 5, windowMs: 900_000 });
    limiter.recordFailure('ip');
    limiter.recordFailure('ip');
    limiter.reset('ip');
    assert.equal(limiter.check('ip').attemptsRemaining, 5);
  });
});

describe('CRM browser auth HTTP', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  const originalEnv: Record<string, string | undefined> = {};

  before(async () => {
    for (const key of [
      'STORAGE_DIR',
      'CRM_PASSWORD',
      'CRM_SESSION_TTL_MS',
      'API_KEY',
      'PUBLIC_URL',
      'RATE_LIMIT_RPM',
    ]) {
      originalEnv[key] = process.env[key];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-crm-auth-'));
    process.env.STORAGE_DIR = tmpDir;
    process.env.RATE_LIMIT_RPM = '0';
    process.env.CRM_PASSWORD = SECRET;
    process.env.API_KEY = API_KEY;
    delete process.env.CRM_SESSION_TTL_MS;
    closeDatabase();
    ensureDirectories();
    getDatabase();

    // Seed an image message whose cached media exists so /media can be tested.
    const cachedImagePath = path.join(resolvePaths().mediaDir, 'auth-media-test.jpg');
    fs.writeFileSync(cachedImagePath, Buffer.from([1, 2, 3, 4]));
    saveMessage({
      id: 'auth-media-test',
      account_id: 'default',
      chat_jid: '15550001111@s.whatsapp.net',
      sender_jid: '15550001111@s.whatsapp.net',
      sender_name: 'Test Contact',
      phone_number: '15550001111',
      text: '[Image]',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: '15550001111@s.whatsapp.net', fromMe: false, id: 'auth-media-test' },
        message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 4, width: 100, height: 50 } },
      }),
    });

    server = createServerApp({
      getCurrentQr: (accountId) => (accountId === 'default' ? PAIRING_PAYLOAD : null),
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.PUBLIC_URL = base;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function login(
    password: string,
    ip = '198.51.100.10',
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        ...headers,
      },
      body: JSON.stringify({ password }),
    });
  }

  async function loginCookie(ip = '198.51.100.10'): Promise<string> {
    const response = await login(SECRET, ip);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    return cookiePair(response.headers.get('set-cookie'));
  }

  it('reports session state without requiring auth for the session endpoint', async () => {
    const res = await fetch(`${base}/api/auth/session`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { auth_required: true, authenticated: false });

    const cookie = await loginCookie('198.51.100.11');
    const authed = await fetch(`${base}/api/auth/session`, { headers: { cookie } });
    assert.deepEqual(await authed.json(), { auth_required: true, authenticated: true });
  });

  it('rejects wrong passwords with 401 and logs in with the CRM password', async () => {
    const ip = '198.51.100.12';
    const bad = await login('wrong-password', ip);
    assert.equal(bad.status, 401);
    const badBody = (await bad.json()) as { attempts_remaining: number };
    assert.equal(badBody.attempts_remaining, 4);

    const good = await login(SECRET, ip);
    assert.equal(good.status, 200);
    const setCookie = good.headers.get('set-cookie') || '';
    assert.ok(setCookie.startsWith('wa_crm_session='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    assert.ok(setCookie.includes('Path=/'));
    assert.ok(setCookie.includes('Max-Age=604800'));
    assert.ok(!setCookie.includes('Secure'));
    const body = (await good.json()) as { authenticated: boolean; auth_required: boolean };
    assert.equal(body.authenticated, true);
    assert.equal(body.auth_required, true);

    const session = await fetch(`${base}/api/auth/session`, { headers: { cookie: cookiePair(setCookie) } });
    assert.equal(((await session.json()) as { authenticated: boolean }).authenticated, true);
  });

  it('adds Secure to the cookie for https PUBLIC_URL or x-forwarded-proto https', async () => {
    const viaHeader = await login(SECRET, '198.51.100.13', { 'x-forwarded-proto': 'https' });
    assert.equal(viaHeader.status, 200);
    const headerCookie = viaHeader.headers.get('set-cookie') || '';
    assert.ok(headerCookie.includes('; Secure'));
    await viaHeader.arrayBuffer();

    const previous = process.env.PUBLIC_URL;
    try {
      process.env.PUBLIC_URL = 'https://crm.example.test';
      const viaPublicUrl = await login(SECRET, '198.51.100.14');
      assert.equal(viaPublicUrl.status, 200);
      assert.ok((viaPublicUrl.headers.get('set-cookie') || '').includes('; Secure'));
      await viaPublicUrl.arrayBuffer();
    } finally {
      process.env.PUBLIC_URL = previous;
    }
  });

  it('locks an IP after five failed attempts with 429 + Retry-After, while other IPs remain usable', async () => {
    const ip = '203.0.113.77';
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await login('wrong-password', ip);
      assert.equal(res.status, 401, `attempt ${attempt + 1}`);
      await res.arrayBuffer();
    }

    const blocked = await login(SECRET, ip);
    assert.equal(blocked.status, 429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 900);
    const body = (await blocked.json()) as { retry_after_seconds: number };
    assert.equal(body.retry_after_seconds, retryAfter);

    const other = await login(SECRET, '203.0.113.78');
    assert.equal(other.status, 200);
    await other.arrayBuffer();
  });

  it('resets failures after a successful login', async () => {
    const ip = '203.0.113.79';
    const first = await login('wrong-password', ip);
    assert.equal(first.status, 401);
    await first.arrayBuffer();
    const second = await login('wrong-password', ip);
    assert.equal(second.status, 401);
    await second.arrayBuffer();
    const ok = await login(SECRET, ip);
    assert.equal(ok.status, 200);
    await ok.arrayBuffer();
    const afterSuccess = await login('wrong-password', ip);
    assert.equal(afterSuccess.status, 401);
    const body = (await afterSuccess.json()) as { attempts_remaining: number };
    assert.equal(body.attempts_remaining, 4);
  });

  it('protects /api/* and /media/* strictly with 401 until a cookie or API key is presented', async () => {
    for (const url of ['/api/profiles', '/api/accounts', '/media/auth-media-test']) {
      const res = await fetch(`${base}${url}`);
      assert.equal(res.status, 401, url);
      await res.arrayBuffer();
    }

    const cookie = await loginCookie('198.51.100.15');
    const profiles = await fetch(`${base}/api/profiles`, { headers: { cookie } });
    assert.equal(profiles.status, 200);
    await profiles.arrayBuffer();

    const accounts = await fetch(`${base}/api/accounts`, { headers: { cookie } });
    assert.equal(accounts.status, 200);
    const accountBody = (await accounts.json()) as {
      accounts: Array<Record<string, unknown>>;
    };
    assert.ok(accountBody.accounts.length >= 1);
    assert.equal('qrCode' in accountBody.accounts[0], false);

    const media = await fetch(`${base}/media/auth-media-test`, { headers: { cookie } });
    assert.equal(media.status, 200);
    assert.equal(media.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await media.arrayBuffer()), Buffer.from([1, 2, 3, 4]));

    const withApiKey = await fetch(`${base}/api/profiles`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    });
    assert.equal(withApiKey.status, 200);
    await withApiKey.arrayBuffer();
  });

  it('rejects tampered session cookies', async () => {
    const cookie = await loginCookie('198.51.100.16');
    const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
    const res = await fetch(`${base}/api/profiles`, { headers: { cookie: tampered } });
    assert.equal(res.status, 401);
    await res.arrayBuffer();
  });

  it('serves the /profiles shell publicly, but redirects unauthenticated /qr to the Auth Wall', async () => {
    const shell = await fetch(`${base}/profiles`);
    assert.equal(shell.status, 200);
    const html = await shell.text();
    assert.ok(html.toLowerCase().includes('<!doctype html'));
    assert.match(html, /\/profiles\/app\.js\?v=[a-f0-9]{12}/);
    assert.match(html, /\/profiles\/styles\.css\?v=[a-f0-9]{12}/);
    assert.match(shell.headers.get('cache-control') || '', /no-store/);

    const qr = await fetch(`${base}/qr`, { redirect: 'manual' });
    assert.equal(qr.status, 302);
    assert.equal(qr.headers.get('location'), '/profiles?next=/qr');
    await qr.arrayBuffer();

    const cookie = await loginCookie('198.51.100.17');
    const authedQr = await fetch(`${base}/qr`, { headers: { cookie } });
    assert.equal(authedQr.status, 200);
    const qrHtml = await authedQr.text();
    assert.ok(qrHtml.includes('WhatsApp MCP'));
    assert.ok(!qrHtml.includes('qrserver.com'));
  });

  it('serves pairing QR locally as SVG through the authenticated account endpoint', async () => {
    const unauthorized = await fetch(`${base}/api/accounts/default/qr.svg`);
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();

    const cookie = await loginCookie('198.51.100.18');
    const res = await fetch(`${base}/api/accounts/default/qr.svg`, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').startsWith('image/svg+xml'));
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const svg = await res.text();
    assert.ok(svg.startsWith('<svg'));
    assert.ok(svg.includes('viewBox='));
    assert.ok(svg.includes('aria-label="WhatsApp pairing QR code"'));

    const missing = await fetch(`${base}/api/accounts/unknown-account/qr.svg`, { headers: { cookie } });
    assert.equal(missing.status, 404);
    await missing.arrayBuffer();

    const different = renderQrSvg('another pairing payload', { pixelSize: 240 });
    assert.notEqual(different, svg);
    assert.ok(different.includes('width="240"'));
  });

  it('logs out by clearing the wa_crm_session cookie', async () => {
    const cookie = await loginCookie('198.51.100.19');
    const res = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.ok(setCookie.startsWith('wa_crm_session=;'));
    assert.ok(setCookie.includes('Max-Age=0'));
    assert.ok(setCookie.includes('HttpOnly'));
    await res.arrayBuffer();
  });

  it('has no third-party qrserver references in public/ and keeps local QR code only', () => {
    const publicDir = path.resolve(process.cwd(), 'public');
    const files = fs.readdirSync(publicDir).filter((name) => /\.(html|css|js)$/.test(name));
    assert.ok(files.length > 0);
    for (const name of files) {
      const content = fs.readFileSync(path.join(publicDir, name), 'utf8');
      assert.ok(!content.includes('qrserver.com'), `${name} references qrserver.com`);
    }
    const svg = renderQrSvg(PAIRING_PAYLOAD);
    assert.ok(!svg.includes('qrserver.com'));
  });
});
