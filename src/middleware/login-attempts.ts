export interface LoginAttemptLimiterOptions {
  /** Failed attempts allowed per window before lockout. Default: 5. */
  maxFailures?: number;
  /** Lockout window. Default: 15 minutes. */
  windowMs?: number;
  now?: () => number;
}

export interface LoginAttemptCheck {
  locked: boolean;
  retryAfterSeconds: number;
  attemptsRemaining: number;
}

export interface LoginAttemptFailure extends LoginAttemptCheck {
  failures: number;
}

interface AttemptRecord {
  failures: number;
  windowStart: number;
}

/**
 * Small in-memory per-IP failed-login limiter for the browser auth wall.
 * A successful login should call reset(ip) so ordinary users never accumulate
 * failures. Expired buckets are pruned opportunistically.
 */
export function createLoginAttemptLimiter(options: LoginAttemptLimiterOptions = {}) {
  const maxFailures = options.maxFailures ?? 5;
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const now = options.now ?? Date.now;
  const attempts = new Map<string, AttemptRecord>();

  const prune = (at: number) => {
    if (attempts.size < 1000) return;
    for (const [ip, record] of attempts) {
      if (at - record.windowStart >= windowMs) attempts.delete(ip);
    }
  };

  const current = (ip: string, at: number): AttemptRecord | null => {
    const record = attempts.get(ip);
    if (!record) return null;
    if (at - record.windowStart >= windowMs) {
      attempts.delete(ip);
      return null;
    }
    return record;
  };

  const retryAfter = (record: AttemptRecord, at: number): number =>
    Math.max(1, Math.ceil((record.windowStart + windowMs - at) / 1000));

  return {
    check(ip: string, at: number = now()): LoginAttemptCheck {
      const record = current(ip, at);
      if (!record) return { locked: false, retryAfterSeconds: 0, attemptsRemaining: maxFailures };
      if (record.failures >= maxFailures) {
        return {
          locked: true,
          retryAfterSeconds: retryAfter(record, at),
          attemptsRemaining: 0,
        };
      }
      return {
        locked: false,
        retryAfterSeconds: 0,
        attemptsRemaining: Math.max(0, maxFailures - record.failures),
      };
    },

    recordFailure(ip: string, at: number = now()): LoginAttemptFailure {
      prune(at);
      let record = current(ip, at);
      if (!record) record = { failures: 0, windowStart: at };
      record.failures += 1;
      attempts.set(ip, record);
      const isLocked = record.failures >= maxFailures;
      return {
        failures: record.failures,
        locked: isLocked,
        retryAfterSeconds: isLocked ? retryAfter(record, at) : 0,
        attemptsRemaining: Math.max(0, maxFailures - record.failures),
      };
    },

    reset(ip: string): void {
      attempts.delete(ip);
    },

    size(): number {
      return attempts.size;
    },
  };
}

export type LoginAttemptLimiter = ReturnType<typeof createLoginAttemptLimiter>;
