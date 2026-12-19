import type express from 'express';

export interface RateLimitOptions {
  rpm: number;
  windowMs?: number;
  now?: () => number;
}

interface Bucket {
  count: number;
  windowStart: number;
}

/**
 * Fixed-window, in-memory rate limiter keyed by client IP. No external store:
 * good enough for one self-hosted process. RateLimit headers are set on every
 * response so clients can back off without guessing.
 */
export function createRateLimiter(options: RateLimitOptions): express.RequestHandler {
  const limit = Math.max(0, Math.floor(options.rpm));
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  const buckets = new Map<string, Bucket>();

  const handler: express.RequestHandler = (req, res, next) => {
    if (limit === 0) {
      next();
      return;
    }

    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const current = now();
    let bucket = buckets.get(ip);
    if (!bucket || current - bucket.windowStart >= windowMs) {
      bucket = { count: 0, windowStart: current };
      buckets.set(ip, bucket);
    }
    bucket.count += 1;

    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((bucket.windowStart + windowMs - current) / 1000)
    );
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, limit - bucket.count)));

    if (bucket.count > limit) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.setHeader('RateLimit-Reset', String(retryAfterSeconds));
      res.status(429).json({
        error: 'Too Many Requests',
        retry_after_seconds: retryAfterSeconds,
      });
      return;
    }

    if (buckets.size > 5_000) {
      for (const [key, entry] of buckets) {
        if (current - entry.windowStart >= windowMs) buckets.delete(key);
      }
    }

    next();
  };

  return handler;
}
