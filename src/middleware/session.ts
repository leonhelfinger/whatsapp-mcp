import crypto from 'node:crypto';
import type express from 'express';
import { getCrmSessionTtlMs, getPublicUrl } from '../config.js';
import { getCrmSessionSecret } from './crm-credentials.js';

export const CRM_SESSION_COOKIE = 'wa_crm_session';

export interface CrmSessionPayload {
  v: 1;
  iat: number;
  exp: number;
}

function deriveKey(secret: string): Buffer {
  return crypto
    .createHash('sha256')
    .update(`whatsapp-mcp:crm-session:v1\0${secret}`, 'utf8')
    .digest();
}

function signBody(body: string, secret: string): string {
  return crypto.createHmac('sha256', deriveKey(secret)).update(body, 'utf8').digest('base64url');
}

/** Constant-time string comparison for secrets of any length. */
export function constantTimeStringEqual(a: string, b: string): boolean {
  const left = crypto.createHash('sha256').update(a, 'utf8').digest();
  const right = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

/**
 * Creates a stateless HMAC-SHA256 session token: base64url(payload).signature.
 * Nothing is stored server-side; the signature binds the expiry to the password.
 */
export function createCrmSessionToken(
  secret: string,
  ttlMs: number = getCrmSessionTtlMs(),
  now: number = Date.now()
): string {
  if (!secret) {
    throw new Error('Cannot create a CRM session token without a password/API key.');
  }
  const lifetime = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : getCrmSessionTtlMs();
  const payload: CrmSessionPayload = {
    v: 1,
    iat: now,
    exp: now + lifetime,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${signBody(body, secret)}`;
}

/**
 * Constant-time signature check followed by an expiration check.
 * Returns the payload only for a valid, unexpired token.
 */
export function verifyCrmSessionToken(
  token: string | undefined | null,
  secret: string,
  now: number = Date.now()
): CrmSessionPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]+$/.test(signature)) return null;

  let expected: Buffer;
  let supplied: Buffer;
  try {
    expected = Buffer.from(signBody(body, secret), 'base64url');
    supplied = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  // Reject non-canonical base64url: a changed trailing character that only
  // touches unused bits must not decode to the same signature bytes.
  if (expected.length !== 32 || supplied.length !== expected.length) return null;
  if (supplied.toString('base64url') !== signature) return null;
  let bodyBytes: Buffer;
  try {
    bodyBytes = Buffer.from(body, 'base64url');
  } catch {
    return null;
  }
  if (bodyBytes.toString('base64url') !== body) return null;
  if (!crypto.timingSafeEqual(expected, supplied)) return null;

  try {
    const parsed = JSON.parse(bodyBytes.toString('utf8')) as Partial<CrmSessionPayload>;
    if (!parsed || parsed.v !== 1) return null;
    if (typeof parsed.iat !== 'number' || typeof parsed.exp !== 'number') return null;
    if (!Number.isFinite(parsed.exp) || parsed.exp <= now) return null;
    return { v: 1, iat: parsed.iat, exp: parsed.exp };
  } catch {
    return null;
  }
}

export function parseCookies(header: string | undefined | string[]): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  const raw = Array.isArray(header) ? header.join('; ') : header;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

export function getCookie(req: express.Request, name: string): string | undefined {
  return parseCookies(req.headers?.cookie)[name];
}

export function getCrmSessionFromRequest(req: express.Request): CrmSessionPayload | null {
  const token = getCookie(req, CRM_SESSION_COOKIE);
  const secret = getCrmSessionSecret();
  if (!secret) return null;
  return verifyCrmSessionToken(token, secret);
}

export function isValidCrmSessionCookie(req: express.Request): boolean {
  return getCrmSessionFromRequest(req) !== null;
}

/** Secure cookies when the public URL is HTTPS or a proxy reports HTTPS. */
export function isSecureRequest(req?: express.Request): boolean {
  if (getPublicUrl().startsWith('https://')) return true;
  const raw = req?.headers?.['x-forwarded-proto'];
  const proto = Array.isArray(raw) ? raw[0] : raw;
  return typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https';
}

export function buildCrmSessionCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean
): string {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  return `${CRM_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${
    secure ? '; Secure' : ''
  }`;
}

export function buildClearedCrmSessionCookie(secure: boolean): string {
  return `${CRM_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Convenience for route handlers; writes both session and cleanup cookies. */
export function setCrmSessionCookie(
  req: express.Request,
  res: express.Response,
  token: string,
  ttlMs: number = getCrmSessionTtlMs()
): void {
  res.setHeader(
    'Set-Cookie',
    buildCrmSessionCookie(token, Math.ceil(ttlMs / 1000), isSecureRequest(req))
  );
}

export function clearCrmSessionCookie(req: express.Request, res: express.Response): void {
  res.setHeader('Set-Cookie', buildClearedCrmSessionCookie(isSecureRequest(req)));
}
