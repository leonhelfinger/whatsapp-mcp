# WhatsApp MCP

[![CI](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/ci.yml)
[![CodeQL](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/codeql.yml/badge.svg)](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/codeql.yml)
[![Latest release](https://img.shields.io/github/v/release/leonhelfinger/whatsapp-mcp?sort=semver)](https://github.com/leonhelfinger/whatsapp-mcp/releases/latest)
[![GHCR container](https://img.shields.io/badge/GHCR-whatsapp--mcp-2496ED?logo=github)](https://github.com/leonhelfinger/whatsapp-mcp/pkgs/container/whatsapp-mcp)
[![Node.js 20+](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=node.js&logoColor=white)](package.json)
[![MIT License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![M8ven Verified](https://m8ven.ai/badge/mcp/leonhelfinger-whatsapp-mcp-qdmez7?v=86f636b023a418c9ec3e77660cab6f1f&variant=verified)](https://m8ven.ai/mcp/leonhelfinger-whatsapp-mcp-qdmez7?s=readme)


A self-hosted WhatsApp MCP server with a contact intelligence CRM. It runs on Node.js 20+, TypeScript, Express, Baileys and SQLite, and exists for two reasons: generic LLM replies sound like a stranger, and single-socket WhatsApp bridges stop working once you add a second number.

The server combines multi-account WhatsApp access with per-contact writing profiles, local message history, on-demand media and message reactions, all exposed as 72 MCP tools.

![Contact Intelligence CRM showing a contact profile, writing style metrics and a six-month activity chart](docs/assets/profiles-crm.webp)

<sub>Screenshots use a seeded demo workspace.</sub>

## Architecture

```mermaid
flowchart LR
  C[MCP client] -->|Streamable HTTP or SSE| S[Express server]
  S --> T[72 MCP tools]
  S --> UI["CRM UI /profiles"]
  T --> P[Profile engine]
  T --> W[Baileys sockets]
  P --> D[(SQLite WAL)]
  W --> D
  W --> M[Media store]
```

- **Isolated accounts, one shared endpoint.** Each linked number gets its own Baileys socket and auth directory, but all accounts are reached through the same MCP URL: Streamable HTTP at `/mcp` and legacy SSE at `/sse`. Pass `account` (id, label, phone number, or `"all"` on read tools) to a tool; omitting it uses the primary account.
- **Local-first SQLite with indexed reads.** Messages, chats and profiles live in one SQLite database in WAL mode (`better-sqlite3`). A composite `(account_id, id)` message key stops the same WhatsApp message id from colliding across accounts, and an FTS5 index (kept in sync by triggers) backs `search_messages` with chat, `from_me`, `after` and `before` filters. The HTTP server binds before WhatsApp sockets and startup cleanup begin, so health checks answer while accounts connect.
- **Writing DNA, then a guarded merge.** `rebuild_contact_profile` derives length, capitalization, emoji and language metrics plus real reply samples from message history. `update_contact_profile` merges AI-authored updates while keeping user-locked `pinned_labels` and `pinned_notes` intact unless `allow_overwrite_pinned` is explicitly set.
- **Media decrypted only when requested.** `view_media` returns images and voice notes as MCP content blocks, text documents in full, and whole videos and PDFs as embedded resources. Audio is converted to MP3 when `ffmpeg` is on `PATH`; without it the original WhatsApp audio is returned. `download_media` still provides the file path and URL.
- **Hardening for an internet-facing process.** API keys use a constant-time compare; request logs redact `api_key` and other credential parameters; decrypted media is sent with `Cache-Control: private, no-store`; idle Streamable HTTP sessions expire after `MCP_SESSION_TTL_MS`; browser CORS is same-origin unless `CORS_ORIGIN` allows specific origins; per-IP requests are rate limited (`RATE_LIMIT_RPM`, default 120/min) with `Retry-After`.
- **Browser auth wall and local QR pairing.** `/profiles` is a public shell: with no valid session it shows the Auth Wall and makes zero profile, account or SSE requests. Login checks `CRM_PASSWORD` (or `API_KEY` as fallback) in constant time, or the first-run password created directly on the Auth Wall when neither env var is set (stored as a scrypt hash in SQLite), and sets an `HttpOnly; SameSite=Lax` HMAC-SHA256 `wa_crm_session` cookie that expires after `CRM_SESSION_TTL_MS` (default 7 days) and gains `Secure` behind HTTPS. Five failed logins per IP lock that IP for 15 minutes with `429` + `Retry-After`. Pairing QR codes are rendered locally at `/api/accounts/:id/qr.svg` (and inline on `/qr`) — no QR payload is sent to a third-party image host.

## The MCP loop

An agent calls `get_writing_brief` before drafting. The tool returns style metrics, writing guidelines, pinned notes, sample replies and recent messages. The agent can then call `get_chat_history`, `view_media` or `send_reaction`, and send text or media through `send_whatsapp_message` / `send_media` (both accept `reply_to_message_id` to quote a message).

![MCP trace showing get_writing_brief, get_chat_history, a style-matched draft and send_whatsapp_message](docs/assets/mcp-workflow.webp)

## Quick start

### One-command install

```bash
node scripts/install.mjs
```

From a checkout, the installer uses Docker Compose when available (otherwise Node.js), creates `.env` with fresh scoped API keys and a `CRM_PASSWORD`, prepares the data directory, starts the service, waits for `/health` and runs the smoke test. Use `--compose`, `--node`, `--no-start`, `--port` or `--dir` as needed. Details and manual paths: [`docs/INSTALL.md`](docs/INSTALL.md).

### Prebuilt container image

Tagged releases publish multi-arch images (`linux/amd64`, `linux/arm64`) to
GitHub Container Registry. Pin a release for production:

```bash
docker pull ghcr.io/leonhelfinger/whatsapp-mcp:2.2.0
WHATSAPP_MCP_VERSION=2.2.0 docker compose up -d --no-build
```

See [Releases](https://github.com/leonhelfinger/whatsapp-mcp/releases) for the
notes and digest. To build from source instead, use the command below.

### Docker Compose

```bash
cp .env.example .env
docker compose up -d --build
```

Open `http://localhost:8080/profiles`. If `CRM_PASSWORD` or `API_KEY` is set, sign in at the Auth Wall first; if both are empty, the first visit asks you to create a workspace password right in the browser. Then link a number via **QR pairing**. Data, WhatsApp auth keys and downloaded media persist in `./data`.

The default image does not include ffmpeg. To enable `view_media` audio → MP3 conversion in Docker, build with the optional ffmpeg layer:

```bash
INSTALL_FFMPEG=true docker compose up -d --build
```

### Node.js

Requires Node.js 20 or 22 and a C++ toolchain for `better-sqlite3`.

```bash
npm ci
cp .env.example .env
npm run build
npm start
```

For UI or API work without opening WhatsApp sockets:

```bash
SKIP_WHATSAPP_INIT=true npm run dev
```

### Read-only demo

```bash
npm run demo
```

Builds the project, seeds a realistic demo workspace into `./data/demo` and serves `http://localhost:8080/profiles` read-only: MCP tools are limited to the read scope, REST mutations return `403`, and WhatsApp sockets, outbox/webhook/automation workers and alert senders stay off. `DEMO_RESET=true npm run demo` re-seeds. See [`docs/DEMO_MODE.md`](docs/DEMO_MODE.md).

See [`docs/RELEASING.md`](docs/RELEASING.md) for the release process and
[`CHANGELOG.md`](CHANGELOG.md) for version history.

<details>
<summary>Linux host, systemd and Cloudflare Tunnel</summary>

- Clone to `/opt/whatsapp-mcp`, run `npm ci && npm run build`.
- Copy [`deploy/whatsapp-mcp.service`](deploy/whatsapp-mcp.service) to `/etc/systemd/system/`, set `STORAGE_DIR` and `PUBLIC_URL`, then `systemctl enable --now whatsapp-mcp`.
- Point a Cloudflare Tunnel (or any reverse proxy) at `http://127.0.0.1:8080` and set `PUBLIC_URL` to the public HTTPS URL.
- On Debian/Armbian, `apt-get install -y ffmpeg` enables MP3 conversion for `view_media`.

Full steps: [`deploy/README.md`](deploy/README.md).

</details>

## Connecting MCP clients

Streamable HTTP is the recommended transport for Claude Desktop, Claude Code and Cursor:

```json
{
  "mcpServers": {
    "whatsapp": {
      "url": "https://your-host.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_API_KEY" }
    }
  }
}
```

Legacy SSE clients use the same shape with `/sse`:

```json
{
  "mcpServers": {
    "whatsapp-sse": {
      "url": "https://your-host.example.com/sse",
      "headers": { "Authorization": "Bearer YOUR_API_KEY" }
    }
  }
}
```

All linked numbers share the same `/mcp` URL (or `/sse` for legacy clients); there are no per-account endpoints. Call `list_whatsapp_accounts` to see the accounts, then pass `account` (an account id, label or phone number) to any tool. Read tools accept `"all"`; sending tools need one account. When `account` is omitted, tools use the primary account.

Set `API_KEY` before exposing the server to protect `/mcp`, `/sse`, `/messages` and API clients. It is accepted as a Bearer token, `X-API-Key` header, or `?api_key=` parameter. For the browser CRM, set a dedicated `CRM_PASSWORD`: `/api/*`, `/media/*` and `/qr` accept a valid `wa_crm_session` cookie, while `/api/*` (except `/api/auth/*`) and `/media/*` return `401` and `/qr` redirects to `/profiles?next=/qr` without one. If `CRM_PASSWORD` is empty, `API_KEY` is the browser login fallback. Leaving both empty opens the first-run setup screen at `/profiles`, where you create the password in the browser (stored hashed in SQLite); the server logs a warning when `PUBLIC_URL` is non-localhost.

For several clients, use **scoped API keys** instead of one shared admin key: `API_KEYS=reader:read:TOKEN;assistant:read,draft,send:TOKEN;operator:admin:TOKEN` (format `label:scopes:token`, separated by `;`). Scopes are hierarchical (`read` < `draft` < `send` < `admin`) and are enforced per MCP tool and per REST method; every outbound audit row records the key label. When `API_KEYS` is set, also set `CRM_PASSWORD` so the browser CRM can log in. See [`docs/ACCESS_CONTROL.md`](docs/ACCESS_CONTROL.md) for the full scope matrix, examples and rotation notes.

Outbound sends can require human approval: set `OUTBOUND_CONFIRMATION=required` and `send_whatsapp_message` / `send_media` return a pending draft instead of sending. Agents can always use `create_outbound_draft` and send with `send_outbound_draft` (`confirm: true`). The CRM's **Outbound approvals** view lets a human edit, approve-and-send or reject drafts; edits are kept as writing-style signals for `get_writing_brief`. See [`docs/DRAFTS.md`](docs/DRAFTS.md).

Outbound deliveries are also paced and durable: **quiet hours** (`QUIET_HOURS_START`, `QUIET_HOURS_END`, `QUIET_HOURS_TZ`) defer immediate sends, scheduled messages and retries until the window ends; transient send failures (for example a disconnected account) are captured in a SQLite **outbox** and retried with exponential backoff. `schedule_message` sends text/media later, and `create_reminder` creates time-based or "no reply" follow-up reminders that surface in `get_inbox`. See [`docs/SCHEDULING.md`](docs/SCHEDULING.md).

For server-initiated integrations, MCP clients that support `notifications/message` can call `subscribe_events` and receive matching events (new messages, draft/outbox/reminder events) pushed by the server instead of polling. Admin keys can register signed HTTP webhooks (`create_webhook`) with HMAC-SHA256 signatures and automatic retries. See [`docs/EVENTS.md`](docs/EVENTS.md).

For follow-up work, **thread-level tasks** attach multiple tasks (title, notes, due date, assignee, status) to any chat; `get_inbox` surfaces open and overdue tasks alongside due reminders. **Analytics** (`get_analytics`, `/api/analytics`) summarize message volume, first-response times, awaiting/stale chats, busiest conversations, the profile AI-refresh queue, outbox/draft/reminder counts and health-snapshot history. See [`docs/TASKS.md`](docs/TASKS.md) and [`docs/ANALYTICS.md`](docs/ANALYTICS.md).

Admin keys can define **event-driven automation rules** (`create_automation_rule`): on live `message_received`/`message_sent` events matching text/regex, chat/sender, group or media conditions, they can set a workflow task, pin/mute/snooze a chat, add a profile tag or create a reminder, then emit `automation.triggered`. Rules **never send WhatsApp messages**; use `test_automation_rule` for a dry run and `list_automation_runs` to audit. See [`docs/AUTOMATIONS.md`](docs/AUTOMATIONS.md).

**Semantic memory** (`semantic_search`, `index_semantic_memory`) finds messages and saved conversation memories that sound like a natural-language query rather than exact keywords. It works offline out of the box with local hashed n-gram embeddings; point `EMBEDDINGS_PROVIDER=openai` at any OpenAI-compatible `/embeddings` endpoint for model-based vectors. Conversation summaries remain available through `get_conversation_digest`. See [`docs/SEMANTIC_MEMORY.md`](docs/SEMANTIC_MEMORY.md).

### Multiple numbers, one URL

![WhatsApp Accounts dialog showing the shared MCP URL, Connected, Connecting, Scan QR Code and Disconnected states and a local QR pairing view](docs/assets/multi-account.webp)

### Browser auth wall and local QR

Open `/profiles` without a session and you get the Auth Wall — password field with show/hide, Enter-to-submit, inline error and rate-limit states. If no password/API key is configured, the first visit shows **First-time setup** instead, with a confirm-password field: `POST /api/auth/setup` stores a scrypt-hashed password in `app_meta` and signs you in. `/api/auth/session` reports `{ auth_required, authenticated }` (plus `setup_required` before setup); `POST /api/auth/login` sets the signed cookie; `POST /api/auth/logout` clears it. To reset a lost password, set a new `CRM_PASSWORD` in the environment (it takes precedence) or remove the `crm_password_v1` row from `app_meta` and reload `/profiles`. The Lock/Sign-Out button in the rail calls logout. The UI's View Brief modal fetches the same payload as `get_writing_brief` and has a one-click **Copy JSON**; Recent Chat renders inline image thumbnails, audio players and reaction chips from cookie-authenticated `/media/:messageId` URLs.

![Contact Intelligence CRM Auth Wall](docs/assets/auth-wall.webp)

Pairing secrets never leave the server for a third-party image host: the accounts modal loads `/api/accounts/:id/qr.svg`, which renders the QR locally as SVG, and the `/qr` page embeds that same local SVG.

## MCP tools

Start with these:

| Tool | What it returns |
| :--- | :--- |
| `get_writing_brief` | One call for drafting: full profile, style metrics, guidelines, pinned notes, sample replies and recent messages |
| `get_unread_messages` | Unread incoming messages plus compact contact profiles |
| `view_media` | The actual attachment: image and audio content blocks, full text documents, complete video/PDF resources |
| `send_reaction` | Add an emoji reaction, or clear yours with an empty emoji |
| `send_whatsapp_message` | Send text to a contact, group or JID after fetching the writing brief; a successful reply auto-refreshes that chat's baseline and clears its pending AI refresh. With `OUTBOUND_CONFIRMATION=required`, creates a pending draft instead of sending |
| `send_media` | Send an image, video, audio or document from a local path or http(s) URL, optionally quoted or as a voice note; a successful reply also auto-refreshes that chat |
| `wait_for_messages` | Long-poll for the next incoming message with a resumable cursor instead of repeatedly calling the history feed |

<details>
<summary>Full MCP tool reference (72 tools)</summary>

**Accounts and sync**

| Tool | Purpose |
| :--- | :--- |
| `list_whatsapp_accounts` | Accounts, labels, phone numbers, connection state and the one shared MCP/SSE URL |
| `get_connection_status` | Current connection state and connected account counts |
| `sync_whatsapp_data` | Refresh participating groups and contact names from WhatsApp |
| `sync_chat_history` | Request chat history for one contact or group from the linked phone |
| `sync_all_chats_history` | Dispatch history requests for all active conversations |

**Messaging and media**

| Tool | Purpose |
| :--- | :--- |
| `get_unread_messages` | Unread incoming messages and compact profiles |
| `get_chat_history` | Last N messages for a contact or group, plus its compact profile |
| `get_recent_messages_feed` | Chronological feed across all chats |
| `wait_for_messages` | Long-poll for new messages (incoming only by default) with `chat`, cursor, account and timeout controls |
| `get_all_chat_history` | Grouped recent history for every active conversation |
| `search_messages` | FTS5 search over message text and sender names; filters: `chat`, `from_me`, `after`, `before`, `unanswered`, `has_media` |
| `list_recent_chats` | Recent chats and groups with last activity and unread count |
| `search_chats` | Search chat titles, phone numbers and JIDs |
| `list_groups` | Groups the connected account participates in |
| `download_media` | Decrypt and save an attachment; returns path, MIME type and URL |
| `view_media` | Return an attachment to the model as image/audio content or an embedded resource |
| `send_whatsapp_message` | Send a text message to a contact, group or JID |
| `send_media` | Send an image, video, audio or document from a local path or URL; supports `caption`, `file_name`, `mimetype`, `ptt` and `reply_to_message_id` |
| `send_reaction` | Add or remove an emoji reaction on a message |

**Outbound safety**

| Tool | Purpose |
| :--- | :--- |
| `get_message_delivery_status` | Last observed sent / delivered / read state for a message |
| `set_outbound_opt_out` | Block or unblock outbound messages to a contact or JID |
| `list_outbound_opt_outs` | List contacts blocked by the do-not-contact control |
| `list_outbound_audit` | Recent outbound action audit trail with result and message ID |

**Drafting and confirmation**

| Tool | Purpose |
| :--- | :--- |
| `create_outbound_draft` | Create a text or media draft without sending; resolves the recipient and returns a preview + next step |
| `get_outbound_draft` | Read one draft, its status and edit state |
| `list_outbound_drafts` | List drafts (`pending` by default, or `all`) |
| `update_outbound_draft` | Edit a pending draft's text/caption/recipient while keeping the original |
| `cancel_outbound_draft` | Cancel a pending draft |
| `send_outbound_draft` | Preview without `confirm: true`; sends an approved draft with `confirm: true` (optionally with edited text/caption) |

**Scheduling, delivery queue and reminders**

| Tool | Purpose |
| :--- | :--- |
| `schedule_message` | Schedule a text or media message for later (`send_at` or `in_minutes`); quiet hours are applied automatically |
| `list_outbox` | List durable outbox items (scheduled, quiet-hours deferred, retrying, failed) with counts and quiet-hours status |
| `retry_outbox_item` | Retry a failed/due outbox item now (or after quiet hours), resetting its attempt counter |
| `cancel_outbox_item` | Cancel a pending or failed outbox item |
| `create_reminder` | Create a time-based reminder, or a `no_reply` reminder tied to a chat that is satisfied by an inbound reply |
| `list_reminders` | List reminders (due first) with status, due time, chat and condition |
| `complete_reminder` | Mark a reminder done |
| `cancel_reminder` | Cancel a reminder |

**Push subscriptions and webhooks**

| Tool | Purpose |
| :--- | :--- |
| `subscribe_events` | Subscribe this MCP session to server-pushed events via `notifications/message` (default `message.received`; supports exact names, `message.*` wildcards, `*`, account and chat filters) |
| `unsubscribe_events` | Stop server pushes for this MCP session |
| `get_event_subscription` | Show the current subscription filters and available event types |
| `create_webhook` | Register a signed HTTP webhook endpoint for selected events; optional `bearer_token` (`Authorization: Bearer`) and `account_ids` allowlist; returns the signing secret once, never the bearer token |
| `list_webhooks` | List webhook endpoints (secrets and bearer tokens omitted; `has_secret` / `has_bearer_token` shown), account allowlist, enabled state and last success/failure times |
| `update_webhook` | Change a webhook's URL, event filters, account allowlist, description, enabled state, secret or bearer token |
| `delete_webhook` | Delete a webhook endpoint (pending deliveries are marked failed) |
| `list_webhook_deliveries` | Inspect webhook delivery attempts, status codes, errors and next retry times |
| `retry_webhook_delivery` | Retry a failed webhook delivery manually |

**Thread tasks**

| Tool | Purpose |
| :--- | :--- |
| `create_task` | Create a task on a chat with optional notes, due date and assignee |
| `list_tasks` | List tasks by chat/status (open, overdue, done, cancelled, all) with counts |
| `update_task` | Change a task's title, notes, due date, assignee or status |
| `complete_task` | Mark a task done |
| `delete_task` | Delete a task |

**Analytics**

| Tool | Purpose |
| :--- | :--- |
| `get_analytics` | Period analytics: daily message counts, first-response stats, chat health, busiest chats, profile refresh queue, outbox/drafts/reminders, health history and insights |

**Automation rules (admin only)**

| Tool | Purpose |
| :--- | :--- |
| `create_automation_rule` | Create a rule from a message trigger, AND conditions and safe local actions |
| `list_automation_rules` | List rules with trigger counts and last-run times |
| `update_automation_rule` | Edit rule name, description, scope, trigger, conditions, actions or enabled state |
| `delete_automation_rule` | Delete a rule (run history kept) |
| `test_automation_rule` | Dry-run a rule against a sample message (no writes or events) |
| `list_automation_runs` | Audit recent rule runs and applied action results |

**Semantic memory**

| Tool | Purpose |
| :--- | :--- |
| `semantic_search` | Similarity search over indexed messages and saved conversation memories, with kind/chat/account/min-score filters and automatic recent indexing |
| `index_semantic_memory` | Backfill or refresh embeddings for messages and memories (draft scope); reports remaining work and provider/index stats |

**Conversation recall and memory**

| Tool | Purpose |
| :--- | :--- |
| `get_conversation_digest` | One-call snapshot: counts, awaiting-reply state, recent messages, profile and saved notes |
| `get_message_context` | The messages immediately before and after one message |
| `save_conversation_memory` | Save a durable note for one conversation |
| `list_conversation_memories` | List saved notes for a chat or account |

**Inbox workflow**

| Tool | Purpose |
| :--- | :--- |
| `get_inbox` | Unread chats with awaiting-reply state, pins, mute/snooze filters and suggested next action |
| `update_chat_workflow` | Pin, mute, snooze, set a task and mark a chat open/done |
| `mark_chat_read` | Mark a chat's unread incoming messages read locally and clear its unread count |

**Contact profiles**

| Tool | Purpose |
| :--- | :--- |
| `get_contact_profile` | Full profile; creates a baseline from history if missing |
| `update_contact_profile` | Smart merge that preserves pinned labels and pinned notes |
| `list_contact_profiles` | Filter by label, query, group flag or `needs_ai_refresh` |
| `rebuild_contact_profile` | Recompute style metrics and reply samples from history |
| `get_writing_brief` | All-in-one drafting brief with profile, guidelines and recent context |

Chat, feed and search results attach each message's current `reactions` summary. Media message ids from any listing can be passed directly to `view_media`.

</details>

### Waiting for the next message

`wait_for_messages` keeps a tool call open for up to 55 seconds and returns as
soon as a matching message arrives. Incoming messages are matched by default.
Use `chat` to wait on one conversation, `include_from_me` for outgoing
messages, or `account` to select an account.

The response includes an opaque `cursor`. Pass it to the next call to pick up
any messages that arrived between calls before starting the next wait. A new
call without a cursor starts from the current time. Every returned message
includes `account_id`, including with `account: "all"`, so mixed-account
results can be attributed or filtered. Read the details in
[`docs/WAITING.md`](docs/WAITING.md).

### Outbound safety

Outbound sends now check a persistent opt-out list and write an audit entry. Send
results also include `delivery_state`, which is updated from Baileys delivery
and read receipts. See [`docs/OUTBOUND_SAFETY.md`](docs/OUTBOUND_SAFETY.md) for
the tools, storage details and limitations.

### Conversation recall and memory

Search now supports `unanswered: true` (incoming messages with no later reply
from you) and `has_media: true`. `get_message_context` returns the messages
around a search hit, and `get_conversation_digest` gives an agent a compact
conversation snapshot without replaying the full history. Agents can persist
useful facts with `save_conversation_memory`. See
[`docs/RECALL.md`](docs/RECALL.md).

### Inbox workflow

`get_inbox` returns a filtered, prioritized view of conversations. Per-chat
workflow fields live in SQLite: pin, mute, snooze until a timestamp, a task,
and an open/done status. Use `update_chat_workflow` to change them and
`mark_chat_read` to clear local unread counts. See
[`docs/WORKFLOW.md`](docs/WORKFLOW.md).

## Configuration

All runtime settings come from environment variables. Defaults match `.env.example` and `src/config.ts`.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `PUBLIC_URL` | `http://localhost:8080` | Base URL used in generated media links and SSE callbacks; an `https://` value also marks the session cookie `Secure` |
| `CORS_ORIGIN` | empty | Comma-separated browser origins. Empty means same-origin only; `*` allows any origin |
| `API_KEY` | empty | Bearer / `X-API-Key` / `?api_key=` secret for `/mcp`, `/sse`, `/messages` and API clients; also the browser login fallback when `CRM_PASSWORD` is empty |
| `API_KEYS` | empty | Per-client scoped keys: `label:scopes:token;...` where scopes are `read`, `draft`, `send`, `admin` (hierarchical). The legacy `API_KEY` remains an admin key. See `docs/ACCESS_CONTROL.md` |
| `OUTBOUND_CONFIRMATION` | `off` | `required` turns direct `send_whatsapp_message`/`send_media` calls into drafts and requires confirmation before sending |
| `OUTBOUND_DRAFT_TTL_MS` | `86400000` | Lifetime of a pending outbound draft in milliseconds (minimum 60000; default 24 hours) |
| `QUIET_HOURS_START` | empty | Local start time (`HH:MM`, 24-hour) of the daily quiet window; requires `QUIET_HOURS_END` |
| `QUIET_HOURS_END` | empty | Local end time of the quiet window; an end earlier than start is an overnight window |
| `QUIET_HOURS_TZ` | `UTC` | IANA timezone for quiet hours, for example `Europe/Vienna` |
| `OUTBOX_ENABLED` | `true` | Background outbox/scheduled-delivery worker; set `false` to disable it |
| `OUTBOX_POLL_INTERVAL_MS` | `10000` | How often the worker checks due deliveries and reminders |
| `OUTBOX_RETRY_BASE_MS` | `30000` | Base delay for exponential retry backoff (doubles per attempt, capped at 10 minutes) |
| `OUTBOX_MAX_ATTEMPTS` | `8` | Attempts before a transient outbox failure becomes permanently failed |
| `WEBHOOKS_ENABLED` | `true` | Dispatch queued webhook deliveries; set `false` to stop queueing and sending webhooks |
| `WEBHOOK_POLL_INTERVAL_MS` | `10000` | How often the webhook dispatcher checks due deliveries |
| `WEBHOOK_RETRY_BASE_MS` | `30000` | Base delay for webhook retry backoff (capped at 10 minutes) |
| `WEBHOOK_MAX_ATTEMPTS` | `5` | Attempts before a webhook delivery is marked failed |
| `WEBHOOK_TIMEOUT_MS` | `10000` | Per-attempt HTTP timeout for webhook deliveries |
| `HEALTH_SNAPSHOT_INTERVAL_MS` | `300000` | How often the worker records a health snapshot (1 minute – 24 hours; snapshots kept 90 days) |
| `EMBEDDINGS_PROVIDER` | `hash` | Semantic embedding backend: `hash` (offline hashed n-gram vectors) or `openai` (any OpenAI-compatible `/embeddings` endpoint) |
| `EMBEDDINGS_MODEL` | `text-embedding-3-small` (`openai`) | Model name sent to the OpenAI-compatible endpoint; ignored by `hash` |
| `EMBEDDINGS_BASE_URL` | `https://api.openai.com/v1` | Base URL for `EMBEDDINGS_PROVIDER=openai` (for example `http://localhost:11434/v1` for Ollama) |
| `EMBEDDINGS_API_KEY` | empty | Bearer token for the OpenAI-compatible endpoint (optional for local endpoints) |
| `EMBEDDINGS_TIMEOUT_MS` | `15000` | Per-request timeout for remote embeddings (1 s – 120 s) |
| `CRM_PASSWORD` | empty | Dedicated password for the `/profiles` browser Auth Wall. When empty, `API_KEY` is the fallback; if both are empty, the first visit to `/profiles` offers first-run password setup (stored as a scrypt hash in SQLite) |
| `CRM_SESSION_TTL_MS` | `604800000` | Lifetime of the signed `wa_crm_session` cookie in milliseconds (7 days by default) |
| `STORAGE_DIR` | `./data` | SQLite database, WhatsApp auth state and downloaded media |
| `OWNER_NAMES` | `Me` | Display names treated as your own when cleaning contact names |
| `OWNER_PHONES` | empty | Comma-separated self phone numbers excluded from phone recovery |
| `LOG_LEVEL` | `warn` | Shared pino logger level |
| `BACKFILL_LIMIT` | `100` | Chats checked for baseline profiling at startup |
| `MCP_SESSION_TTL_MS` | `1800000` | Idle Streamable HTTP MCP session TTL in milliseconds |
| `RATE_LIMIT_RPM` | `120` | Per-IP requests per minute for `/api`, `/mcp`, `/sse`, `/messages`, `/qr` and `/media`; `0` disables |
| `ALERT_WHATSAPP_TO` | empty | Comma-separated phone numbers/JIDs that receive WhatsApp health alerts; disabled when empty |
| `ALERT_WHATSAPP_ACCOUNT` | empty | Account id used to send health alerts; defaults to the first connected account |
| `ALERT_CHECK_INTERVAL_MS` | `60000` | How often health warnings are checked (minimum 5 seconds) |
| `INBOUND_SILENCE_ALERT_HOURS` | `24` | Warn after this many hours with no inbound message; `0` disables |
| `STATIC_SITE_DIR` | empty | Optional directory to serve at `/`; disabled when unset |
| `SKIP_WHATSAPP_INIT` | `false` | Skip WhatsApp socket connections for UI/API development |
| `DEMO_MODE` | `false` | Read-only seeded showcase mode; implies `SKIP_WHATSAPP_INIT`, limits MCP to read scope and blocks REST mutations. `npm run demo` sets it for you |
| `DEMO_SEED_FORCE` | `false` | Wipe and re-seed the demo workspace on startup (only use with a dedicated demo storage directory) |
| `INSTALL_FFMPEG` | `false` | Docker build arg only. `true` installs ffmpeg for `view_media` audio → MP3 |

## Troubleshooting

- **An account shows `open` but `send_whatsapp_message` returns `bad-request`.** The WebSocket is connected but Baileys 6.7.24 cannot fetch a Signal session for a new recipient on LID-enabled accounts. Upgrade to `@whiskeysockets/baileys` `^7.3.0` (the current dependency), restart, and retry — no re-pairing or recipient reformatting is needed.
- **An account is stuck `connecting` after the upgrade with `AuthFileCorruptError`.** The server moves its corrupt auth directory to `auth_info.corrupt-<timestamp>` and starts fresh QR pairing.
- **The phone stops showing WhatsApp notifications while the MCP bridge is connected.** Baileys defaults `markOnlineOnConnect` to `true`, which announces the linked device as available and makes WhatsApp suppress phone push notifications. Every account socket now sets it to `false` so MCP/CRM still receive messages while phone notifications keep working.
- **The “Needs AI refresh” badge is visible and clicking it does nothing.** It is a status, not a button. Your MCP/AI client needs to call `update_contact_profile` for that contact; the server deliberately has no built-in model. See [`docs/AI_REFRESH.md`](docs/AI_REFRESH.md) for the flag lifecycle and the stale-timer fix.

See [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) for the exact log signatures, self-send verification, backup commands and manual recovery steps.

See [`docs/MONITORING.md`](docs/MONITORING.md) for health diagnostics, warning fields and WhatsApp alert delivery.
See [`docs/BACKUPS.md`](docs/BACKUPS.md) for backup/restore commands, the smoke test and the external uptime probe.
See [`docs/ACCESS_CONTROL.md`](docs/ACCESS_CONTROL.md) for scoped API keys and [`docs/DRAFTS.md`](docs/DRAFTS.md) for the draft-and-confirm workflow.
See [`docs/SCHEDULING.md`](docs/SCHEDULING.md) for quiet hours, the durable outbox, scheduled sends and reminders.
See [`docs/EVENTS.md`](docs/EVENTS.md) for the event reference, MCP push subscriptions and signed webhooks.
See [`docs/TASKS.md`](docs/TASKS.md) for thread-level tasks and [`docs/ANALYTICS.md`](docs/ANALYTICS.md) for metrics and health snapshots.
See [`docs/AUTOMATIONS.md`](docs/AUTOMATIONS.md) for event-driven automation rules and their safety boundaries.
See [`docs/SEMANTIC_MEMORY.md`](docs/SEMANTIC_MEMORY.md) for embedding providers, indexing, search and privacy notes.
See [`docs/INSTALL.md`](docs/INSTALL.md) for the one-command installer and manual install paths, and [`docs/DEMO_MODE.md`](docs/DEMO_MODE.md) for the read-only demo showcase.

## Testing

```bash
npm run typecheck && npm run build && npm test
npm run test:coverage   # Node built-in coverage report (same suite)
```

Tests use Node's built-in test runner (`node --import tsx --test`) and cover parsing, SQLite/profile behaviour, FTS5 search, message migration, browser auth wall/session cookies and brute-force lockout, local QR SVG, media content blocks, outbound media, quoted replies, reactions, session expiry, rate limiting, HTTP hardening, scoped API keys, draft/confirm sending and edit signals, quiet hours, outbox retries/deferral, reminders, thread tasks, analytics/health snapshots, automation rules, semantic embeddings/search, event bridge/webhook signing, bearer tokens, account allowlists and retries, MCP push subscriptions (including Streamable HTTP), install-wizard env generation, demo-mode seeding/read-only guards, backups/restore and the uptime probe logic.

CI runs the suite on **Node 20 and 22**, plus:

- a **coverage** job (`npm run test:coverage`) that writes a summary to the workflow run and uploads `coverage.txt` as an artifact;
- a **Docker Compose smoke test** that builds the image, starts the stack with `SKIP_WHATSAPP_INIT=true`, waits for `/health` and runs `scripts/smoke.mjs` inside the container;
- the **CodeQL** workflow (`security-and-quality` queries for JavaScript/TypeScript) on pushes, pull requests and a weekly schedule;
- **Dependabot** updates for npm and GitHub Actions (weekly, grouped minor/patch updates).

The `Release` workflow reuses the CI workflow before publishing multi-arch GHCR images and GitHub Releases. See [`docs/RELEASING.md`](docs/RELEASING.md).

## Disclaimer

This project uses the community `@whiskeysockets/baileys` library to talk to WhatsApp Web's multi-device protocol. It is not affiliated with or endorsed by WhatsApp or Meta. Keep `STORAGE_DIR` private and set `CRM_PASSWORD` (browser login) and/or `API_KEY` whenever the server is reachable beyond localhost. Use it at your own risk.

## License

[MIT](LICENSE)
