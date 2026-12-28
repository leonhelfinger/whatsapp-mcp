# Health diagnostics and WhatsApp alerts

`GET /health` is the liveness endpoint. Unauthenticated callers get a small
summary (`status`, `uptime_seconds`, connected account counts, pending-QR
count). With an API key, the response also includes a `diagnostics` object.

```bash
curl -fsS -H "Authorization: Bearer $API_KEY" http://127.0.0.1:8080/health
```

## Diagnostics

The `diagnostics` object is best-effort and never blocks the health response:

- `storage.accessible`, `storage.free_bytes`, `storage.total_bytes` — storage
  mount check and filesystem capacity.
- `last_message_at`, `last_inbound_message_at` — newest message timestamp
  overall and newest incoming-only message timestamp.
- `seconds_since_last_message`, `seconds_since_last_inbound` — age of those
  timestamps.
- `last_connection_event_at` — last Baileys `connection.update` or QR event.
- `accounts_needing_qr` — account ids in `qr_ready` state.
- `warnings` — machine-readable warnings (`account_qr_ready`,
  `inbound_silence`, `storage_unavailable`, `database_unavailable`).

These fields make the health endpoint useful to an external monitor: alert on
missing/non-200 responses, a recent connection event that is not `open`,
`accounts_needing_qr`, or a large `seconds_since_last_inbound`.

## WhatsApp alerts

The server can send its own health warnings to WhatsApp through an already
connected account. Set the destination(s) in the environment:

```bash
ALERT_WHATSAPP_TO=+436701234567
ALERT_WHATSAPP_ACCOUNT=default
INBOUND_SILENCE_ALERT_HOURS=24
ALERT_CHECK_INTERVAL_MS=60000
```

- `ALERT_WHATSAPP_TO` accepts comma-separated numbers or JIDs. Empty disables
  WhatsApp alerts.
- `ALERT_WHATSAPP_ACCOUNT` is optional; by default the first connected account
  sends the alert.
- A warning is sent once while it remains active and is re-armed when it clears.
  Warning state is in-memory, so a process restart can repeat an unresolved
  warning once.
- `INBOUND_SILENCE_ALERT_HOURS=0` disables the inactivity warning.

The alerts currently cover a **QR re-pair needed**, **no inbound messages for
more than N hours**, **storage unavailable**, and **database unavailable**.
They are sent as normal WhatsApp messages from the bridge, so they appear in
the configured destination chat and use the account's own history.

## True outage alerts

The bridge cannot send a WhatsApp message while its own host or service is
down. For true uptime monitoring, add an external probe on `GET /health` (or
the local `msui` watchdog) and let it alert through an independent channel —
for example a WhatsApp Business Cloud API template message, or another
WhatsApp account on a different device. The endpoint is intentionally cheap
and returns 200 while the process is alive.

The service also logs the last connection event time, so after a recovery the
`diagnostics.last_connection_event_at` value should be recent.

The repo includes a GitHub-hosted probe in `.github/workflows/uptime.yml`:
every 15 minutes it checks the public `/health` endpoint three times, opens or
updates an uptime GitHub issue on failure and comments/closes it after
recovery. Set the repository variable `HEALTH_URL` to use another endpoint.
See `docs/BACKUPS.md` for the backup, restore and smoke-check commands.

Authorized `/health` responses also include `outbox` counts (pending, sending,
sent, failed, cancelled), the current number of due `reminders`, and the
current `quiet_hours` window status (see `docs/SCHEDULING.md`).
