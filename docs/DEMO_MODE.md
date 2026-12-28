# Read-only demo showcase

A seeded, read-only mode for screenshots, demos, landing pages and testing the
CRM/MCP surface without connecting a WhatsApp account or touching real data.

## Quick start

```bash
npm run demo
```

This builds the project, launches the server with `DEMO_MODE=true` and seeds a
demo workspace into `./data/demo` (separate from `./data`). Open
`http://localhost:8080/profiles`. No login is required for the default public
read-only demo.

Useful environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `DEMO_MODE` | off | `true`/`1`/`on`/`yes`/`demo` enables read-only showcase behavior |
| `DEMO_STORAGE_DIR` | `./data/demo` | Dedicated demo data directory (never point at production data) |
| `DEMO_PORT` | `8080` | Port for `npm run demo` |
| `DEMO_RESET` | off | `true` wipes the demo tables and re-seeds on start |
| `CRM_PASSWORD` | empty | When set, the browser CRM requires login even in demo mode |
| `API_KEY` / `API_KEYS` | empty | When set, MCP/REST clients must present a key (still read-only) |

Docker (prebuilt image; seeds an empty `/data` automatically):

```bash
docker run --rm -p 8080:8080 -e DEMO_MODE=true -v whatsapp_demo:/data \
  ghcr.io/leonhelfinger/whatsapp-mcp:latest
```

With a bind mount instead of a named volume, the directory must be writable by
uid 1000 (`node` user). Remember `DEMO_MODE` disables WhatsApp sockets and
writes, so do not add it to a production deployment by accident.

## What is seeded

The deterministic demo workspace contains:

- **5 chats** (4 contacts + 1 group): Maya Berger, Tobias Kern, Nina Vogel,
  Hannah Vogel and Studio Nordlicht, with 24 messages over the last ~12 days.
  Some chats are awaiting a reply and some messages are unread.
- **Enriched profiles**: labels, custom tags, relationship, bio/facts, style,
  languages, ongoing topics, writing guidelines, pinned notes, sample replies
  and shared details.
- **Conversation memories** (lease question, invoice #2031, hike logistics,
  studio deadline).
- **Thread tasks**: one overdue, two open, one done.
- **Reminders**: one due, one pending (invoice follow-up in 2 days).
- **Drafts**: two pending outbound drafts (Maya, Nina) awaiting approval.
- **Outbox**: one scheduled message for Nina in ~6 hours.
- **Automation rule**: an enabled "Invoice triage" example (stored for
  inspection; automation execution is disabled in demo mode).
- **Semantic index**: local hash embeddings for all seeded messages and
  memories, so `semantic_search` works immediately offline.
- **Health snapshot** and pinned/muted workflow state.

Seeding is idempotent: if the demo store already has messages, it is skipped
unless `DEMO_RESET=true` (or `DEMO_SEED_FORCE=true`). A reset wipes the demo
tables (messages, chats, profiles, memories, tasks, reminders, drafts, outbox,
automation/webhook data, semantic vectors, health snapshots) in the configured
storage directory. Use a dedicated demo directory.

## What read-only means

`DEMO_MODE=true` enforces:

- **No WhatsApp sockets** — `SKIP_WHATSAPP_INIT` is implied.
- **MCP tools limited to read scope** — every session (even an admin/cookie
  session) gets `read` tools only. Calls to draft/send/admin tools return a
  `Permission denied ... requires the "..." scope` error. This includes sending,
  draft creation/approval, task/reminder/profile writes, semantic indexing,
  automation rules and webhooks.
- **REST mutations blocked** — every non-GET/HEAD/OPTIONS `/api/*` request
  returns `403 {"error":"Demo mode is read-only."}`. Auth endpoints
  (`/api/auth/*`) are exempt so login/logout still work.
- **No first-run password setup** — `POST /api/auth/setup` returns 403; with no
  `CRM_PASSWORD`/keys configured, `/api/auth/session` reports an authenticated
  open read-only demo (`{auth_required:false, authenticated:true, demo_mode:true}`),
  so the CRM opens directly instead of showing the setup screen. Set
  `CRM_PASSWORD` (and optionally `API_KEYS`) to require login; keys remain
  read-only.
- **Background writers disabled** — outbox delivery worker, automation engine,
  webhook dispatcher and WhatsApp health-alert sender do not start. The event
  bridge and in-memory push subscriptions still run.
- **No implicit writes from reads** — `get_unread_messages` ignores
  `mark_as_read: true`, semantic auto-indexing is disabled, and unknown
  profile reads do not auto-build a profile. Seeded reminders are already in a
  stable state; most reads perform no writes.
- **QR pairing disabled** — `/qr` redirects to `/profiles`.
- **UI indication and guard** — the `/profiles` shell receives
  `window.__DEMO_MODE__ = true`; the app shows a top banner and intercepts
  non-GET API calls with a "Demo mode is read-only" toast. Existing edit
  controls remain visible but do nothing beyond that toast.
- **`/health`** includes `demo_mode: true` in the detailed response.

Seed data is static; resetting restores the original state.

## Intended uses

- Share a public read-only CRM link or MCP demo endpoint (no keys needed for
  read access; apply network controls/rate limiting as needed).
- Take screenshots for docs/landing pages (README images mention a seeded demo
  workspace).
- Test read tools, analytics, semantic search and the approvals view without
  risking real conversations.
- Try the UI/Docker image: `docker run ... -e DEMO_MODE=true` seeds and serves
  in one step.

## Limitations

- Automation rules, webhooks, outbox, drafts approval, reminders, tasks and
  profile edits cannot be exercised in demo mode — they are read-only there.
- Draft creation/editing/approval needs a non-demo instance.
- The demo is not multi-tenant; anyone who can reach it can read the seeded
  data. It contains no real people or secrets, but still set
  `CRM_PASSWORD`/firewall if you need a private demo.
- `DEMO_SEED_FORCE=true` deletes data in `STORAGE_DIR`; only use it with a
  dedicated demo directory.

## Verification

```bash
node --import tsx --test tests/demo-mode.test.ts
```

Coverage: seeding counts/idempotency/reset, read tools allowed, write and
admin tools denied, semantic search over seeded index, unread not marked read,
unknown profile not created, REST GET allowed / mutations 403, setup disabled,
open demo session vs `CRM_PASSWORD` login flow, profile shell demo flag and
QR redirect.
