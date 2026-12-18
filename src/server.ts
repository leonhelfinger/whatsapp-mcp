import cors from 'cors';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getApiKey, getHost, getPort, getPublicUrl, resolvePaths } from './config.js';
import { createWhatsAppMcpServer } from './mcp/index.js';
import { createApiKeyMiddleware, isAuthorizedRequest } from './middleware/auth.js';
import { registerAccountRoutes } from './routes/accounts.js';
import { registerProfileRoutes } from './routes/profiles.js';
import { registerQrRoute } from './routes/qr.js';
import {
  downloadAndSaveMedia,
  getWhatsAppStatus,
  listWhatsAppAccountStatuses,
} from './whatsapp/index.js';

interface ActiveSSESession {
  transport: SSEServerTransport;
  server: ReturnType<typeof createWhatsAppMcpServer>;
}

interface ActiveStreamableSession {
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createWhatsAppMcpServer>;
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

export function startServer(): express.Express {
  const app = express();
  const apiKey = getApiKey();
  const authMiddleware = createApiKeyMiddleware(apiKey);
  const paths = resolvePaths();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(currentDir, '..', 'public');
  const siteDir = path.resolve(currentDir, '..', 'site');
  const siteIndex = path.join(siteDir, 'index.html');

  app.use(
    cors({
      origin: '*',
      methods: ['GET', 'POST', 'OPTIONS', 'HEAD', 'PUT', 'DELETE'],
      allowedHeaders: ['*'],
      exposedHeaders: ['*'],
    })
  );

  app.use((req, _res, next) => {
    const sess = req.headers['mcp-session-id'] || req.query.sessionId || 'none';
    console.log(`[http] ${req.method} ${req.url} (session=${sess})`);
    next();
  });

  const sseSessions = new Map<string, ActiveSSESession>();
  const streamableSessions = new Map<string, ActiveStreamableSession>();

  const getOrCreateStreamableSession = async (
    req: express.Request,
    defaultAccountId?: string
  ): Promise<ActiveStreamableSession> => {
    const sessionId =
      (req.headers['mcp-session-id'] as string) || (req.query.sessionId as string);
    if (sessionId && streamableSessions.has(sessionId)) {
      return streamableSessions.get(sessionId)!;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    });
    const server = createWhatsAppMcpServer(defaultAccountId);

    transport.onclose = () => {
      if (transport.sessionId) {
        streamableSessions.delete(transport.sessionId);
      }
    };

    await server.connect(transport);
    return { transport, server };
  };

  const handleStreamable = async (req: express.Request, res: express.Response) => {
    try {
      const sessionId =
        (req.headers['mcp-session-id'] as string) || (req.query.sessionId as string);

      if (req.method === 'DELETE') {
        if (sessionId && streamableSessions.has(sessionId)) {
          const session = streamableSessions.get(sessionId)!;
          try {
            await session.transport.handleRequest(req, res);
          } finally {
            streamableSessions.delete(sessionId);
          }
          return;
        }
        if (sessionId && sseSessions.has(sessionId)) {
          const sseSession = sseSessions.get(sessionId)!;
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

      const defaultAccountId =
        req.params?.accountId || (req.query?.account as string) || undefined;
      const session = await getOrCreateStreamableSession(req, defaultAccountId);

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

      if (session.transport.sessionId) {
        streamableSessions.set(session.transport.sessionId, session);
      }
    } catch (err: unknown) {
      console.error('[mcp-http] Error handling request:', err);
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Streamable HTTP error',
        });
      }
    }
  };

  const handleSseConnection = async (req: express.Request, res: express.Response) => {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const forwardedHost = req.headers['x-forwarded-host'];
    const baseUrl =
      forwardedProto && forwardedHost
        ? `${forwardedProto}://${forwardedHost}`
        : process.env.PUBLIC_URL?.trim()
        ? getPublicUrl()
        : `${req.protocol}://${req.get('host') || `localhost:${getPort()}`}`;

    const defaultAccountId =
      req.params?.accountId || (req.query?.account as string) || undefined;

    console.log(`[mcp-sse] New SSE stream (account=${defaultAccountId || 'default'})`);

    const transport = new AbsoluteSSEServerTransport('/messages', res, baseUrl);
    const server = createWhatsAppMcpServer(defaultAccountId);
    sseSessions.set(transport.sessionId, { transport, server });

    res.on('close', () => {
      sseSessions.delete(transport.sessionId);
    });

    try {
      await server.connect(transport);
    } catch (err) {
      console.error('[mcp-sse] Error connecting server to transport:', err);
      sseSessions.delete(transport.sessionId);
    }
  };

  // Public health endpoint (detailed telemetry only when unguarded or authorized)
  app.get(['/health', '/status'], (req, res) => {
    if (!isAuthorizedRequest(req, apiKey)) {
      res.json({
        status: 'online',
        service: 'whatsapp-mcp',
        version: '2.0.0',
        uptime_seconds: Math.floor(process.uptime()),
      });
      return;
    }

    const waStatus = getWhatsAppStatus();
    const accounts = listWhatsAppAccountStatuses();
    res.json({
      status: 'online',
      service: 'whatsapp-mcp',
      version: '2.0.0',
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
      active_sse_sessions: sseSessions.size,
      active_streamable_sessions: streamableSessions.size,
    });
  });

  // Protect API, MCP, UI, QR, and media routes when API_KEY is configured
  app.use(
    ['/api', '/mcp', '/sse', '/messages', '/profiles', '/qr', '/media'],
    authMiddleware
  );

  // Serve extracted CRM UI assets at /profiles
  app.get('/profiles', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.use('/profiles', express.static(publicDir));

  app.get('/media/:messageId', async (req, res) => {
    const { messageId } = req.params;
    const result = await downloadAndSaveMedia(messageId);
    if (!result.success || !result.filePath) {
      res.status(404).json({ error: result.error || 'Media not found or failed to decrypt' });
      return;
    }
    res.setHeader('Content-Type', result.mimetype || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(result.filePath);
  });

  registerQrRoute(app);
  registerAccountRoutes(app);
  registerProfileRoutes(app);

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
    if (existsSync(siteIndex) && req.accepts(['html', 'json']) === 'html') {
      res.sendFile(siteIndex);
      return;
    }

    const authorized = isAuthorizedRequest(req, apiKey);
    if (!authorized) {
      res.json({
        status: 'online',
        service: 'whatsapp-mcp',
        version: '2.0.0',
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
      version: '2.0.0',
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

  app.get(['/sse', '/sse/:accountId'], async (req, res) => {
    if (req.headers['mcp-session-id']) {
      return handleStreamable(req, res);
    }
    return handleSseConnection(req, res);
  });

  app.get(['/mcp', '/mcp/:accountId'], async (req, res) => {
    return handleStreamable(req, res);
  });

  app.post('/', authMiddleware, handleStreamable);
  app.delete('/', authMiddleware, handleStreamable);
  app.post(['/sse', '/sse/:accountId', '/mcp', '/mcp/:accountId'], handleStreamable);
  app.delete(['/sse', '/sse/:accountId', '/mcp', '/mcp/:accountId'], handleStreamable);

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

    try {
      await session.transport.handlePostMessage(req, res);
    } catch (err: unknown) {
      console.error(`[mcp-sse] Error handling post message for ${sessionId}:`, err);
      if (!res.headersSent) {
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Internal error',
        });
      }
    }
  });

  // Serve the static site at the root URL. Registered last so the MCP, API
  // and CRM routes above always win; directory links (/en/harness/) resolve
  // to their index.html automatically.
  if (existsSync(siteDir)) {
    app.use(express.static(siteDir));
  }

  const port = getPort();
  const host = getHost();
  app.listen(port, host, () => {
    console.log(`[server] WhatsApp MCP listening on http://${host}:${port}`);
    console.log(`[server] Profiles CRM UI: http://localhost:${port}/profiles`);
  });

  return app;
}
