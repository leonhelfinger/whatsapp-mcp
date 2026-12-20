import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  getCorsOrigin,
  getMcpSessionTtlMs,
  getPort,
  getStorageDir,
  ensureDirectories,
  resolvePaths,
} from '../src/config.js';
import { closeDatabase, saveMessage } from '../src/db/index.js';
import { sweepIdleSessions } from '../src/mcp/session-expiry.js';
import { maskSessionId, redactUrl } from '../src/middleware/redact.js';
import { APP_VERSION } from '../src/version.js';
import { logger } from '../src/logger.js';
import { createServerApp } from '../src/server.js';

async function listenApp(app: ReturnType<typeof createServerApp>): Promise<{
  server: Server;
  base: string;
}> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe('request log redaction helpers', () => {
  it('redacts api_key and other credential-bearing query values', () => {
    assert.equal(
      redactUrl('/health?api_key=top-secret&x=1'),
      '/health?api_key=[redacted]&x=1'
    );
    assert.equal(
      redactUrl('/health?API_KEY=one&token=two&foo=bar&sessionId=three'),
      '/health?API_KEY=[redacted]&token=[redacted]&foo=bar&sessionId=[redacted]'
    );
    assert.equal(redactUrl('/health?api%5Fkey=encoded-secret'), '/health?api%5Fkey=[redacted]');
  });

  it('leaves ordinary URLs untouched and keeps a fragment', () => {
    assert.equal(redactUrl('/health'), '/health');
    assert.equal(redactUrl('/health?foo=bar'), '/health?foo=bar');
    assert.equal(redactUrl('/health?api_key=abc#frag'), '/health?api_key=[redacted]#frag');
  });

  it('shortens session ids for correlation without logging the full capability', () => {
    assert.equal(maskSessionId('abcdef12-3456-7890'), 'abcdef12…');
    assert.equal(maskSessionId('none'), 'none');
    assert.equal(maskSessionId(undefined), 'none');
  });
});

describe('config hardening helpers', () => {
  it('parses CORS_ORIGIN into a list, wildcard, or disabled', () => {
    const previous = process.env.CORS_ORIGIN;
    try {
      delete process.env.CORS_ORIGIN;
      assert.equal(getCorsOrigin(), false);
      process.env.CORS_ORIGIN = 'https://a.example, https://b.example';
      assert.deepEqual(getCorsOrigin(), ['https://a.example', 'https://b.example']);
      process.env.CORS_ORIGIN = '*';
      assert.equal(getCorsOrigin(), '*');
    } finally {
      if (previous === undefined) delete process.env.CORS_ORIGIN;
      else process.env.CORS_ORIGIN = previous;
    }
  });

  it('falls back to ./data rather than a personal host path', () => {
    const previous = process.env.STORAGE_DIR;
    try {
      delete process.env.STORAGE_DIR;
      assert.equal(getStorageDir(), path.resolve(process.cwd(), 'data'));
    } finally {
      if (previous === undefined) delete process.env.STORAGE_DIR;
      else process.env.STORAGE_DIR = previous;
    }
  });

  it('validates PORT and MCP_SESSION_TTL_MS instead of passing NaN through', () => {
    const prevPort = process.env.PORT;
    const prevTtl = process.env.MCP_SESSION_TTL_MS;
    try {
      process.env.PORT = 'not-a-port';
      assert.equal(getPort(), 8080);
      process.env.PORT = '0';
      assert.equal(getPort(), 0);
      delete process.env.MCP_SESSION_TTL_MS;
      assert.equal(getMcpSessionTtlMs(), 30 * 60 * 1000);
      process.env.MCP_SESSION_TTL_MS = '500';
      assert.equal(getMcpSessionTtlMs(), 30 * 60 * 1000);
      process.env.MCP_SESSION_TTL_MS = '60000';
      assert.equal(getMcpSessionTtlMs(), 60000);
    } finally {
      if (prevPort === undefined) delete process.env.PORT;
      else process.env.PORT = prevPort;
      if (prevTtl === undefined) delete process.env.MCP_SESSION_TTL_MS;
      else process.env.MCP_SESSION_TTL_MS = prevTtl;
    }
  });

  it('uses the package.json version as the single source of truth', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
    ) as { version: string };
    assert.equal(APP_VERSION, pkg.version);
  });
});

describe('idle session expiry', () => {
  it('removes only sessions older than the TTL and closes them', () => {
    const closed: string[] = [];
    const sessions = new Map([
      ['old', { lastActivityAt: 1_000 }],
      ['fresh', { lastActivityAt: 9_500 }],
    ]);

    const expired = sweepIdleSessions(sessions, 5_000, (session) => {
      closed.push(session.lastActivityAt.toString());
    }, 10_000);

    assert.deepEqual(expired, ['old']);
    assert.equal(sessions.has('old'), false);
    assert.equal(sessions.has('fresh'), true);
    assert.deepEqual(closed, ['1000']);
  });

  it('keeps sweeping when a transport close rejects', async () => {
    const sessions = new Map([['old', { lastActivityAt: 1 }]]);
    const expired = sweepIdleSessions(sessions, 5_000, () => Promise.reject(new Error('boom')), 10_000);
    assert.deepEqual(expired, ['old']);
    await new Promise((resolve) => setImmediate(resolve));
  });
});

describe('server HTTP hardening', () => {
  let tmpDir: string;
  let server: Server;
  let base: string;
  const extraServers: Server[] = [];

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-mcp-hardening-'));
    process.env.STORAGE_DIR = tmpDir;
    delete process.env.CORS_ORIGIN;
    delete process.env.STATIC_SITE_DIR;
    closeDatabase();
    ensureDirectories();
    const started = await listenApp(createServerApp());
    server = started.server;
    base = started.base;
  });

  after(async () => {
    await closeServer(server);
    for (const extra of extraServers) await closeServer(extra);
    closeDatabase();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    delete process.env.STORAGE_DIR;
    delete process.env.CORS_ORIGIN;
    delete process.env.STATIC_SITE_DIR;
  });

  it('redacts api_key and shortens session values in the request log', async () => {
    const entries: Array<Record<string, unknown>> = [];
    const mutableLogger = logger as unknown as {
      info: (...args: unknown[]) => void;
    };
    const originalInfo = mutableLogger.info;
    mutableLogger.info = (first: unknown, ...rest: unknown[]) => {
      entries.push({ ...(first as Record<string, unknown>), msg: rest.join(' ') });
    };
    try {
      const response = await fetch(`${base}/health?api_key=very-secret-key&probe=1`, {
        headers: { 'mcp-session-id': '12345678-aaaa-bbbb-cccc-1234567890ab' },
      });
      await response.arrayBuffer();
    } finally {
      mutableLogger.info = originalInfo;
    }

    const logged = JSON.stringify(entries);
    assert.ok(logged.includes('api_key=[redacted]'));
    assert.ok(logged.includes('probe=1'));
    assert.ok(!logged.includes('very-secret-key'));
    assert.ok(logged.includes('12345678…'));
    assert.ok(!logged.includes('aaaa-bbbb-cccc'));
  });

  it('does not send CORS headers by default and honours CORS_ORIGIN when set', async () => {
    const byDefault = await fetch(`${base}/health`, {
      headers: { origin: 'https://untrusted.example' },
    });
    assert.equal(byDefault.headers.get('access-control-allow-origin'), null);

    process.env.CORS_ORIGIN = 'https://trusted.example, https://other.example';
    try {
      const restricted = await listenApp(createServerApp());
      extraServers.push(restricted.server);

      const allowed = await fetch(`${restricted.base}/health`, {
        headers: { origin: 'https://trusted.example' },
      });
      assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://trusted.example');

      const blocked = await fetch(`${restricted.base}/health`, {
        headers: { origin: 'https://untrusted.example' },
      });
      assert.equal(blocked.headers.get('access-control-allow-origin'), null);
    } finally {
      delete process.env.CORS_ORIGIN;
    }
  });

  it('serves decrypted media with private, no-store caching', async () => {
    const mediaDir = resolvePaths().mediaDir;
    fs.writeFileSync(path.join(mediaDir, 'media-cache-test.jpg'), Buffer.from([1, 2, 3, 4]));
    saveMessage({
      id: 'media-cache-test',
      account_id: 'default',
      chat_jid: '15550001111@s.whatsapp.net',
      sender_jid: '15550001111@s.whatsapp.net',
      sender_name: 'Test Contact',
      phone_number: '15550001111',
      text: '[Image (100x50)]',
      timestamp: Date.now(),
      from_me: 0,
      is_read: 0,
      raw_json: JSON.stringify({
        key: { remoteJid: '15550001111@s.whatsapp.net', fromMe: false, id: 'media-cache-test' },
        message: { imageMessage: { mimetype: 'image/jpeg', fileLength: 4, width: 100, height: 50 } },
      }),
    });

    const response = await fetch(`${base}/media/media-cache-test`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('content-type'), 'image/jpeg');
    await response.arrayBuffer();
  });

  it('serves cached contact avatars with private, no-store caching', async () => {
    const avatarsDir = path.join(resolvePaths().mediaDir, 'avatars');
    fs.mkdirSync(avatarsDir, { recursive: true });
    const jid = '15550001111@s.whatsapp.net';
    fs.writeFileSync(path.join(avatarsDir, '15550001111_s.whatsapp.net.jpg'), Buffer.from([1, 2, 3]));

    const response = await fetch(
      `${base}/api/profiles/${encodeURIComponent(jid)}/avatar?account_id=default`
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    await response.arrayBuffer();
  });

  it('reports the package version on /health', async () => {
    const response = await fetch(`${base}/health`);
    const body = (await response.json()) as { version: string };
    assert.equal(body.version, APP_VERSION);
  });

  it('only serves a root static site when STATIC_SITE_DIR is set', async () => {
    const withoutSite = await fetch(`${base}/`, { headers: { accept: 'text/html' } });
    assert.match(withoutSite.headers.get('content-type') || '', /application\/json/);
    await withoutSite.arrayBuffer();

    const siteDir = path.join(tmpDir, 'external-site');
    fs.mkdirSync(path.join(siteDir, 'en'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>external site</title>');
    fs.writeFileSync(path.join(siteDir, 'en', 'index.html'), '<!doctype html><title>external locale</title>');
    process.env.STATIC_SITE_DIR = siteDir;
    try {
      const withSite = await listenApp(createServerApp());
      extraServers.push(withSite.server);
      const response = await fetch(`${withSite.base}/`, { headers: { accept: 'text/html' } });
      assert.match(response.headers.get('content-type') || '', /text\/html/);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=0, no-transform');
      assert.match(await response.text(), /external site/);

      const localeResponse = await fetch(`${withSite.base}/en/`, { headers: { accept: 'text/html' } });
      assert.equal(localeResponse.status, 200);
      assert.equal(localeResponse.headers.get('cache-control'), 'public, max-age=0, no-transform');
      await localeResponse.arrayBuffer();
    } finally {
      delete process.env.STATIC_SITE_DIR;
    }
  });

  it('serves static-site media before the authenticated message media route', async () => {
    const siteDir = path.join(tmpDir, 'external-site-with-media');
    fs.mkdirSync(path.join(siteDir, 'media'), { recursive: true });
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>site with media</title>');
    fs.writeFileSync(path.join(siteDir, 'media', 'hero.webp'), Buffer.from('hero-image-bytes'));

    const previousCrmPassword = process.env.CRM_PASSWORD;
    process.env.STATIC_SITE_DIR = siteDir;
    process.env.CRM_PASSWORD = 'test-crm-password';
    try {
      const withSite = await listenApp(createServerApp());
      extraServers.push(withSite.server);

      const landingMedia = await fetch(`${withSite.base}/media/hero.webp`);
      assert.equal(landingMedia.status, 200);
      assert.deepEqual(Buffer.from(await landingMedia.arrayBuffer()), Buffer.from('hero-image-bytes'));

      const unknownMedia = await fetch(`${withSite.base}/media/not-in-site`);
      assert.equal(unknownMedia.status, 401);
      await unknownMedia.arrayBuffer();
    } finally {
      if (previousCrmPassword === undefined) delete process.env.CRM_PASSWORD;
      else process.env.CRM_PASSWORD = previousCrmPassword;
      delete process.env.STATIC_SITE_DIR;
    }
  });

  it('does not expose the Express x-powered-by header', async () => {
    const response = await fetch(`${base}/health`);
    assert.equal(response.headers.get('x-powered-by'), null);
    await response.arrayBuffer();
  });

  it('expires an idle Streamable HTTP session after the configured TTL', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );

    process.env.MCP_SESSION_TTL_MS = '1000';
    try {
      const withTtl = await listenApp(createServerApp());
      extraServers.push(withTtl.server);

      const client = new Client({ name: 'ttl-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${withTtl.base}/mcp`)));
      await client.listTools();

      const liveHealth = (await (await fetch(`${withTtl.base}/health`)).json()) as {
        active_streamable_sessions: number;
      };
      assert.ok(liveHealth.active_streamable_sessions >= 1);

      // Close the client transport without a DELETE so only the server-side
      // idle sweep can remove the session. (An open client keeps reconnecting
      // its SSE stream, which counts as activity.)
      await client.close();
      await new Promise((resolve) => setTimeout(resolve, 3200));

      const expiredHealth = (await (await fetch(`${withTtl.base}/health`)).json()) as {
        active_streamable_sessions: number;
      };
      assert.equal(expiredHealth.active_streamable_sessions, 0);
    } finally {
      delete process.env.MCP_SESSION_TTL_MS;
    }
  });
});
