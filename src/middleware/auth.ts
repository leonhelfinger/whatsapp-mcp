import crypto from 'node:crypto';
import type express from 'express';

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
