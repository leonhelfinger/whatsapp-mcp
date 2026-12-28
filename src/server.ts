import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  getApiKey,
  getCorsOrigin,
  getCrmPassword,
  getHost,
  getInboundSilenceAlertHours,
  getMcpSessionTtlMs,
  getPort,
  getPublicUrl,
  getRateLimitRpm,
  getStaticSiteDir,
  isDemoMode,
  isLocalPublicUrl,
  resolvePaths,
} from './config.js';
import {
  OPEN_AUTH,
  getConfiguredApiKeys,
  type AuthContext,
} from './api-keys.js';
import { logger } from './logger.js';
import { createWhatsAppMcpServer } from './mcp/index.js';
import { sweepIdleSessions } from './mcp/session-expiry.js';
import {
  createCrmAccessMiddleware,
  createScopedAuthMiddleware,
  resolveCrmAuth,
  resolveRequestAuth,
} from './middleware/auth.js';
import { isCrmAuthRequired } from './middleware/crm-credentials.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { maskSessionId, redactUrl } from './middleware/redact.js';
import { registerAccountRoutes, type AccountRouteOptions } from './routes/accounts.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerQrRoute } from './routes/qr.js';
import { registerInsightRoutes } from './routes/insights.js';
import { registerOutboundDraftRoutes } from './routes/outbound-drafts.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { registerSemanticRoutes } from './routes/semantic.js';
import { APP_VERSION } from './version.js';
import { getHealthDiagnostics } from './health.js';
import { countOutbox } from './outbound-outbox.js';
import { getQuietHoursStatus, serializeQuietHoursStatus } from './quiet-hours.js';
import { countDueReminders } from './reminders.js';
import { countOpenTasks, countOverdueTasks } from './tasks.js';
import { registerOutboxRoutes } from './routes/outbox.js';
import {
  downloadAndSaveMedia,
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
} from './whatsapp/index.js';

interface ActiveSSESession {
  transport: SSEServerTransport;
  server: ReturnType<typeof createWhatsAppMcpServer>;
  auth: AuthContext;
}

/** Content hash appended to non-fingerprinted CRM assets so a deploy busts browser/CDN caches. */
function publicAssetVersion(publicDir: string, fileName: string): string {
  try {
    return createHash('sha256').update(readFileSync(path.join(publicDir, fileName))).digest('hex').slice(0, 12);
  } catch {
    return '';
  }
}

function renderProfilesShell(publicDir: string): string {
  const html = readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const jsVersion = publicAssetVersion(publicDir, 'app.js');
  const cssVersion = publicAssetVersion(publicDir, 'styles.css');
  let versioned = html;
  if (jsVersion) versioned = versioned.replace('src="/profiles/app.js"', 'src="/profiles/app.js?v=' + jsVersion + '"');
  if (cssVersion) versioned = versioned.replace('href="/profiles/styles.css"', 'href="/profiles/styles.css?v=' + cssVersion + '"');
  if (isDemoMode()) {
    versioned = versioned.replace(
      '</head>',
      '<script>window.__DEMO_MODE__ = true;</script>\n</head>'
    );
  }
  return versioned;
}

interface ActiveStreamableSession {
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createWhatsAppMcpServer>;
  lastActivityAt: number;
  auth: AuthContext;
}

class SessionAuthMismatchError extends Error {
  constructor() {
    super('This MCP session was opened with a different API key.');
    this.name = 'SessionAuthMismatchError';
  }
}

function authFromResponse(res: express.Response): AuthContext {
  return (res.locals.auth as AuthContext | undefined) ?? OPEN_AUTH;
}

class AbsoluteSSEServerTransport extends SSEServerTransport {
  private _baseUrl: string;
  private _rawEndpoint: string;
  private _httpRes: express.Response;

  constructor(endpoint: string, res: express.Response, baseUrl: string) {
    super(endpoint, res);
    this._baseUrl = baseUrl;
    this._rawEndpoint = endpoint;
    this._httpRes = res;
  }

  async start(): Promise<void> {
    const existing = (this as unknown as { _sseResponse?: express.Response })._sseResponse;
    if (existing) {
      throw new Error('SSEServerTransport already started');
    }

    this._httpRes.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const cleanBase = this._baseUrl.replace(/\/+$/, '');
    const fullEndpoint = `${cleanBase}${this._rawEndpoint}?sessionId=${this.sessionId}`;
    this._httpRes.write(`event: endpoint\ndata: ${fullEndpoint}\n\n`);

    (this as unknown as { _sseResponse?: express.Response })._sseResponse = this._httpRes;
    this._httpRes.on('close', () => {
      (this as unknown as { _sseResponse?: express.Response })._sseResponse = undefined;
      this.onclose?.();
    });
  }
}

export interface CreateServerAppOptions {
  getCurrentQr?: AccountRouteOptions['getCurrentQr'];
}

export function createServerApp(options: CreateServerAppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  const apiKey = getApiKey();
  const authMiddleware = createScopedAuthMiddleware();

  if (!isCrmAuthRequired() && !isLocalPublicUrl()) {
    logger.warn(
      { public_url: getPublicUrl() },
      '[auth] SECURITY WARNING: PUBLIC_URL is not localhost but neither CRM_PASSWORD nor API_KEY is set. The browser CRM, API, and media are unprotected.'
    );
  }
  if (
    getConfiguredApiKeys().some((key) => key.source === 'env') &&
    !getCrmPassword() &&
    !apiKey
  ) {
    logger.warn(
      '[auth] API_KEYS is set without CRM_PASSWORD or API_KEY. MCP/API access uses scoped keys, but browser login at /profiles is disabled until CRM_PASSWORD is set.'
    );
  }

  const paths = resolvePaths();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(currentDir, '..', 'public');
  // A separate static site is not part of this repo. Only serve one when the
  // operator points STATIC_SITE_DIR at it explicitly.
  const siteDir = getStaticSiteDir();
  const siteIndex = siteDir ? path.join(siteDir, 'index.html') : null;

  app.use(
    cors({
      origin: getCorsOrigin(),
      methods: ['GET', 'POST', 'OPTIONS', 'HEAD', 'PUT', 'DELETE'],
      allowedHeaders: ['*'],
      exposedHeaders: ['*'],
    })
  );

  app.use((req, _res, next) => {
    const sess = req.headers['mcp-session-id'] || req.query.sessionId || 'none';
    logger.info(
      { method: req.method, url: redactUrl(req.url), session: maskSessionId(sess) },
      '[http] request'
    );
    next();
  });

  const rateLimitRpm = getRateLimitRpm();
  if (rateLimitRpm > 0) {
    app.use(
      ['/api', '/mcp', '/sse', '/messages', '/qr', '/media'],
      createRateLimiter({ rpm: rateLimitRpm })
    );
  }

  const sseSessions = new Map<string, ActiveSSESession>();
  const streamableSessions = new Map<string, ActiveStreamableSession>();
  const streamableSessionTtlMs = getMcpSessionTtlMs();
  const sessionSweepTimer = setInterval(
    () => {
      try {
        sweepIdleSessions(streamableSessions, streamableSessionTtlMs, (session) =>
          session.transport.close()
        );
      } catch (err) {
        logger.error({ err }, '[mcp-http] Idle session sweep failed');
      }
    },
    Math.max(1000, Math.min(60_000, Math.floor(streamableSessionTtlMs / 2)))
  );
  sessionSweepTimer.unref?.();

  const getOrCreateStreamableSession = async (
    req: express.Request,
    auth: AuthContext
  ): Promise<ActiveStreamableSession> => {
    const sessionId =
      (req.headers['mcp-session-id'] as string) || (req.query.sessionId as string);
    if (sessionId && streamableSessions.has(sessionId)) {
      const existing = streamableSessions.get(sessionId)!;
      if (existing.auth.label !== auth.label) {
        throw new SessionAuthMismatchError();
      }
      existing.lastActivityAt = Date.now();
      return existing;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    const server = createWhatsAppMcpServer({ auth });

    transport.onclose = () => {
      if (transport.sessionId) {
        streamableSessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
    return { transport, server, lastActivityAt: Date.now(), auth };
  };

  const handleStreamable = async (req: express.Request, res: express.Response) => {
    const auth = authFromResponse(res);
    try {
      const sessionId =
        (req.headers['mcp-session-id'] as string) || (req.query.sessionId as string);

      if (req.method === 'DELETE') {
        if (sessionId && streamableSessions.has(sessionId)) {
          const session = streamableSessions.get(sessionId)!;
          if (session.auth.label !== auth.label) {
            res.status(403).json({ error: new SessionAuthMismatchError().message });
            return;
          }
          try {
            await session.transport.handleRequest(req, res);
          } finally {
            streamableSessions.delete(sessionId);
          }
          return;
        }
        if (sessionId && sseSessions.has(sessionId)) {
          const sseSession = sseSessions.get(sessionId)!;
          if (sseSession.auth.label !== auth.label) {
            res.status(403).json({ error: new SessionAuthMismatchError().message });
            return;
          }
          try {
            await sseSession.transport.close();
          } finally {
            sseSessions.delete(sessionId);
          }
          res.status(200).json({ status: 'closed' });
          return;
        }
        res.status(200).json({ status: 'closed' });
        return;
      }

      const session = await getOrCreateStreamableSession(req, auth);

      if (req.method === 'POST') {
        req.headers.accept = 'application/json, text/event-stream';
        if (!req.headers['content-type']?.includes('application/json')) {
          req.headers['content-type'] = 'application/json';
        }
      } else if (req.method === 'GET') {
        if (!req.headers.accept || !req.headers.accept.includes('text/event-stream')) {
          req.headers.accept = 'text/event-stream';
        }
      }

      await session.transport.handleRequest(req, res);

      session.lastActivityAt = Date.now();
      if (session.transport.sessionId) {
        streamableSessions.set(session.transport.sessionId, session);
      }
    } catch (err: unknown) {
      if (err instanceof SessionAuthMismatchError) {
        if (!res.headersSent) {
          res.status(403).json({ error: err.message });
        }
        return;
      }
      logger.error({ err }, '[mcp-http] Error handling request');
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Streamable HTTP error',
        });
      }
    }
  };

  const handleSseConnection = async (req: express.Request, res: express.Response) => {
    const auth = authFromResponse(res);
    const forwardedProto = req.headers['x-forwarded-proto'];
    const forwardedHost = req.headers['x-forwarded-host'];
    const baseUrl =
      forwardedProto && forwardedHost
        ? `${forwardedProto}://${forwardedHost}`
        : process.env.PUBLIC_URL?.trim()
        ? getPublicUrl()
        : `${req.protocol}://${req.get('host') || `localhost:${getPort()}`}`;

    logger.info('[mcp-sse] New SSE stream');

    const transport = new AbsoluteSSEServerTransport('/messages', res, baseUrl);
    const server = createWhatsAppMcpServer({ auth });
    sseSessions.set(transport.sessionId, { transport, server, auth });

    res.on('close', () => {
      sseSessions.delete(transport.sessionId);
    });

    try {
      await server.connect(transport);
    } catch (err) {
      logger.error({ err }, '[mcp-sse] Error connecting server to transport');
      sseSessions.delete(transport.sessionId);
    }
  };

  // Public health endpoint (detailed telemetry only when unguarded or authorized)
  app.get(['/health', '/status'], (req, res) => {
    const accounts = listWhatsAppAccountStatuses();
    if (!resolveRequestAuth(req, apiKey)) {
      res.json({
        status: 'online',
        service: 'whatsapp-mcp',
        version: APP_VERSION,
        uptime_seconds: Math.floor(process.uptime()),
        accounts_connected: accounts.filter((account) => account.connected).length,
        accounts_total: accounts.length,
        accounts_awaiting_qr: accounts.filter(
          (account) => account.state === 'qr_ready' || Boolean(account.qrCode)
        ).length,
      });
      return;
    }

    const waStatus = getWhatsAppStatus();
    res.json({
      status: 'online',
      service: 'whatsapp-mcp',
      version: APP_VERSION,
      uptime_seconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      storage: {
        storage_dir: paths.storageDir,
        database_path: paths.dbPath,
      },
      whatsapp: {
        account_id: waStatus.accountId,
        label: waStatus.label,
        connected: waStatus.connected,
        state: waStatus.state,
        user_name: waStatus.userName,
        phone_number: waStatus.phoneNumber,
        user_jid: waStatus.userJid,
        has_pending_qr: Boolean(waStatus.qrCode),
      },
      accounts: accounts.map((a) => ({
        account_id: a.accountId,
        label: a.label,
        is_primary: a.isPrimary,
        connected: a.connected,
        state: a.state,
        user_name: a.userName,
        phone_number: a.phoneNumber,
        has_pending_qr: Boolean(a.qrCode),
      })),
      diagnostics: getHealthDiagnostics({
        storageDir: paths.storageDir,
        dbPath: paths.dbPath,
        accounts,
        inboundSilenceHours: getInboundSilenceAlertHours(),
      }),
      active_sse_sessions: sseSessions.size,
      active_streamable_sessions: streamableSessions.size,
      demo_mode: isDemoMode(),
      outbox: {
        pending: countOutbox('pending'),
        sending: countOutbox('sending'),
        failed: countOutbox('failed'),
        sent: countOutbox('sent'),
        cancelled: countOutbox('cancelled'),
      },
      reminders: {
        due: countDueReminders(),
      },
      tasks: {
        open: countOpenTasks(),
        overdue: countOverdueTasks(),
      },
      quiet_hours: serializeQuietHoursStatus(getQuietHoursStatus()),
    });
  });

  // Public browser-auth endpoints (session, login, logout) must be reachable
  // without a cookie so the Auth Wall can render.
  registerAuthRoutes(app);

  // A static site's public media (for example /media/hero.webp) must not
  // collide with message media at /media/:messageId. Serve only files that
  // exist under the site's media directory, then fall through to the
  // authenticated message media handler for everything else.
  if (siteDir && existsSync(siteDir)) {
    app.use('/media', express.static(path.join(siteDir, 'media')));
  }

  const crmAccess = createCrmAccessMiddleware(apiKey);
  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      limit: () => {
        const rpm = getRateLimitRpm();
        return rpm > 0 ? rpm : 100_000;
      },
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      validate: false,
      message: { error: 'Too Many Requests' },
    }),
    (req, res, next) => {
      if (isDemoMode()) {
        const method = (req.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          res.status(403).json({ error: 'Demo mode is read-only.' });
          return;
        }
      }
      crmAccess(req, res, next);
    }
  );
  app.use('/media', crmAccess);

  // Unauthenticated browser requests to /qr go back to the CRM Auth Wall.
  app.use('/qr', (req, res, next) => {
    if (isDemoMode()) {
      res.redirect(302, '/profiles');
      return;
    }
    if (!isCrmAuthRequired()) {
      next();
      return;
    }
    const auth = resolveCrmAuth(req, apiKey, 'admin');
    if (auth) {
      res.locals.auth = auth;
      next();
      return;
    }
    res.redirect(302, `/profiles?next=${req.originalUrl}`);
  });

  // MCP and transports keep their existing Bearer / X-API-Key protection.
  app.use(['/mcp', '/sse', '/messages'], authMiddleware);

  // The /profiles shell is intentionally public: the client-side Auth Wall
  // renders before any authenticated API or SSE request is opened.

  // Serve extracted CRM UI assets at /profiles
  app.get('/profiles', (_req, res) => {
    try {
      const html = renderProfilesShell(publicDir);
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.type('html').send(html);
    } catch {
      res.sendFile(path.join(publicDir, 'index.html'));
    }
  });
  app.use('/profiles', express.static(publicDir));

  app.get('/media/:messageId', async (req, res) => {
    const { messageId } = req.params;
    const accountId =
      typeof req.query.account_id === 'string'
        ? req.query.account_id
        : typeof req.query.account === 'string'
        ? req.query.account
        : undefined;
    const result = await downloadAndSaveMedia(messageId, accountId);
    if (!result.success || !result.filePath) {
      res.status(404).json({ error: result.error || 'Media not found or failed to decrypt' });
      return;
    }
    res.setHeader('Content-Type', result.mimetype || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(result.filePath);
  });

  registerQrRoute(app);
  registerAccountRoutes(app, { getCurrentQr: options.getCurrentQr });
  registerProfileRoutes(app);
  registerInsightRoutes(app);
  registerOutboundDraftRoutes(app);
  registerOutboxRoutes(app);
  registerTaskRoutes(app);
  registerAnalyticsRoutes(app);
  registerSemanticRoutes(app);

  app.get('/', (req, res) => {
    if (req.headers['mcp-session-id']) {
      return authMiddleware(req, res, () => {
        void handleStreamable(req, res);
      });
    }
    const accept = req.headers.accept || '';
    if (accept.includes('text/event-stream')) {
      return authMiddleware(req, res, () => {
        void handleSseConnection(req, res);
      });
    }

    // Browser visits get the static site copied to ./site; JSON clients still
    // receive the status payload below.
    if (siteIndex && existsSync(siteIndex) && req.accepts(['html', 'json']) === 'html') {
      // no-transform keeps Cloudflare from injecting its Web Analytics beacon
      // into landing HTML, where a blocked beacon logs an SRI console error.
      res.setHeader('Cache-Control', 'public, max-age=0, no-transform');
      res.sendFile(siteIndex);
      return;
    }

    if (!resolveRequestAuth(req, apiKey)) {
      res.json({
        status: 'online',
        service: 'whatsapp-mcp',
        version: APP_VERSION,
        auth_required: true,
        profiles_ui: '/profiles',
        health: '/health',
      });
      return;
    }

    const waStatus = getWhatsAppStatus();
    res.json({
      status: 'online',
      service: 'whatsapp-mcp',
      version: APP_VERSION,
      uptime_seconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      storage: {
        storage_dir: paths.storageDir,
        database_path: paths.dbPath,
      },
      whatsapp: {
        account_id: waStatus.accountId,
        label: waStatus.label,
        connected: waStatus.connected,
        state: waStatus.state,
        user_name: waStatus.userName,
        phone_number: waStatus.phoneNumber,
        user_jid: waStatus.userJid,
      },
      endpoints: {
        sse: '/sse',
        streamable_http: ['/sse', '/mcp', '/'],
        qr_pairing: '/qr',
        profiles_ui: '/profiles',
        profiles_api: '/api/profiles',
        accounts_api: '/api/accounts',
        health: '/health',
        media: '/media/:messageId',
      },
    });
  });

  app.get('/sse', async (req, res) => {
    if (req.headers['mcp-session-id']) {
      return handleStreamable(req, res);
    }
    return handleSseConnection(req, res);
  });

  app.get('/mcp', async (req, res) => {
    return handleStreamable(req, res);
  });

  app.post('/', authMiddleware, handleStreamable);
  app.delete('/', authMiddleware, handleStreamable);
  app.post(['/sse', '/mcp'], handleStreamable);
  app.delete(['/sse', '/mcp'], handleStreamable);

  app.post('/messages', async (req, res) => {
    const sessionId = req.query.sessionId as string;
    if (!sessionId) {
      return handleStreamable(req, res);
    }

    const session = sseSessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found or expired' });
      return;
    }
    if (session.auth.label !== authFromResponse(res).label) {
      res.status(403).json({ error: new SessionAuthMismatchError().message });
      return;
    }

    try {
      await session.transport.handlePostMessage(req, res);
    } catch (err: unknown) {
      logger.error({ err, sessionId }, '[mcp-sse] Error handling post message');
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Internal error',
        });
      }
    }
  });

  // Optional external static site (STATIC_SITE_DIR), registered last so the
  // MCP, API and CRM routes above always win.
  if (siteDir && existsSync(siteDir)) {
    app.use(
      express.static(siteDir, {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'public, max-age=0, no-transform');
          }
        },
      })
    );
  }

  return app;
}

export function startServer(): express.Express {
  const app = createServerApp();
  const port = getPort();
  const host = getHost();
  app.listen(port, host, () => {
    logger.info(`[server] WhatsApp MCP listening on http://${host}:${port}`);
    logger.info(`[server] Profiles CRM UI: http://localhost:${port}/profiles`);
  });

  return app;
}
