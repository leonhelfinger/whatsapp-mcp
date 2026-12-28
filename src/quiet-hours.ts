/**
 * Quiet hours: a daily window (in an IANA timezone) during which automated
 * outbound messages are deferred instead of sent. Configure with
 * QUIET_HOURS_START=22:00, QUIET_HOURS_END=07:00 and QUIET_HOURS_TZ=Europe/Vienna.
 * Windows may cross midnight. Both times are required; equal times disable it.
 */

export interface QuietHoursConfig {
  enabled: boolean;
  start: string | null;
  end: string | null;
  startMinutes: number | null;
  endMinutes: number | null;
  timezone: string;
}

export interface QuietHoursStatus {
  enabled: boolean;
  active: boolean;
  timezone: string;
  start: string | null;
  end: string | null;
  current_time: string;
  next_allowed_at: number;
  retry_after_ms: number;
  quiet_starts_at: number | null;
  starts_in_ms: number | null;
}

const HHMM_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DAY_MINUTES = 24 * 60;
const MAX_SCAN_MINUTES = 26 * 60;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function parseQuietHoursTime(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = raw.trim().match(HHMM_PATTERN);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatQuietHoursTime(minutes: number): string {
  const normalized = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
  const hh = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mm = String(normalized % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function resolveTimezone(raw: string | undefined): string {
  const candidate = (raw || '').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'UTC';
  }
}

export function getQuietHoursConfig(): QuietHoursConfig {
  const startRaw = (process.env.QUIET_HOURS_START || '').trim();
  const endRaw = (process.env.QUIET_HOURS_END || '').trim();
  const startMinutes = parseQuietHoursTime(startRaw);
  const endMinutes = parseQuietHoursTime(endRaw);
  const timezone = resolveTimezone(process.env.QUIET_HOURS_TZ);
  const enabled =
    startMinutes !== null && endMinutes !== null && startMinutes !== endMinutes;
  return {
    enabled,
    start: startMinutes !== null ? formatQuietHoursTime(startMinutes) : null,
    end: endMinutes !== null ? formatQuietHoursTime(endMinutes) : null,
    startMinutes,
    endMinutes,
    timezone,
  };
}

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

/** Minutes since local midnight (0-1439) in the given IANA timezone. */
export function getLocalMinutes(now: number, timezone: string): number {
  const parts = formatterFor(timezone).formatToParts(new Date(now));
  const hourPart = parts.find((part) => part.type === 'hour')?.value;
  const minutePart = parts.find((part) => part.type === 'minute')?.value;
  const hour = Number(hourPart ?? 0) % 24;
  const minute = Number(minutePart ?? 0);
  return (Number.isFinite(hour) ? hour : 0) * 60 + (Number.isFinite(minute) ? minute : 0);
}

export function isMinuteInQuietWindow(
  minuteOfDay: number,
  startMinutes: number,
  endMinutes: number
): boolean {
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) {
    return minuteOfDay >= startMinutes && minuteOfDay < endMinutes;
  }
  // Overnight window, for example 22:00 -> 07:00.
  return minuteOfDay >= startMinutes || minuteOfDay < endMinutes;
}

export function isQuietAt(now: number, config: QuietHoursConfig = getQuietHoursConfig()): boolean {
  if (!config.enabled || config.startMinutes === null || config.endMinutes === null) {
    return false;
  }
  return isMinuteInQuietWindow(
    getLocalMinutes(now, config.timezone),
    config.startMinutes,
    config.endMinutes
  );
}

/** Earliest moment at or after `now` when sending is allowed. */
export function nextAllowedSendTime(
  now: number,
  config: QuietHoursConfig = getQuietHoursConfig()
): number {
  if (!isQuietAt(now, config)) return now;
  for (let offset = 1; offset <= MAX_SCAN_MINUTES; offset += 1) {
    const candidate = now + offset * 60_000;
    if (!isQuietAt(candidate, config)) return candidate;
  }
  // Defensive fallback for a broken timezone/formatter: wait one hour.
  return now + 60 * 60 * 1000;
}

function nextQuietStart(
  now: number,
  config: QuietHoursConfig
): number | null {
  if (!config.enabled || config.startMinutes === null || config.endMinutes === null) {
    return null;
  }
  if (isQuietAt(now, config)) return now;
  for (let offset = 1; offset <= MAX_SCAN_MINUTES; offset += 1) {
    const candidate = now + offset * 60_000;
    if (isQuietAt(candidate, config)) return candidate;
  }
  return null;
}

export function getQuietHoursStatus(
  now: number = Date.now(),
  config: QuietHoursConfig = getQuietHoursConfig()
): QuietHoursStatus {
  const localMinute = getLocalMinutes(now, config.timezone);
  const active = isQuietAt(now, config);
  const nextAllowed = active ? nextAllowedSendTime(now, config) : now;
  const quietStart = active ? now : nextQuietStart(now, config);
  return {
    enabled: config.enabled,
    active,
    timezone: config.timezone,
    start: config.start,
    end: config.end,
    current_time: formatQuietHoursTime(localMinute),
    next_allowed_at: nextAllowed,
    retry_after_ms: Math.max(0, nextAllowed - now),
    quiet_starts_at: quietStart,
    starts_in_ms: quietStart === null ? null : Math.max(0, quietStart - now),
  };
}

/** Stable, JSON-friendly representation for tools and health output. */
export function serializeQuietHoursStatus(status: QuietHoursStatus) {
  return {
    ...status,
    next_allowed_at: new Date(status.next_allowed_at).toISOString(),
    quiet_starts_at:
      status.quiet_starts_at === null ? null : new Date(status.quiet_starts_at).toISOString(),
  };
}
