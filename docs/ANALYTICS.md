# Analytics and health snapshots

`get_analytics` (MCP, `read` scope) and `GET /api/analytics` summarize a
WhatsApp MCP workspace over a lookback period. All metrics are computed from
local SQLite state: messages, chats, profiles, outbox, drafts, reminders and
periodic health snapshots. Nothing is sent to third parties.

## Request

```json
{ "tool": "get_analytics", "arguments": { "days": 30, "account": "default" } }
```

```http
GET /api/analytics?days=30&account_id=default
```

- `days`: 1–365, default 30. The window is `[now - days, now]`.
- `account`: optional account id/label/phone; `"all"` or omitted = every
  account.
- Day buckets are **UTC** (`YYYY-MM-DD`). The daily series fills every day in
  the window with zeros so charts have a continuous axis.
- `generated_at` and the period start/end are ISO strings.

## Response shape

```jsonc
{
  "generated_at": "2026-06-15T12:00:00.000Z",
  "period": { "days": 30, "start": "…", "end": "…", "day_bucket_timezone": "UTC" },
  "account_id": "default",
  "messages": { "total": 7, "received": 4, "sent": 3, "daily": [{ "date": "2026-06-05", "received": 1, "sent": 1 }] },
  "response_times": {
    "inbound_bursts": 3, "answered_bursts": 2, "response_rate": 66.7,
    "average_minutes": 25, "median_minutes": 25, "p90_minutes": 33
  },
  "chats": {
    "total": 3, "active_7d": 2, "awaiting_reply": 2,
    "stale_7d": 1, "stale_30d": 1, "unread_messages": 5
  },
  "busiest_chats": [
    { "account_id": "default", "chat_jid": "…", "chat_name": "Maya", "total": 6, "sent": 2, "received": 4, "last_active": "…" }
  ],
  "profiles": { "total": 1, "groups": 0, "needs_ai_refresh": 1, "with_pending_messages": 1 },
  "outbox": { "pending": 1, "sending": 0, "sent": 0, "failed": 0, "cancelled": 0 },
  "drafts": { "pending": 1, "approved": 0, "failed": 0, "sent": 0 },
  "reminders": { "due": 1, "pending": 0, "done": 0, "satisfied": 0 },
  "health": { "latest": { "accounts_connected": 0, "accounts_total": 1, "outbox_pending": 1, "…": "…" }, "history": [] },
  "insights": ["7 messages in the last 30 days (3 sent, 4 received)."]
}
```

## Metric definitions

### Messages

- `received` = stored messages with `from_me = 0` in the window; `sent` =
  `from_me = 1`; counts include media messages and outbound agent/draft/outbox
  messages saved by the bridge.
- `daily` sums to `total` for the same window.
- Messages stored before the window are excluded from message totals and the
  daily series, but are still considered for chat "latest" state (below).

### First-response times

Messages in the window are read per `(account, chat)` in timestamp order.

- An **inbound burst** starts at the first inbound message with no pending
  inbound burst in that chat.
- The first outbound message after a burst closes it and records
  `reply_delay = outbound.timestamp - first_inbound.timestamp`. Consecutive
  inbound messages count toward the same burst (delay measured from the first).
- `answered_bursts` = closed bursts; `inbound_bursts` = all bursts that started
  in the window (including unanswered ones); `response_rate` = answered /
  inbound × 100.
- `average_minutes`, `median_minutes` and `p90_minutes` are computed over
  answered bursts (linear-interpolated percentiles), rounded to one decimal.
- A reply sent before the window to an inbound burst before the window is not
  counted.
- This is a heuristic for first reply latency, not per-thread SLA; a burst that
  spans a long gap counts from its first message.

### Chats

For every `(account, chat)` with any stored message (not limited to the
window), the latest message determines:

- `total` — number of chats with any history;
- `awaiting_reply` — latest message is inbound (`from_me = 0`);
- `active_7d` — latest message within the last 7 days;
- `stale_7d` / `stale_30d` — latest message older than 7 / 30 days;
- `unread_messages` — inbound messages with `is_read = 0` in the account
  filter (stored flag, not WhatsApp's server unread count).

### Busiest chats

Top 5 chats by total messages in the period, with sent/received split, chat name
from the local `chats` table when available, and last activity. Ties sort by
latest activity.

### Profiles

Based on non-hidden `contact_profiles`: total, groups, `needs_ai_refresh`, and
`with_pending_messages`. Profile rows are global (not account-scoped), so these
counts are workspace-wide even when `account_id` is set.

### Outbox, drafts, reminders

- `outbox`: counts per status at call time (pending/sending/sent/failed/
  cancelled); `sent` is all-time, not limited to the period.
- `drafts`: pending/approved/failed/sent at call time (draft expiry uses the
  analytics clock).
- `reminders`: state counts after refreshing due/satisfied reminders: due,
  pending, done, satisfied (all-time).

### Health snapshots

The outbox worker's background tick records a snapshot every
`HEALTH_SNAPSHOT_INTERVAL_MS` (default 5 minutes, minimum 1 minute):

| Column | Meaning |
| :--- | :--- |
| `accounts_connected`, `accounts_total` | WhatsApp account statuses |
| `outbox_pending`, `outbox_failed` | Outbox counts |
| `reminders_due` | Due reminders |
| `drafts_pending` | Pending outbound drafts |

- Snapshots are kept for 90 days (older rows pruned on insert).
- `get_analytics` returns up to 500 snapshots in the requested period
  (`days` capped at 90 for history) in ascending time order, plus `latest`.
- If the worker is not running (`OUTBOX_ENABLED=false`), no new snapshots are
  recorded; existing history still appears.
- Current live counts are always available in authorized `/health` (`outbox`,
  `reminders`, `tasks`, `quiet_hours`), separate from snapshots.
- Tests or scripts can call `recordHealthSnapshot(now)` / `maybeRecordHealthSnapshot(now)`.

### Insights

A short list of human-readable observations derived from the metrics, for
example:

- message volume for the period;
- median first reply and response rate (or unanswered bursts);
- chats awaiting reply and stale 30+ days;
- profiles needing AI refresh;
- failed outbox items, due reminders, pending drafts;
- latest health snapshot account connectivity.

## Limitations

- No historical time series for response time/messages beyond raw messages;
  only health snapshots are stored over time.
- `sent`/`failed` outbox and draft counts are all-time, not period-scoped.
- Chat state uses local `is_read`/timestamps, not WhatsApp server receipts.
- Profiles are not account-scoped in the current schema.
- Analytics triggers the same lazy reminder refresh as other reads, which can
  transition reminders to `due` and emit events; it is otherwise read-only.

## Verification

```bash
node --import tsx --test tests/tasks-analytics.test.ts
```

Coverage includes deterministic message/response/chat/busiest/profile metrics,
period and account filtering, outbox/draft/reminder counts, health snapshots
and interval gating, MCP tool output, `/api/analytics`, `/health` additions and
MCP tool-scope classification.
