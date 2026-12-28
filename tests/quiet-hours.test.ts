import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  formatQuietHoursTime,
  getLocalMinutes,
  getQuietHoursConfig,
  getQuietHoursStatus,
  isMinuteInQuietWindow,
  isQuietAt,
  nextAllowedSendTime,
  parseQuietHoursTime,
  serializeQuietHoursStatus,
} from '../src/quiet-hours.js';

const ENV_KEYS = ['QUIET_HOURS_START', 'QUIET_HOURS_END', 'QUIET_HOURS_TZ'] as const;
const savedEnv: Record<string, string | undefined> = {};

function setQuietEnv(start?: string, end?: string, timezone?: string): void {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) savedEnv[key] = process.env[key];
  }
  const assign = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  assign('QUIET_HOURS_START', start);
  assign('QUIET_HOURS_END', end);
  assign('QUIET_HOURS_TZ', timezone);
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('quiet hours configuration', () => {
  it('parses HH:MM times and formats minutes back', () => {
    assert.equal(parseQuietHoursTime('22:00'), 1320);
    assert.equal(parseQuietHoursTime('7:05'), 425);
    assert.equal(parseQuietHoursTime('00:00'), 0);
    assert.equal(parseQuietHoursTime('23:59'), 1439);
    assert.equal(parseQuietHoursTime('24:00'), null);
    assert.equal(parseQuietHoursTime('nope'), null);
    assert.equal(parseQuietHoursTime(undefined), null);
    assert.equal(formatQuietHoursTime(1320), '22:00');
    assert.equal(formatQuietHoursTime(0), '00:00');
    assert.equal(formatQuietHoursTime(1440 + 425), '07:05');
  });

  it('is enabled only when both a valid start and end differ', () => {
    setQuietEnv('22:00', '07:00', 'Europe/Vienna');
    let config = getQuietHoursConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.start, '22:00');
    assert.equal(config.end, '07:00');
    assert.equal(config.timezone, 'Europe/Vienna');

    setQuietEnv('22:00', undefined, 'Europe/Vienna');
    config = getQuietHoursConfig();
    assert.equal(config.enabled, false);

    setQuietEnv('07:00', '07:00', 'UTC');
    config = getQuietHoursConfig();
    assert.equal(config.enabled, false);

    setQuietEnv('22:00', '07:00', 'Not/AZone');
    config = getQuietHoursConfig();
    assert.equal(config.enabled, true);
    assert.equal(config.timezone, 'UTC');
  });

  it('evaluates day and overnight windows with exclusive end', () => {
    assert.equal(isMinuteInQuietWindow(22 * 60, 22 * 60, 7 * 60), true);
    assert.equal(isMinuteInQuietWindow(23 * 60 + 59, 22 * 60, 7 * 60), true);
    assert.equal(isMinuteInQuietWindow(0, 22 * 60, 7 * 60), true);
    assert.equal(isMinuteInQuietWindow(6 * 60 + 59, 22 * 60, 7 * 60), true);
    assert.equal(isMinuteInQuietWindow(7 * 60, 22 * 60, 7 * 60), false);
    assert.equal(isMinuteInQuietWindow(21 * 60 + 59, 22 * 60, 7 * 60), false);
    assert.equal(isMinuteInQuietWindow(12 * 60, 9 * 60, 17 * 60), true);
    assert.equal(isMinuteInQuietWindow(17 * 60, 9 * 60, 17 * 60), false);
    assert.equal(isMinuteInQuietWindow(8 * 60 + 59, 9 * 60, 17 * 60), false);
  });

  it('converts timestamps into the configured timezone', () => {
    // 2026-01-15 21:30 UTC is 22:30 in Vienna (winter, UTC+1).
    const winter = Date.UTC(2026, 0, 15, 21, 30);
    assert.equal(getLocalMinutes(winter, 'Europe/Vienna'), 22 * 60 + 30);
    // 2026-07-15 21:30 UTC is 23:30 in Vienna (summer, UTC+2).
    const summer = Date.UTC(2026, 6, 15, 21, 30);
    assert.equal(getLocalMinutes(summer, 'Europe/Vienna'), 23 * 60 + 30);
    assert.equal(getLocalMinutes(Date.UTC(2026, 0, 15, 0, 0), 'UTC'), 0);
  });
});

describe('quiet hours status and next allowed send', () => {
  it('detects an active Vienna overnight window and computes the end', () => {
    setQuietEnv('22:00', '07:00', 'Europe/Vienna');
    const config = getQuietHoursConfig();
    const activeAt = Date.UTC(2026, 0, 15, 21, 30); // 22:30 Vienna
    assert.equal(isQuietAt(activeAt, config), true);
    const status = getQuietHoursStatus(activeAt, config);
    assert.equal(status.enabled, true);
    assert.equal(status.active, true);
    assert.equal(status.current_time, '22:30');
    assert.equal(status.next_allowed_at, Date.UTC(2026, 0, 16, 6, 0)); // 07:00 Vienna
    assert.equal(status.retry_after_ms, 8.5 * 60 * 60 * 1000);
    const serialized = serializeQuietHoursStatus(status);
    assert.equal(serialized.next_allowed_at, '2026-01-16T06:00:00.000Z');

    // 07:00 local is the first allowed minute.
    assert.equal(isQuietAt(Date.UTC(2026, 0, 16, 6, 0), config), false);
    assert.equal(nextAllowedSendTime(Date.UTC(2026, 0, 16, 6, 0), config), Date.UTC(2026, 0, 16, 6, 0));
  });

  it('handles a daytime window and reports when the next quiet window starts', () => {
    setQuietEnv('09:00', '17:00', 'UTC');
    const config = getQuietHoursConfig();
    const midMorning = Date.UTC(2026, 0, 15, 8, 0);
    const status = getQuietHoursStatus(midMorning, config);
    assert.equal(status.active, false);
    assert.equal(status.next_allowed_at, midMorning);
    assert.equal(status.quiet_starts_at, Date.UTC(2026, 0, 15, 9, 0));
    assert.equal(status.current_time, '08:00');

    const midday = Date.UTC(2026, 0, 15, 12, 0);
    assert.equal(isQuietAt(midday, config), true);
    assert.equal(nextAllowedSendTime(midday, config), Date.UTC(2026, 0, 15, 17, 0));
    assert.equal(getQuietHoursStatus(midday, config).active, true);
  });

  it('is inactive and never blocks when unconfigured', () => {
    setQuietEnv(undefined, undefined, undefined);
    const config = getQuietHoursConfig();
    assert.equal(config.enabled, false);
    const now = Date.UTC(2026, 0, 15, 23, 0);
    assert.equal(isQuietAt(now, config), false);
    assert.equal(nextAllowedSendTime(now, config), now);
    const status = getQuietHoursStatus(now, config);
    assert.equal(status.active, false);
    assert.equal(status.next_allowed_at, now);
    assert.equal(status.quiet_starts_at, null);
  });
});
