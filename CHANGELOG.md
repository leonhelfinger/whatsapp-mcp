# Changelog

All notable changes to WhatsApp MCP are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and releases use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.2.0] - 2026-12-29

Third tagged release: webhook bearer-token auth and per-account delivery
filters, message account attribution, CRM profile-list performance, dependency
upgrades (Express 5, zod 4, TypeScript 7, pino 10, MCP SDK) and deployment docs.

### Added

- Webhook bearer-token authentication: optional `bearer_token` on `create_webhook` / `update_webhook`. Deliveries send `Authorization: Bearer <token>` in addition to the existing HMAC signature headers; the token is stored in SQLite, never logged or returned (`has_bearer_token` only), and redirects are not followed on authenticated deliveries.
- Webhook `account_ids` allowlist: optional per-endpoint account filter enforced when events are queued and again before each delivery. Events from unlisted or missing accounts are never delivered; existing endpoints remain unfiltered. A DB migration adds `bearer_token` and `account_ids` to `webhook_endpoints`.
- Message attribution: every `wait_for_messages` result and formatted message now includes `account_id`, and message webhook payloads carry `account_id` both at the envelope level and inside `data`.

### Changed

- Upgraded dependencies: `@modelcontextprotocol/sdk` 1.32.3, `tsx` 4.23.16, `zod` 4.6.7, `express` 5.3.0 with `@types/express` 5.0.6, `typescript` 7.1.2 and `pino` 10.4.0. Refreshed CI GitHub Actions (`checkout@v7`, `setup-node@v7`, `upload-artifact@v7`, `codeql-action@v4`, Docker QEMU/Buildx/Login/Metadata/Build-Push actions and `github-script@v9`).
- Dependabot now ignores incompatible major updates: `@types/node` (runtime floor Node 20), `link-preview-js` 6 (requires Node >=22 and conflicts with Baileys' peer range) and `better-sqlite3` 13 (requires Node >=22 and conflicts with Baileys' peer range).
- Deployment docs: described a root-only systemd `EnvironmentFile` + drop-in for scoped API keys, CRM password, quiet hours and optional outbound confirmation.

### Fixed

- `wait_for_messages` with `account="all"` no longer returns messages without an account id, so clients can distinguish numbers and keep private accounts (for example `silke`) separate.
- CRM profile list performance (`GET /api/profiles`): replaced the full-message window-function scan with grouped per-chat aggregates plus an indexed latest-message lookup. On a copy of the production database (25.5k messages, 211 profiles) `listProfiles` runs in ~60 ms instead of the multi-second event-loop stall that could trip the watchdog when the CRM opened. Latest-message ties are now broken deterministically by `rowid` in both the list and single-profile paths.

## [2.1.0] - 2026-12-28

Second tagged release: restart-safe deploys, scoped access and draft approvals,
durable outbound scheduling, events/webhooks, tasks/analytics, automation rules,
semantic memory, and developer tooling (install wizard, demo mode, CI quality
gates).

### Added

- `npm run db:backup` and `npm run db:restore` scripts: online SQLite backup with an integrity check and message count, a guarded restore (`--confirm`) that saves the current database as `.pre-restore-<timestamp>.db` first, and a CI restore drill in `tests/backup-restore.test.ts`.
- `npm run smoke` post-deploy check covering `/health`, `/profiles`, and an MCP client session with `tools/list` plus required tools.
- GitHub-hosted `Uptime probe` workflow (every 15 minutes) that opens or updates an alert issue when the public `/health` endpoint fails and comments/closes it after recovery.
- `docs/BACKUPS.md` covering backups, restore, the smoke test and the external probe.
- Scoped per-client API keys via `API_KEYS` (`label:scopes:token`): hierarchical `read` < `draft` < `send` < `admin` scopes enforced per MCP tool and per REST method, session-to-key binding, admin-only QR/CRM mutations, and `auth_label` attribution on outbound audit rows. The legacy `API_KEY` still works as an admin key. See `docs/ACCESS_CONTROL.md`.
- Draft-and-confirm outbound sending: `create_outbound_draft`, `get_outbound_draft`, `list_outbound_drafts`, `update_outbound_draft`, `cancel_outbound_draft` and `send_outbound_draft` MCP tools; optional `OUTBOUND_CONFIRMATION=required` turns direct sends into drafts; draft expiry (`OUTBOUND_DRAFT_TTL_MS`), approval/rejection and failure states.
- CRM **Outbound approvals** view with pending badge, inline editing, approve-and-send, reject and live SSE updates, backed by `/api/outbound/drafts` routes (read keys can list; admin/browser sessions can mutate).
- Human edits to drafts are stored as `draft_edits` when the edited version is sent and exposed as `recent_human_edits` in `get_writing_brief` as few-shot style signals.
- `docs/ACCESS_CONTROL.md` and `docs/DRAFTS.md`.
- Quiet hours (`QUIET_HOURS_START`, `QUIET_HOURS_END`, `QUIET_HOURS_TZ`, overnight windows supported): immediate text/media sends, draft sends, scheduled messages and retries are deferred to the next allowed time instead of sending; reactions return `quiet_hours`; admin keys can explicitly bypass with `force_now: true`.
- Durable SQLite outbox with a background delivery worker: scheduled sends (`schedule_message`), quiet-hours deferrals, automatic capture and exponential-backoff retries of transient direct-send failures, permanent-failure handling (opt-outs, invalid media, max attempts), draft linkage, startup recovery of stuck items, audit entries (`outbox_delivery`) and profile refresh on delivery.
- Outbox MCP tools: `schedule_message`, `list_outbox`, `retry_outbox_item`, `cancel_outbox_item`; `list_outbox` reports quiet-hours status and per-status counts.
- Reminders: `create_reminder` (`time` or `no_reply` conditions), `list_reminders`, `complete_reminder`, `cancel_reminder`; no-reply reminders are satisfied by the first inbound message after creation and due reminders surface in `get_inbox` (`due_reminders_count`, `due_reminders`).
- Operator API routes `/api/outbox` (list, retry, cancel) and `/api/reminders` (list, complete, cancel); authorized `/health` now includes outbox counts, due reminder count and quiet-hours status.
- `docs/SCHEDULING.md` covering quiet hours, the outbox worker/retry rules, scheduled sends, reminders and their limits.
- Application event bus bridging live messages, profile/account updates, draft lifecycle, outbox delivery and reminders into one event stream (`message.received`, `message.sent`, `draft.*`, `outbox.*`, `reminder.*`, `profile.updated`, `account.updated`).
- MCP push subscriptions: `subscribe_events` (event names/wildcards, optional account and chat filters), `unsubscribe_events` and `get_event_subscription`. Matching events are pushed to the MCP session as standard `notifications/message` logging notifications (logger `whatsapp-mcp`, `data.event: "whatsapp_event"`), including over Streamable HTTP; subscriptions are session-bound and cleaned up on close.
- Signed HTTP webhooks: `webhook_endpoints` / `webhook_deliveries` tables, admin-only MCP tools `create_webhook`, `list_webhooks`, `update_webhook`, `delete_webhook`, `list_webhook_deliveries`, `retry_webhook_delivery`; JSON event POSTs with `X-Webhook-Event`, `X-Webhook-Id`, `X-Webhook-Timestamp`, `X-Webhook-Attempt` and `X-Webhook-Signature: sha256=HMAC-SHA256("<timestamp>.<raw body>")`; durable queued delivery with exponential backoff, max attempts, crash recovery and manual retry.
- `docs/EVENTS.md` with the event reference, receiver verification examples, push subscription client example, retry semantics and security notes.
- Thread-level tasks: `chat_tasks` table and MCP tools `create_task`, `list_tasks`, `update_task`, `complete_task`, `delete_task` (multiple tasks per chat, optional due date and assignee, open/done/cancelled states, overdue and completed filters); `get_inbox` now includes `open_tasks`, `open_tasks_count` and `overdue_tasks_count`; REST routes `/api/tasks` (GET read; POST/PATCH/complete/DELETE admin/browser); task events `task.created/updated/completed/deleted` for push/webhooks; `docs/TASKS.md`.
- Analytics: `get_analytics` MCP tool and `GET /api/analytics` with message totals/daily UTC series, first-response stats (average/median/p90, response rate), chat health (awaiting reply, active 7d, stale 7/30 days, unread), busiest chats, profile AI-refresh queue, outbox/draft/reminder counts, health snapshot history and human-readable insights; `docs/ANALYTICS.md`.
- Health snapshots: `health_snapshots` table recorded by the background worker every `HEALTH_SNAPSHOT_INTERVAL_MS` (default 5 min, kept 90 days) capturing account connectivity, outbox/reminder/draft counts; exposed in analytics.
- Authorized `/health` now also reports `tasks: { open, overdue }`.
- Automation rules (admin only): `automation_rules` + `automation_runs` tables, MCP tools `create_automation_rule`, `list_automation_rules`, `update_automation_rule`, `delete_automation_rule`, `test_automation_rule` (dry run) and `list_automation_runs`.
- Rule engine (`src/automations.ts`): live `message_received`/`message_sent` triggers, account scope, AND conditions (`text_contains`, `text_matches`, `chat_jid`/`chat_contains`, `sender_jid`/`sender_contains`, `is_group`, `has_media`), 1–10 actions (`set_workflow_task`, `pin_chat`, `mute_chat`, `snooze_chat`, `add_profile_tag`, `create_reminder`), `{text}`/`{sender_name}`/`{sender_jid}`/`{chat_jid}`/`{account_id}`/`{message_id}` placeholders, per-message dedupe, per-action applied/skipped/failed results and `automation.triggered` events. Rules never send WhatsApp messages.
- Message events now include `is_group` and `has_media` for conditions and integrations; `docs/AUTOMATIONS.md` documents triggers, conditions, actions, templates, dedupe, safety boundaries and limitations.
- Semantic memory: `semantic_embeddings` table plus local embedding provider (`hash-ngram-v1`, 384-dim feature-hashed word/bigram/character n-gram vectors, offline and deterministic) and optional OpenAI-compatible provider (`EMBEDDINGS_PROVIDER=openai`, `EMBEDDINGS_BASE_URL`, `EMBEDDINGS_MODEL`, `EMBEDDINGS_API_KEY`, `EMBEDDINGS_TIMEOUT_MS`).
- MCP tools `semantic_search` (read; cosine similarity over indexed messages and saved conversation memories, kind/chat/account/min-score filters, auto-indexes up to 200 recent items) and `index_semantic_memory` (draft; backfill/refresh with text-hash skip, force option and remaining counts).
- Semantic REST routes `GET /api/semantic/search`, `GET /api/semantic/status` (read) and `POST /api/semantic/index` (admin/browser), plus `docs/SEMANTIC_MEMORY.md` covering providers, indexing, thresholds, privacy and limitations.
- Repository quality automation: Dependabot for npm and GitHub Actions (weekly, grouped minor/patch updates), CodeQL `security-and-quality` analysis for JavaScript/TypeScript on push/PR/weekly schedule, and a `test:coverage` script plus CI coverage job with a workflow summary and `coverage.txt` artifact.
- CI Docker Compose smoke test: validates compose config, builds the image, starts the stack with `SKIP_WHATSAPP_INIT=true`, waits for `/health` and runs `scripts/smoke.mjs` inside the container; the image now includes `scripts/`. Compose passes `SKIP_WHATSAPP_INIT` and `DEMO_MODE` through.
- One-command install wizard: `node scripts/install.mjs` (or `npm run install:wizard`) detects Docker Compose vs Node.js, creates `.env` with fresh scoped API keys and a `CRM_PASSWORD` (mode 600, `--force` backs up), prepares the data directory, starts the service, waits for health, runs the smoke test, and supports `--compose`, `--node`, `--no-start`, `--env-only`, `--dir`, `--port` and `--reinstall`. Documented in `docs/INSTALL.md`.
- Read-only demo showcase: `npm run demo` builds and launches with `DEMO_MODE=true`, seeds a realistic workspace into `./data/demo` (24 messages across 5 chats, enriched profiles, memories, tasks, reminders, drafts, a scheduled outbox item, an example automation rule, semantic index, health snapshot; `DEMO_RESET=true` re-seeds). Demo mode skips WhatsApp sockets, workers and alert senders; restricts all MCP sessions to the read scope; returns 403 for REST mutations and first-run setup; disables QR, implicit unread marking, semantic auto-index and profile auto-build; injects a UI banner/read-only guard; and supports private demos via `CRM_PASSWORD`. Documented in `docs/DEMO_MODE.md`.

### Fixed

- Add `link-preview-js` 4.0.4 (Baileys 7.3's optional peer) so URL previews stop failing with `Cannot find package 'link-preview-js'`.
- Auto-deploy now stops the service before `npm ci` and the watchdog skips while that deploy lock is held, avoiding restart loops during dependency installs.
- The uptime probe now opens/updates its alert issue on failure and closes it after recovery (GitHub Actions had been implicitly adding `success()` to the step conditions, so the issue steps were skipped).

### Changed

- MCP tool count is now 72 (35 + 6 draft + 4 outbox/scheduling + 4 reminder + 3 push-subscription + 6 webhook + 5 task + 1 analytics + 6 automation + 2 semantic tools); server instructions explain confirmation mode, drafts, scoped-key permission errors, push subscriptions, webhooks, tasks, analytics, automation rules and semantic memory.
- CI now runs the Node 20/22 matrix, a Node 22 coverage job, and a Docker Compose smoke job; CodeQL and Dependabot are configured. Docker Compose and the release workflow automatically pick up the expanded CI checks.
- `outbound_audit` gained an `auth_label` column (auto-migrated) and `drafted` audit status.

## [2.0.0] - 2026-12-28

First tagged release.

### Added

- Streamable HTTP and SSE MCP server with 35 tools over multi-account WhatsApp.
- Per-contact and group writing profiles, style metrics, briefs and shared details.
- SQLite message history with FTS5 search, media viewing, reactions and local audio attachments.
- Browser CRM at `/profiles` with local QR pairing, Auth Wall, SSE live updates and outbound workflow state.
- Real-time `wait_for_messages` long-poll with a resumable cursor.
- Outbound safety: opt-outs, audit trail and delivery/read state.
- Conversation recall: message context, digests, search filters and durable notes.
- Inbox workflow: pin, mute, snooze, task, open/done and local mark-read.
- Health diagnostics, WhatsApp health alerts and USB-storage watchdog.
- GitHub Releases, multi-arch GitHub Container Registry images and automated release publishing.

### Fixed

- Baileys `markOnlineOnConnect` now defaults to `false` so phone notifications keep working.
- A successful AI profile update is no longer overwritten by a stale debounce timer.
- Successful MCP replies clear that chat's pending AI-refresh state.
- Baileys 7 LID-aware sending, auth-state recovery and startup error logging.

### Changed

- Upgraded to Baileys 7.3.0.
- Moved shared socket options into `src/whatsapp/socket-options.ts`.
