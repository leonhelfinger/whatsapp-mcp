# Scoped API keys and access control

WhatsApp MCP can be exposed to several agents or people at once. Instead of
sharing one all-powerful `API_KEY`, give each client its own labelled key with
only the scopes it needs.

## Configure keys

Set `API_KEYS` in the environment (or `.env`):

```bash
API_KEYS=reader:read:REPLACE_WITH_A_LONG_RANDOM_TOKEN;assistant:read,draft,send:REPLACE_WITH_ANOTHER_LONG_TOKEN;admin:read,draft,send,admin:REPLACE_WITH_A_THIRD_LONG_TOKEN
CRM_PASSWORD=REPLACE_WITH_A_BROWSER_PASSWORD
```

Format: `label:scopes:token`, entries separated by semicolons (`;`) or
newlines. Generate tokens with a password manager or `openssl rand -hex 24`
and keep them out of git.

Rules:

- **Labels** are non-secret identifiers used in audit entries
  (`[A-Za-z0-9_.-]+`), for example `reader`, `assistant` or `crm-bot`.
- **Scopes** are a comma-separated list of `read`, `draft`, `send`, `admin`.
- **Tokens** must be at least 8 characters; use 32+ random characters.
- Malformed, duplicate or short entries are ignored. Ignored entries never
  turn authentication off.
- The legacy `API_KEY` is still accepted and always acts as an **admin** key
  labelled `api-key`.

Keys are environment-managed: to rotate or revoke one, update `API_KEYS` and
restart/redeploy the service. There is no runtime key-creation API yet.

## Scope hierarchy

Scopes are hierarchical, so a higher scope includes the lower ones:

| Scope | Includes | Use it for |
| :--- | :--- | :--- |
| `read` | — | Research/recall agents and dashboards: reading chats, profiles, media, inbox, analytics, tasks, drafts, outbox, reminders, semantic search and audit logs; subscribing to MCP push events |
| `draft` | `read` | Agents that update profiles/notes/workflow, create or edit outbound drafts, manage reminders and thread tasks, build semantic indexes, but never send |
| `send` | `read`, `draft` | The normal personal assistant: draft, confirm and send WhatsApp messages, media and reactions, schedule/retry outbox items, manage opt-outs |
| `admin` | `read`, `draft`, `send` | Operators: history sync, CRM mutations, QR pairing, webhook management, automation rules, future key management |

A key created with `assistant:read,draft,send` therefore also has `read` and
`draft`. `admin` implies all four scopes.

## What each scope allows

MCP tools check the caller's scope **when the tool is called** (not only when
the tool list is fetched). A denied call returns:

```text
Permission denied: tool "send_whatsapp_message" requires the "send" scope.
API key "reader" has scopes: read. Ask the operator for a key with the "send" scope.
```

| Capability | Minimum scope |
| :--- | :--- |
| Read messages, chats, profiles, recall/memory, inbox, media, delivery status, audit, opt-outs, drafts, outbox, reminders, tasks and analytics; `wait_for_messages`; `get_writing_brief`; `get_analytics` | `read` |
| Subscribe to MCP push events (`subscribe_events`, `unsubscribe_events`, `get_event_subscription`) | `read` |
| Update contact profile, rebuild baseline, save conversation memory, update chat workflow, mark chat read; create/complete/cancel reminders | `draft` |
| Create, edit, cancel outbound drafts; edit a draft via CRM for browser sessions | `draft` |
| Create, update, complete and delete thread tasks (`create_task`, `update_task`, `complete_task`, `delete_task`) | `draft` |
| Build/refresh the semantic index (`index_semantic_memory`; `POST /api/semantic/index`) | `draft` / admin for REST |
| Semantic search (`semantic_search`; `GET /api/semantic/search`, `GET /api/semantic/status`) | `read` |
| Send text/media/reactions, send or confirm outbound drafts, schedule messages, retry/cancel outbox items, set/clear outbound opt-outs | `send` |
| `sync_whatsapp_data`, `sync_chat_history`, `sync_all_chats_history` | `admin` |
| Webhook management (`create_webhook`, `list_webhooks`, `update_webhook`, `delete_webhook`, `list_webhook_deliveries`, `retry_webhook_delivery`) | `admin` |
| Automation rules (`create_automation_rule`, `list_automation_rules`, `update_automation_rule`, `delete_automation_rule`, `test_automation_rule`, `list_automation_runs`) | `admin` |
| Any new/unclassified tool | `admin` (safe default) |

REST routes follow the same model:

- `GET /api/outbound/drafts`, `GET /media/:messageId`, `GET /api/profiles`,
  `GET /api/search` and other **read** requests accept a `read` key.
- **Mutating** `/api/*` requests (approve/reject drafts, profile edits, account
  management, `/qr` pairing) require an `admin` key or a browser session.
- The public `/health` endpoint stays reachable without a key but only exposes
  basic fields; present any valid key to see detailed diagnostics.
- `/mcp`, `/sse`, `/messages`, `/` with a session id and `/api/*` require a key
  (or a browser session for the CRM routes).

## Transport and tokens

Send a key as a Bearer token, `X-API-Key`, or `?api_key=` (query strings are
redacted in request logs):

```json
{
  "mcpServers": {
    "whatsapp-crm": {
      "url": "https://whatsapp.example.com/mcp",
      "headers": { "Authorization": "Bearer REPLACE_WITH_SCOPED_TOKEN" }
    }
  }
}
```

Browser CRM sessions (`wa_crm_session` cookies) always carry the full admin
scope and are obtained with `CRM_PASSWORD` (or legacy `API_KEY` as the login
fallback).

**Set `CRM_PASSWORD` when you use `API_KEYS`.** If only `API_KEYS` is set:
the CRM is still protected, but there is no browser login password until
`CRM_PASSWORD` is provided. The first-run password setup is intentionally
disabled so a visitor cannot claim a protected instance.

## Session binding

Each Streamable HTTP / SSE MCP session is tied to the label of the key that
opened it. Reusing that session id with a different key returns `403`, and a
key can only delete its own session. Opening a new session requires a valid
key with at least `read`.

## Audit attribution

Outbound audit entries now include `auth_label` (the label of the key or
`crm-session` for browser actions). `list_outbound_audit` returns it. Drafts
also record `created_by`; approvals record `approved_by`, and CRM approvals
record `crm-session`. This lets you see which agent or person initiated,
edited or approved a send.

## Example deployment

A typical read-heavy setup:

```bash
# .env
API_KEY=
API_KEYS=research:read:$(openssl rand -hex 24);assistant:read,draft,send:$(openssl rand -hex 24);operator:admin:$(openssl rand -hex 24)
CRM_PASSWORD=use-a-dedicated-long-password
```

Then configure each MCP client with only its own token. When enabling keys on
an existing deployment, remember that every client currently connecting without
a key must be updated in the same rollout, otherwise it will receive `401`.

## Not included yet

- Per-key rate limits or cost budgets (the existing per-IP `RATE_LIMIT_RPM`
  still applies).
- Key management UI/API; keys are configured through the environment.
- Per-account or per-chat scopes.

## Verification

```bash
node --import tsx --test tests/api-scopes.test.ts tests/auth.test.ts tests/crm-auth.test.ts
```

The scoped-key tests cover parsing, hierarchy, denial messages, session reuse
with another key, read vs admin on the drafts API, and QR redirects.
