# Events, MCP push subscriptions and webhooks

WhatsApp MCP emits application events for messages, drafts, outbox delivery,
reminders, profile updates and accounts. Events drive two integrations:

1. **MCP push subscriptions** — the server pushes matching events to a
   connected MCP session as standard `notifications/message` logging
   notifications, so an agent does not have to poll `wait_for_messages`.
2. **Signed HTTP webhooks** — admin-configured endpoints receive a JSON `POST`
   per matching event with an HMAC-SHA256 signature and automatic retries.

Both are opt-in at use time; no webhook endpoint exists until an admin creates
one, and no events are pushed to a session until it calls `subscribe_events`.

## Event types

| Event | Emitted when | `account_id` / `chat_jid` | `data` highlights |
| :--- | :--- | :--- | :--- |
| `message.received` | An inbound WhatsApp message is stored | account / chat JID | `account_id`, `message_id`, `sender_jid`, `sender_name`, `text`, `timestamp`, `from_me: false`, `is_group`, `has_media` |
| `message.sent` | An outbound message is stored (direct, draft or outbox) | account / chat JID | `account_id`, `message_id`, `sender_jid`, `sender_name`, `text`, `timestamp`, `from_me: true`, `is_group`, `has_media` |
| `draft.created` | A draft is created via MCP or a confirmation-required direct send | account / recipient JID | `draft_id`, `action: "created"`, `status`, `kind` |
| `draft.updated` | A pending draft is edited | account / recipient JID | `draft_id`, `action: "updated"`, `status` |
| `draft.approved` | A draft is approved (CRM or the quiet-hours send path) | account / recipient JID | `draft_id`, `action: "approved"` |
| `draft.sent` | A draft is delivered | account / recipient JID | `draft_id`, `action: "sent"`, `status: "sent"` |
| `draft.rejected` | A draft is rejected | account / recipient JID | `draft_id`, `action: "rejected"` |
| `draft.cancelled` | A draft is cancelled | account / recipient JID | `draft_id`, `action: "cancelled"` |
| `draft.failed` | Sending a draft failed | account / recipient JID | `draft_id`, `action: "failed"` |
| `outbox.queued` | A message is added to the durable outbox (quiet hours, retry capture, schedule) | account / recipient JID | `outbox_id`, `reason`, `kind`, `scheduled_for`, `next_attempt_at`, `draft_id` |
| `outbox.sent` | The outbox worker delivered an item | account / recipient JID | `outbox_id`, `message_id`, `reason`, `kind`, `draft_id` |
| `outbox.failed` | An outbox item failed permanently or exhausted attempts | account / recipient JID | `outbox_id`, `attempts`, `error`, `permanent`, `reason`, `draft_id` |
| `reminder.due` | A reminder moved from `pending` to `due` | account / chat JID | `reminder_id`, `message`, `condition`, `due_at` |
| `reminder.satisfied` | A `no_reply` reminder saw an inbound reply | account / chat JID | `reminder_id`, `message`, `condition`, `due_at` |
| `task.created` | A thread task is created | account / chat JID | `task_id`, `title`, `due_at`, `assigned_to`, `status` |
| `task.updated` | A task is edited (not a transition to done) | account / chat JID | `task_id`, `title`, `status`, `due_at`, `assigned_to`, `previous_status` |
| `task.completed` | A task moves to `done` | account / chat JID | `task_id`, `title`, `status`, `due_at`, `assigned_to`, `previous_status` |
| `task.deleted` | A task is deleted | account / chat JID | `task_id`, `title`, `status` |
| `profile.updated` | A contact/group profile was updated or rebuilt | account / profile JID | profile payload (`jid`, `account_id`, `needs_ai_refresh`, ...) |
| `account.updated` | A WhatsApp account connection state changed | account / `null` | status payload (`accountId`, `connected`, `state`, ...) |
| `automation.triggered` | An automation rule matched a message event | account / chat JID | `rule_id`, `rule_name`, `event_id`, `trigger`, `event_key`, `actions` (`[{type, status, detail?}]`) |

Envelope delivered to both push subscribers and webhooks:

```json
{
  "id": "evt_2f8a3c1b9d4e5f6a7b8c",
  "type": "message.received",
  "timestamp": 1767000000000,
  "account_id": "default",
  "chat_jid": "15551234567@s.whatsapp.net",
  "data": {
    "account_id": "default",
    "message_id": "ABCDEF123456",
    "sender_jid": "15551234567@s.whatsapp.net",
    "sender_name": "Maya",
    "text": "Are we still on for tomorrow?",
    "timestamp": 1767000000000,
    "from_me": false
  }
}
```

Event names can be filtered exactly or with prefix wildcards:
`message.*`, `draft.*`, `outbox.*`, `reminder.*`, `task.*`, or `*` for everything.
Webhook filters accept only real event names/prefixes; push subscriptions
reject unknown names with an error.

> Messages stored in bulk during initial history sync or backfill may not emit
> live events; events are driven by live message/profile updates. Profile
> rebuilds during startup may emit `profile.updated`.

## MCP push subscriptions

Tools (minimum scope `read`):

| Tool | Purpose |
| :--- | :--- |
| `subscribe_events` | Subscribe this MCP session. Arguments: `events` (default `["message.received"]`; supports wildcards), optional `account` (default primary; `"all"` for every account), optional `chat` (name, phone, group or JID) |
| `unsubscribe_events` | Remove this session's subscription |
| `get_event_subscription` | Show current filters and the available event types |

Behaviour:

- One subscription per MCP session (server instance). Calling `subscribe_events`
  again replaces the previous subscription.
- Subscriptions are in-memory and end when the server/session closes; reconnect
  and subscribe again after a client restart. `get_event_subscription` reports
  `subscribed: false` when none is active.
- Matching events are sent via `server.sendLoggingMessage`:
  - `method`: `notifications/message`
  - `params.level`: `"info"`
  - `params.logger`: `"whatsapp-mcp"`
  - `params.data`: `{ "event": "whatsapp_event", ...eventEnvelope }`
- Delivery is best-effort; if a send fails the subscription is dropped rather
  than retried. Use webhooks for durable, retried delivery.
- Works over Streamable HTTP (`/mcp`), SSE (`/sse`) and the in-memory transport;
  the MCP client must register a notification handler for
  `notifications/message` (and should not set a logging level that filters out
  `info`).

Client example (TypeScript, MCP SDK):

```ts
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const client = new Client({ name: 'my-agent', version: '1.0.0' });
client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
  const params = notification.params;
  if (params.logger !== 'whatsapp-mcp') return;
  const push = params.data as { event: string; type: string; account_id: string | null; chat_jid: string | null; data: Record<string, unknown> };
  if (push.event !== 'whatsapp_event') return;
  console.log('WhatsApp event:', push.type, push.chat_jid, push.data);
});

await client.connect(
  new StreamableHTTPClientTransport(new URL('https://whatsapp.example.com/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer YOUR_SCOPED_KEY' } },
  })
);
await client.callTool({ name: 'subscribe_events', arguments: { events: ['message.received', 'draft.sent'] } });
```

Use `wait_for_messages` for long-polling when the client cannot handle
notifications. Every message it returns carries `account_id` (including when
`account` is `"all"`), so mixed-account results can be attributed to the
receiving number or filtered client-side. To keep an account out of webhook
deliveries, set the webhook's `account_ids` allowlist.

## Signed webhooks

All webhook tools require the **admin** scope (or a browser session for future
REST routes; the current management interface is MCP tools).

| Tool | Purpose |
| :--- | :--- |
| `create_webhook` | `{ url, events?, account_ids?, description?, secret?, bearer_token? }` → creates an enabled endpoint and returns its **secret once** plus signature details; optional bearer token adds `Authorization: Bearer <token>`, and `account_ids` limits delivery |
| `list_webhooks` | List endpoints; secrets and bearer tokens are omitted (`has_secret`, `has_bearer_token`), and `account_ids` shows the active allowlist |
| `update_webhook` | Change `url`, `events`, `account_ids`, `description`, `enabled`, rotate `secret`, or set/clear `bearer_token` (`null` or `""` clears it; `account_ids: []` or `null` clears the allowlist) |
| `delete_webhook` | Delete the endpoint; pending/delivering deliveries are marked failed |
| `list_webhook_deliveries` | Inspect deliveries (`webhook_id`, `status`, `limit`), including event payload, attempts, response status, error, next retry |
| `retry_webhook_delivery` | Reset a failed delivery to pending (attempts cleared) |

Validation:

- `url` must be `http://` or `https://` (≤ 2048 chars).
- `events` defaults to `["*"]`; entries must be known event names or valid
  prefix wildcards (`message.*`). Unknown names are rejected.
- A generated secret starts with `whsec_`; a custom secret must be at least 16
  characters. Rotate by passing a new `secret`; old signatures stop verifying
  immediately.
- `bearer_token` is optional: visible ASCII with no whitespace or CR/LF, at
  most 4096 characters. When set, every delivery includes
  `Authorization: Bearer <token>`; it is never logged or returned (only
  `has_bearer_token: true/false`).
- `account_ids` is an optional allowlist of WhatsApp account ids (for example
  `default`, `old-indo`, `new-indo`, `swiss-work`). When set, an event is
  queued/delivered only if its `account_id` is non-empty and listed; events
  with a missing or unknown account are never delivered. Omit it, pass `null`
  or `[]` to allow every account. Existing endpoints migrated from earlier
  versions have no filter and keep working.
- Multiple endpoints may subscribe to the same events; each gets its own
  delivery and signature.

### Request format

```http
POST /your/hook HTTP/1.1
Content-Type: application/json
User-Agent: whatsapp-mcp-webhooks/1.0
X-Webhook-Id: whd_...
X-Webhook-Event: message.received
X-Webhook-Timestamp: 1767000000
X-Webhook-Attempt: 1
X-Webhook-Signature: sha256=<hex>
Authorization: Bearer <token>
```

The body is the JSON event envelope shown above.

`Authorization` is sent only when the endpoint has a `bearer_token`
configured. The HMAC headers are sent in every case and are unchanged
(`X-Webhook-Signature: sha256=<hex>` over `<timestamp>.<raw body>`).

Signature: `hex(HMAC_SHA256(secret, timestamp + "." + rawBody))`, where
`timestamp` is the value of `X-Webhook-Timestamp` (Unix seconds). Verify against
the **raw** request body, compare with a constant-time function, and reject old
timestamps if replay protection matters to your receiver.

Receiver example (Node.js):

```ts
import crypto from 'node:crypto';
import express from 'express';

const app = express();
app.post('/hook', express.raw({ type: 'application/json' }), (req, res) => {
  const timestamp = String(req.headers['x-webhook-timestamp'] || '');
  const raw = req.body.toString('utf8');
  const expected = 'sha256=' + crypto
    .createHmac('sha256', process.env.WHATSAPP_WEBHOOK_SECRET!)
    .update(`${timestamp}.${raw}`)
    .digest('hex');
  const provided = String(req.headers['x-webhook-signature'] || '');
  const ok = provided.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
  if (!ok) return res.status(401).send('bad signature');
  const event = JSON.parse(raw);
  console.log(event.type, event.data);
  res.status(200).send('ok');
});
```

### Delivery, retries and recovery

- `create_webhook` returns `enabled: true`. Events are matched against enabled
  endpoints; each match inserts a `webhook_deliveries` row (`status: "pending"`)
  at event time. `initWebhooks()` (started in `src/index.ts`) wires the event
  bus to the queue.
- A dispatcher runs every `WEBHOOK_POLL_INTERVAL_MS` (default 10 s, plus one
  tick ~2 s after startup) and claims due rows atomically
  (`pending` → `delivering`).
- `2xx` → `delivered`, with `response_status`, `delivered_at` and
  `webhook_endpoints.last_success_at` recorded.
- Non-2xx or network/timeout errors → retried with exponential backoff
  `min(10 min, WEBHOOK_RETRY_BASE_MS × 2^attempts)` until
  `WEBHOOK_MAX_ATTEMPTS` (default 5), then `failed`.
- A failed delivery can be retried with `retry_webhook_delivery`; pending
  deliveries cannot be cancelled via a tool (delete the endpoint to fail them).
- Deleting or disabling an endpoint fails its pending deliveries.
- `account_ids` is enforced twice: events from an unlisted/missing account are
  not queued at all, and every claimed delivery is re-checked against the
  endpoint's current allowlist before any HTTP request is made. A queued
  delivery that no longer matches after an allowlist edit is marked `failed`
  with an `Account filter excluded delivery ...` error and is never sent.
- When `bearer_token` is configured, redirects are **not** followed; a `3xx`
  response fails the attempt (and is retried/failed like any other non-2xx),
  so the token is never forwarded to a redirect target. Configure the final
  receiver URL. Endpoints without a bearer token keep the default redirect
  behaviour.
- Rows left `delivering` by a crash for more than 2 minutes are reset to
  `pending` on dispatcher startup. Delivery is therefore **at-least-once**;
  receivers should deduplicate on `X-Webhook-Id` / event `id`.
- Ordering is not guaranteed across retries.
- Set `WEBHOOKS_ENABLED=false` to stop queueing and dispatching webhooks.

### Security notes

- Endpoint URLs are operator-configured (admin scope). The server does **not**
  block private/internal addresses, so treat webhook creation as equivalent to
  letting an admin make the server POST to arbitrary URLs. Do not grant the
  admin scope to untrusted agents.
- Secrets are stored in the SQLite database (`webhook_endpoints.secret`) and
  returned only at creation; protect `STORAGE_DIR` and backups accordingly.
- Bearer tokens are stored alongside the secret in
  `webhook_endpoints.bearer_token`, are never logged, and are not returned by
  `create_webhook`, `list_webhooks` or `update_webhook` — only
  `has_bearer_token` is exposed. Protect `STORAGE_DIR` and backups accordingly.
- Use `account_ids` on every webhook that should not receive messages from a
  private account.
- Use HTTPS endpoints and verify signatures. Timestamps are seconds; the server
  sends a fresh timestamp per attempt.
- Webhook payloads include message text and metadata; only send them to trusted
  receivers.

## Environment

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `WEBHOOKS_ENABLED` | `true` | Queue and dispatch webhook deliveries |
| `WEBHOOK_POLL_INTERVAL_MS` | `10000` | Dispatcher tick interval (1 s – 5 min) |
| `WEBHOOK_RETRY_BASE_MS` | `30000` | Base retry backoff (1 s – 1 h) |
| `WEBHOOK_MAX_ATTEMPTS` | `5` | Attempts before failure (1 – 20) |
| `WEBHOOK_TIMEOUT_MS` | `10000` | Per-attempt HTTP timeout (1 s – 60 s) |

## Limitations

- No REST routes for webhook management yet; admin MCP tools are the interface.
- No event replay/backfill beyond queued deliveries and manual delivery retry.
- Push subscriptions are ephemeral (session-bound) and best-effort.
- Automation rules are described in [`AUTOMATIONS.md`](AUTOMATIONS.md). They
  listen only to `message.received`/`message.sent`, so `automation.triggered`
  cannot re-trigger rules; it is available to webhooks and push subscribers.

## Verification

```bash
node --import tsx --test tests/events-webhooks.test.ts tests/push-subscriptions.test.ts
```

Coverage: event filter matching; message/draft/outbox/reminder event
emissions; endpoint validation/CRUD; signed delivery headers and body; HMAC
verification; bearer-token delivery, non-disclosure and redirect refusal;
`account_ids` allowlist enforcement (including silke and unknown accounts);
schema migration of existing endpoints; event filtering; retry/backoff;
permanent failure + manual retry; disabled endpoints/deletion; stuck delivery
recovery; push subscription filters (events, account, chat), wildcards,
unsubscribe; real Streamable HTTP push notifications; admin webhook MCP tools;
`account_id` attribution in message events and `wait_for_messages`.
