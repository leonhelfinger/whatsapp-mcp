import crypto from 'node:crypto';
import type express from 'express';
import { isCrmAuthRequired } from './crm-credentials.js';
import { isValidCrmSessionCookie } from './session.js';

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractPresentedToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }

  const queryKey = req.query.api_key;
  if (typeof queryKey === 'string' && queryKey.trim()) {
    return queryKey.trim();
  }

  return null;
}

export function isAuthorizedRequest(req: express.Request, apiKey: string): boolean {
  if (!apiKey) return true;
  const presented = extractPresentedToken(req);
  if (!presented) return false;
  return safeCompare(presented, apiKey);
}

export function createApiKeyMiddleware(apiKey: string): express.RequestHandler {
  return (req, res, next) => {
    if (req.method === 'OPTIONS' || isAuthorizedRequest(req, apiKey)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Unauthorized' });
  };
}

/**
 * Browser/API access check used for /api/* and /media/*.
 * A request is allowed when browser auth is not configured, when it carries a
 * valid wa_crm_session cookie, or when it presents the configured API_KEY.
 */
export function isCrmRequestAuthenticated(req: express.Request, apiKey: string): boolean {
  if (!isCrmAuthRequired()) return true;
  if (isValidCrmSessionCookie(req)) return true;
  if (apiKey && isAuthorizedRequest(req, apiKey)) return true;
  return false;
}

export function createCrmAccessMiddleware(apiKey: string): express.RequestHandler {
  return (req, res, next) => {
    if (req.method === 'OPTIONS' || isCrmRequestAuthenticated(req, apiKey)) {
      next();
      return;
    }
    res.status(401).json({ error: 'Unauthorized' });
  };
}
