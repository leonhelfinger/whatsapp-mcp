# Changelog

All notable changes to WhatsApp MCP are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and releases use
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Add `link-preview-js` 4.0.4 (Baileys 7.3's optional peer) so URL previews stop failing with `Cannot find package 'link-preview-js'`.
- Auto-deploy now stops the service before `npm ci` and the watchdog skips while that deploy lock is held, avoiding restart loops during dependency installs.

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
