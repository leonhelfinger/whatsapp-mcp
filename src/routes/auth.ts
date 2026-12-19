import express from 'express';
import { getApiKey, getCrmAuthPassword, getCrmSessionTtlMs, isCrmAuthRequired } from '../config.js';
import { createLoginAttemptLimiter, type LoginAttemptLimiter } from '../middleware/login-attempts.js';
import { isCrmRequestAuthenticated } from '../middleware/auth.js';
import {
  clearCrmSessionCookie,
  constantTimeStringEqual,
  createCrmSessionToken,
  setCrmSessionCookie,
} from '../middleware/session.js';

export const LOGIN_MAX_FAILED_ATTEMPTS = 5;
export const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;

/** Client IP for the login limiter; trusts a proxy-supplied first X-Forwarded-For hop. */
export function getClientIp(req: express.Request): string {
  const forwarded = req.headers?.['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function sendLocked(res: express.Response, retryAfterSeconds: number): void {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(429).json({
    error: 'Too many failed login attempts. Try again later.',
    retry_after_seconds: retryAfterSeconds,
  });
}

export interface RegisterAuthRoutesOptions {
  loginLimiter?: LoginAttemptLimiter;
}

export function registerAuthRoutes(app: express.Express, options: RegisterAuthRoutesOptions = {}): void {
  const loginLimiter =
    options.loginLimiter ??
    createLoginAttemptLimiter({
      maxFailures: LOGIN_MAX_FAILED_ATTEMPTS,
      windowMs: LOGIN_LOCKOUT_WINDOW_MS,
    });

  app.get('/api/auth/session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      auth_required: isCrmAuthRequired(),
      authenticated: isCrmRequestAuthenticated(req, getApiKey()),
    });
  });

  app.post(
    '/api/auth/login',
    express.json({ limit: '16kb' }),
    express.urlencoded({ extended: false, limit: '16kb' }),
    (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const ip = getClientIp(req);
      const current = loginLimiter.check(ip);
      if (current.locked) {
        sendLocked(res, current.retryAfterSeconds);
        return;
      }

      const expected = getCrmAuthPassword();
      if (!expected) {
        res.status(400).json({ error: 'Browser authentication is not configured.' });
        return;
      }

      const body = (req.body || {}) as { password?: unknown; crm_password?: unknown };
      const candidate =
        typeof body.password === 'string'
          ? body.password
          : typeof body.crm_password === 'string'
          ? body.crm_password
          : '';
      const valid = candidate.length > 0 && constantTimeStringEqual(candidate, expected);

      if (!valid) {
        const failure = loginLimiter.recordFailure(ip);
        res.status(401).json({
          error: 'Invalid password.',
          attempts_remaining: failure.attemptsRemaining,
        });
        return;
      }

      loginLimiter.reset(ip);
      const ttlMs = getCrmSessionTtlMs();
      const token = createCrmSessionToken(expected, ttlMs);
      setCrmSessionCookie(req, res, token, ttlMs);
      res.json({ authenticated: true, auth_required: true, expires_in_ms: ttlMs });
    }
  );

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    clearCrmSessionCookie(req, res);
    res.json({ ok: true, authenticated: false });
  });
}
