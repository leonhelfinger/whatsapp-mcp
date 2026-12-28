# Quiet hours, durable outbox, scheduled sends and reminders

Automated outbound traffic is paced by quiet hours, persisted in a SQLite
outbox, retried on transient failures, and complemented by scheduled sends and
follow-up reminders. Everything lives in the same process and database as the
server; there is no external queue to run.

## Quiet hours

Configure a daily window in an IANA timezone:

```bash
QUIET_HOURS_START=22:00
QUIET_HOURS_END=07:00
QUIET_HOURS_TZ=Europe/Vienna
```

- Both start and end are required. Equal times or invalid values disable the
  window. Start later than end means an overnight window (22:00 → 07:00).
- The end minute is exclusive: 07:00 is already outside quiet hours.
- `QUIET_HOURS_TZ` defaults to `UTC`.

During quiet hours:

- **Immediate text/media sends** (`send_whatsapp_message`, `send_media`) do not
  send. They are queued in the outbox with `reason: "quiet_hours"` and return:

  ```json
  {
    "status": "queued",
    "sent": false,
    "outbox_id": "outbox_…",
    "scheduled_for": "2026-01-16T06:00:00.000Z",
    "quiet_hours": {
      "enabled": true,
      "active": true,
      "timezone": "Europe/Vienna",
      "start": "22:00",
      "end": "07:00",
      "current_time": "22:30",
      "next_allowed_at": "2026-01-16T06:00:00.000Z",
      "retry_after_ms": 30600000
    },
    "message": "Quiet hours are active. ..."
  }
  ```

- **Draft sends** (`send_outbound_draft`, CRM approve-and-send) approve the
  draft, queue it with a `draft_id`, and return `status: "queued"` with the
  same scheduling fields. The draft becomes `sent` when the worker delivers it
  (or `failed` if delivery permanently fails).
- **Scheduled messages** (`schedule_message`) whose time falls in quiet hours
  are moved to the next allowed time; the response reports
  `quiet_hours_adjusted: true`.
- **Retries** are rescheduled to the next allowed time.
- **Reactions** (`send_reaction`) are not queued; they return
  `status: "quiet_hours", sent: false` with the window status. The caller can
  try again later.
- **Draft creation** itself is unaffected: drafting and approval can happen at
  any time.

An **admin-scoped** key can pass `force_now: true` to `send_whatsapp_message`,
`send_media`, `send_reaction` or `send_outbound_draft` to bypass quiet hours
for a specific action. `force_now` with a non-admin key returns an error.
Browser CRM approvals, `send`-only keys and the outbox worker never bypass.

`getQuietHoursStatus()` (used by the tools and `/health`) reports:
`enabled`, `active`, `timezone`, `start`, `end`, `current_time`,
`next_allowed_at`, `retry_after_ms`, `quiet_starts_at`, `starts_in_ms`.

## Durable outbox

Table: `outbound_outbox`. Each row keeps the full message payload (account,
kind, recipient/JID, text/caption, media type/source/file name/MIME/ptt, quoted
message id, optional draft id), scheduling/retry fields, status and audit
attribution.

Statuses: `pending` → `sending` → `sent` or `failed`; `cancelled` from
`pending`/`failed`.

| Reason | When it is set |
| :--- | :--- |
| `quiet_hours` | Direct send or draft send during quiet hours |
| `retry` | A direct `send_whatsapp_message`/`send_media` failed transiently |
| `scheduled` | Created by `schedule_message` |
| `manual` | Internal/legacy direct enqueue |

### What happens on failure

- **Transient** (not connected, socket/connection closed, timeouts, network
  errors): the item returns to `pending` with `attempts + 1` and
  `next_attempt_at = now + min(10 min, OUTBOX_RETRY_BASE_MS × 2^attempts)`.
  The first retry is immediate for a direct-send failure; later retries back
  off (default base 30 s: 30 s, 60 s, 120 s, …).
- **Permanent** (opt-out, invalid request/recipient, unsupported/too-large
  media, missing source file, `media_type` errors): the item becomes `failed`
  immediately with `last_error`.
- After `OUTBOX_MAX_ATTEMPTS` (default 8) transient failures, the item becomes
  `failed` with `last_error`.
- A failed or pending item can be retried manually with `retry_outbox_item`
  (which resets attempts) or cancelled with `cancel_outbox_item`.
- Final failures write an outbound audit entry (`blocked` for opt-outs,
  `failed` otherwise). Successful delivery writes `tool: "outbox_delivery"`,
  `status: "sent"`, the outbox id and `auth_label` from `created_by`.

### Worker

`startOutboxWorker()` runs in the main server process (started in
`src/index.ts`):

- polls every `OUTBOX_POLL_INTERVAL_MS` (default 10 s), plus one tick ~2 s
  after startup;
- refreshes reminder states, then claims and delivers due outbox items;
- claims an item atomically (`UPDATE … SET status='sending' WHERE status='pending'`)
  so ticks cannot double-send the same item;
- items left in `sending` by a crash/restart for more than 2 minutes are reset
  to `pending` on worker startup (at-least-once delivery; a crash between the
  WhatsApp send and the database update can theoretically duplicate a send);
- on success, updates linked drafts (`sent`, message id), refreshes the chat
  profile baseline, and records the audit entry;
- on permanent failure of a linked draft's delivery, marks the draft `failed`
  with the error.

Disable the worker with `OUTBOX_ENABLED=false`. Without the worker, direct
sends still queue/return normally, but queued items are only delivered once a
worker runs.

### Tools

| Tool | Scope | Purpose |
| :--- | :--- | :--- |
| `schedule_message` | `send` | Schedule text or media for later using `send_at` (ISO/Unix seconds/ms) or `in_minutes`; validates at least 5 s ahead and at most 366 days ahead; applies quiet hours; returns outbox id and timings |
| `list_outbox` | `read` | List items filtered by status (`pending`, `sending`, `sent`, `failed`, `cancelled`, `all`), with per-status counts and current quiet-hours status |
| `retry_outbox_item` | `send` | Reset a failed item to pending and schedule it now (or after quiet hours) |
| `cancel_outbox_item` | `send` | Cancel a pending/failed item; refused for `sending`/`sent` |

Direct `send_whatsapp_message`/`send_media` failures that are transient also
return `status: "queued"` with `outbox_id`, `last_error` and
`next_attempt_at` instead of an error, so the caller knows the message is not
lost.

### Operator API

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/outbox?status=&account_id=&limit=` | `read` | Items, counts and quiet-hours status |
| `POST /api/outbox/:id/retry` | `admin` / browser | Retry a failed item |
| `POST /api/outbox/:id/cancel` | `admin` / browser | Cancel a pending/failed item |

`/health` (authorized) includes `outbox` counts and `quiet_hours` status.

## Reminders

Table: `reminders`. Reminders are local follow-up items for the agent or human;
the server does **not** send a WhatsApp message when one becomes due.

| Tool | Scope | Purpose |
| :--- | :--- | :--- |
| `create_reminder` | `draft` | `message`, `due_at` or `in_minutes`, optional `recipient` (chat), optional `if_no_reply` |
| `list_reminders` | `read` | Due first, with `status` filter (`pending`, `due`, `active`, `done`, `cancelled`, `satisfied`, `all`) and `due_count` |
| `complete_reminder` | `draft` | Mark done |
| `cancel_reminder` | `draft` | Cancel |

Conditions:

- **`time`** (default): becomes `due` when `due_at` passes.
- **`no_reply`** (with `if_no_reply: true` and a recipient chat): stores a
  baseline at creation. The first **inbound** message in that chat after the
  baseline marks it `satisfied` (even before the due time). Outbound messages do
  not satisfy it. If no inbound message arrives, it becomes `due` at the
  scheduled time.

Due reminders appear in `get_inbox` as `due_reminders_count` /
`due_reminders` (up to 20), and in `list_reminders`. `refreshReminders()` runs
on every worker tick and lazily when reminders are read/listed.

Operator API:

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /api/reminders?status=&account_id=&limit=` | `read` | Reminders + `due_count` |
| `POST /api/reminders/:id/complete` | `admin` / browser | Mark done |
| `POST /api/reminders/:id/cancel` | `admin` / browser | Cancel |

## Examples

Schedule a message for tomorrow morning:

```json
{ "tool": "schedule_message", "arguments": {
  "recipient_number": "+15551234567",
  "text": "Good morning! Confirming our 10:00 call.",
  "send_at": "2026-01-16T08:30:00+01:00"
}}
```

Schedule a no-reply follow-up due in two days:

```json
{ "tool": "create_reminder", "arguments": {
  "message": "Check whether Maya replied about tomorrow",
  "recipient": "Maya",
  "if_no_reply": true,
  "in_minutes": 2880
}}
```

Inspect and clear the queue:

```text
list_outbox → status counts + quiet_hours
retry_outbox_item { "outbox_id": "outbox_…" }
cancel_outbox_item { "outbox_id": "outbox_…" }
```

## Environment

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `QUIET_HOURS_START` | empty | Local start of quiet window (`HH:MM`) |
| `QUIET_HOURS_END` | empty | Local end of quiet window (`HH:MM`) |
| `QUIET_HOURS_TZ` | `UTC` | IANA timezone |
| `OUTBOX_ENABLED` | `true` | Start the background worker |
| `OUTBOX_POLL_INTERVAL_MS` | `10000` | Worker tick interval (1 s – 5 min) |
| `OUTBOX_RETRY_BASE_MS` | `30000` | Base retry delay (1 s – 1 h) |
| `OUTBOX_MAX_ATTEMPTS` | `8` | Attempts before failure (1 – 20) |

## Limitations

- Delivery is at-least-once (see crash window above); the server does not
  deduplicate a message that was sent just before a crash.
- Scheduled media by URL or local path is loaded at delivery time, so the file
  or URL must still be available then.
- Quiet hours are global, not per-account or per-chat. Only admin `force_now`
  bypasses them.
- Reminders do not notify by themselves; poll `get_inbox` / `list_reminders`,
  or connect them to webhooks (separate roadmap item).
- Outbox rows and reminders live in SQLite; keep `STORAGE_DIR` private and
  include it in backups.

## Verification

```bash
node --import tsx --test tests/quiet-hours.test.ts tests/outbox.test.ts tests/reminders.test.ts
```

Coverage: window parsing/timezones/overnight/next-allowed calculations; outbox
validation, delivery, quiet-hours shifting and deferral, retry/backoff, max
attempts, permanent failures, cancel/retry/recovery, media, linked-draft
updates, combined worker tick; MCP scheduling/list/cancel, quiet-hours queued
direct sends, transient failure capture, `/api/outbox` and `/health`; reminder
store, no-reply satisfaction, due/complete/cancel transitions, MCP tools,
`get_inbox` due reminders and `/api/reminders`.
