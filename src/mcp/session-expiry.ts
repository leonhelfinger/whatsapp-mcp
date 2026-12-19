export interface ExpirableSession {
  lastActivityAt: number;
}

/**
 * Drop sessions whose last request is older than ttlMs and close them.
 * Closing is best-effort: one failing transport must not stop the sweep.
 */
export function sweepIdleSessions<T extends ExpirableSession>(
  sessions: Map<string, T>,
  ttlMs: number,
  closeSession: (session: T) => void | Promise<void>,
  now: number = Date.now()
): string[] {
  const expired: string[] = [];
  for (const [id, session] of sessions) {
    if (now - session.lastActivityAt < ttlMs) continue;
    sessions.delete(id);
    expired.push(id);
    try {
      const closed = closeSession(session);
      if (closed && typeof (closed as Promise<void>).catch === 'function') {
        (closed as Promise<void>).catch(() => {});
      }
    } catch {
      // Best-effort close; the session is already gone from the map.
    }
  }
  return expired;
}
