# WhatsApp MCP

[![CI](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/leonhelfinger/whatsapp-mcp/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20SSE-111827)](https://modelcontextprotocol.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

A self-hosted, multi-account **WhatsApp Model Context Protocol (MCP) server** paired with a **real-time Contact Intelligence CRM**. Designed to give AI assistants (Claude, Cursor, Google Gemini, or custom agents) reliable access to WhatsApp message history, rich media, and per-contact writing style profiles so generated replies match how you actually write.

---

## Interface Preview

| Contact Intelligence CRM (`/profiles`) | Multi-Account Manager |
| :---: | :---: |
| ![Contact Intelligence CRM](docs/assets/profiles-crm.png) | ![Multi-Account Manager](docs/assets/multi-account.png) |

---

## Architecture

```mermaid
flowchart LR
  Clients["AI Agents<br/>(Claude / Cursor / Gemini)"] -->|Streamable HTTP or SSE<br/>/mcp, /sse, /mcp/:accountId| Express["Express Server<br/>+ Optional API Key Auth"]
  Browser["Web Browser"] -->|/profiles & SSE /api/profiles/events| Express
  Express --> MCP["MCP Tool Registry<br/>(22 Tools + Workflow Instructions)"]
  Express --> Routes["REST API & QR Pairing<br/>(/api/*, /qr, /media/*)"]
  MCP --> Profiles["Profile Engine<br/>(Style DNA, Smart Merge, Closeness)"]
  MCP --> WA["Multi-Account Baileys Manager<br/>(Per-Account WebSockets)"]
  Routes --> Profiles
  Routes --> WA
  Profiles --> SQLite[("SQLite (WAL)<br/>messages, chats, profiles, accounts")]
  WA --> SQLite
  WA -->|Encrypted Auth & Media| Disk[("Persistent Storage<br/>STORAGE_DIR")]
```

---

## Features

- **Multi-Account Bridging**: Pair multiple WhatsApp numbers simultaneously (e.g., `Personal`, `Work`), each maintaining its own persistent Baileys WebSocket session and auth directory.
- **Dual MCP Transports + Account-Scoped Endpoints**: Supports both **Streamable HTTP** (`/mcp`, `/`) and **legacy SSE** (`/sse`), plus pinned endpoints (`/mcp/:accountId`, `/sse/:accountId`) or an optional `account` tool parameter (`id`, `label`, phone number, or `"all"`).
- **Contact Intelligence & Writing Briefs**: Builds statistical writing-DNA profiles from chat history (average message length, lowercase ratio, emoji habits, detected languages, closeness score, 6-month activity) and stores AI-enriched bios, open topics, writing guidelines (`Do's & Don'ts`), pinned overrides, and extracted bank/address/contact details.
- **Automatic Agent Guidance**: Embeds MCP server instructions prompting agents to fetch `get_writing_brief` before drafting replies and call `update_contact_profile` when `needs_ai_refresh` is flagged.
- **Rich Message Parsing & On-Demand Media**: Parses extended replies, image/video dimensions, voice notes, documents, stickers, locations, polls with options, and emoji reactions (with resolved target snippets), plus `download_media` / `GET /media/:messageId`. `view_media` returns images and audio as inline MCP content, the full video and full PDF as embedded resources, and text documents in full; audio is converted to MP3 when the system `ffmpeg` binary is available. `send_reaction` adds or removes an emoji reaction on a message, and chat/feed results attach each message's current `reactions` summary.
- **Real-Time Web CRM (`/profiles`)**: Clean glassmorphism UI with account switcher, live SSE message and profile updates, in-modal QR pairing, duplicate contact merging, inline renaming, and locked pinned fields.
- **Optional Bearer / Header Auth**: Set `API_KEY` to protect all MCP, CRM UI, REST, QR, and media endpoints with constant-time comparison while keeping `/health` responsive for orchestrators.

---

## Self-Hosting Quick Start

### Option 1: Docker Compose (Recommended)

```bash
git clone https://github.com/leonhelfinger/whatsapp-mcp.git
cd whatsapp-mcp
cp .env.example .env
docker compose up -d --build
```

Open **`http://localhost:8080/profiles`** (or **`http://localhost:8080/qr`**) and scan the QR code in WhatsApp via **Settings → Linked Devices → Link a Device**.

All SQLite data, Baileys session keys, and decrypted media are persisted under `./data` (`/data` inside the container).

### Option 2: Node.js (Local or Bare-Metal)

**Prerequisites:** Node.js `>= 20.0.0` (Node 20 LTS or 22 LTS recommended) and build tools for `better-sqlite3` (`python3`, `make`, `g++`).

```bash
git clone https://github.com/leonhelfinger/whatsapp-mcp.git
cd whatsapp-mcp
npm install
cp .env.example .env
npm run build
npm start
```

For development with hot reload or UI preview without opening WhatsApp sockets:

```bash
SKIP_WHATSAPP_INIT=true npm run dev
```

### Option 3: Linux `systemd` + Cloudflare Tunnel (24/7 Remote Hosting)

For always-on ARM64/x86 Linux servers (Raspberry Pi, Orange Pi, VPS):

1. Build on the server (`npm ci && npm run build`) and configure the included unit file template at [`deploy/whatsapp-mcp.service`](deploy/whatsapp-mcp.service).
2. Point a reverse proxy or [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) (`cloudflared`) to `http://127.0.0.1:8080`.
3. Set `PUBLIC_URL=https://your-domain.example.com` and `API_KEY=<strong-random-secret>` in your environment so SSE callbacks and media URLs resolve publicly.

---

## Connecting AI Clients

### Claude Desktop / Claude Code / Cursor (Streamable HTTP)

Use your server URL (`http://localhost:8080/mcp` locally, or `https://your-domain.example.com/mcp` remotely):

```json
{
  "mcpServers": {
    "whatsapp": {
      "url": "https://your-domain.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```

To pin an agent session strictly to a secondary WhatsApp account (e.g., `work`), point the URL at `/mcp/work`:

```json
{
  "mcpServers": {
    "whatsapp-work": {
      "url": "https://your-domain.example.com/mcp/work",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY"
      }
    }
  }
}
```

### Google Gemini / Legacy SSE Clients

Point the remote MCP client to:
- **SSE URL**: `https://your-domain.example.com/sse` (or `/sse/<accountId>`)
- **Streamable HTTP URL**: `https://your-domain.example.com/mcp` (or `/mcp/<accountId>`)

---

## MCP Tools Reference (22 Tools)

Every messaging, sync, and profile tool accepts an optional `account` argument (account ID, label, phone number, or `"all"` on read tools).

| Category | Tool | Description |
| :--- | :--- | :--- |
| **Accounts & Sync** | `list_whatsapp_accounts` | Lists configured accounts, connection states, and scoped MCP/SSE URLs |
| | `get_connection_status` | Returns active socket state, phone info, and connected account counts |
| | `sync_whatsapp_data` | Refreshes participating groups and contacts from WhatsApp into SQLite |
| | `sync_chat_history` | Requests historical messages for a specific chat/group from the primary phone |
| | `sync_all_chats_history` | Dispatches on-demand backfill requests across active chats |
| **Messaging** | `get_unread_messages` | Fetches unread incoming messages + compact contact profiles |
| | `get_chat_history` | Retrieves recent messages for a contact/group + its contact profile |
| | `get_recent_messages_feed` | Unified chronological timeline across all chats (filterable DM vs. groups) |
| | `get_all_chat_history` | Grouped recent messages across all active conversations |
| | `search_messages` | Searches message text and sender names across chats |
| | `send_whatsapp_message` | Sends a text message to a contact, phone number, group, or JID |
| | `download_media` | Decrypts and saves an attachment onto persistent storage |
| | `view_media` | Shows the attachment to the model: image/audio content blocks, full video and PDF as embedded resources, text documents in full; audio becomes MP3 when ffmpeg is available |
| | `send_reaction` | Adds or removes an emoji reaction on a message (an empty emoji removes it) |
| | `list_recent_chats` | Lists recent DMs and groups with last active time and unread counts |
| | `search_chats` | Searches chat titles, phone numbers, and JIDs |
| | `list_groups` | Lists all participating WhatsApp groups |
| **Contact Profiles** | `get_writing_brief` | All-in-one drafting brief: style metrics, guidelines, pinned notes, samples, recent chat |
| | `get_contact_profile` | Returns the full contact or group profile (auto-builds baseline if missing) |
| | `update_contact_profile` | Smart-merges AI updates while preserving user-locked `pinned_*` fields |
| | `list_contact_profiles` | Filters profiles by label, free-text query, group flag, or `needs_ai_refresh` |
| | `rebuild_contact_profile` | Recomputes statistical style metrics and extracts fresh sample replies |

---

## Configuration

See [`.env.example`](.env.example) for all options:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `8080` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `PUBLIC_URL` | `http://localhost:8080` | Public URL used for SSE callbacks, media links, and MCP metadata |
| `API_KEY` | *(empty)* | Optional secret token (`Authorization: Bearer`, `X-API-Key`, or `?api_key=`) |
| `STORAGE_DIR` | `./data` *(or `/mnt/cloud/whatsapp-mcp` if mounted)* | Root folder for SQLite DB, auth credentials, and media |
| `OWNER_NAMES` | `Me` | Comma-separated self display names excluded when cleaning contact names |
| `OWNER_PHONES` | *(empty)* | Comma-separated self phone numbers excluded during phone recovery |
| `LOG_LEVEL` | `warn` | Pino logger level for Baileys |
| `BACKFILL_LIMIT` | `100` | Number of active chats checked for baseline profiling on startup |
| `SKIP_WHATSAPP_INIT` | `false` | Skips opening WhatsApp WebSockets (useful for UI dev and testing) |

`view_media` converts audio to MP3 with the system `ffmpeg` binary when it is on `PATH` (no extra npm dependency). Without ffmpeg, the original WhatsApp audio format (OGG/Opus or M4A) is returned instead. The bundled Dockerfile does not install ffmpeg.

---

## Project Structure

```text
├── public/                 # Static Contact Intelligence CRM frontend (HTML, CSS, vanilla JS)
├── src/
│   ├── config.ts           # Environment configuration & storage path resolution
│   ├── types.ts            # Shared domain & SQLite row TypeScript types
│   ├── middleware/auth.ts  # Optional constant-time API key middleware
│   ├── db/                 # Modular SQLite schema, migrations, accounts, messages, cleanup
│   ├── whatsapp/           # Message/JID parser & multi-account Baileys socket manager
│   ├── profiles/           # Writing-DNA metrics & profile enrichment/merge service
│   ├── mcp/                # MCP server factory, formatters, and grouped tool handlers
│   ├── routes/             # REST & SSE HTTP routes (accounts, profiles, QR viewer)
│   ├── server.ts           # Express app + Streamable HTTP / SSE MCP transports
│   └── index.ts            # Entrypoint with graceful shutdown
├── tests/                  # Node.js native test suite (parser, metrics, DB/profiles, auth)
├── deploy/                 # systemd unit template for Linux servers
├── Dockerfile              # Multi-stage production container image
└── docker-compose.yml      # Single-command self-hosting stack
```

---

## Testing & Verification

```bash
npm run typecheck
npm run build
npm test
```

If you expose the CRM UI while `API_KEY` is enabled, append `?api_key=YOUR_API_KEY` on initial load in `/profiles` to store it in `sessionStorage` for subsequent API and SSE calls.

---

## Disclaimer

This project uses the community `@whiskeysockets/baileys` library to interface with WhatsApp Web's multi-device protocol. It is not affiliated with, endorsed by, or officially supported by WhatsApp or Meta. Protect your `STORAGE_DIR` and enable `API_KEY` whenever exposing the server beyond localhost or a private VPN.

## License

[MIT](LICENSE)
