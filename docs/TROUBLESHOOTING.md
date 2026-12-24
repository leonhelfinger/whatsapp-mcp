# Troubleshooting

## Account shows `open`, but sends fail with `bad-request`

**Symptoms**

- `list_whatsapp_accounts` or `get_connection_status` reports `connected: true`, `state: "open"`.
- `send_whatsapp_message` returns:
  `Failed to send WhatsApp message: bad-request`
- Both a phone number and its full `…@s.whatsapp.net` JID fail — they normalize to the same recipient, so this is not a formatting problem.
- No outbound row appears in the CRM history, and `sync_chat_history` / history sync may return `Failed to request history: bad-request` too.

**What it means**

`open` only means the WhatsApp WebSocket is connected. It does not guarantee that a Signal encryption session exists for a particular recipient. The failing step is the session lookup inside Baileys, before the message is handed to WhatsApp for delivery.

This was observed on Baileys **6.7.24**. Its `assertSessions` method sends a batch session-fetch IQ using phone-number JIDs. On a LID-enabled account, WhatsApp rejects that lookup with `bad-request` for recipients that do not already have a cached Signal session. That is why the first messages to new contacts fail even though older chats and the account socket look healthy.

The previous version also logged the related `fetchProps` failure (`unexpected error in 'init queries'` / `Timed Out` or `bad-request` on reconnect) — Baileys issue #2477, fixed in the 7.0 releases.

**Fix**

Use Baileys **7.3.0 or newer** (at least 7.2.2; earlier 7.1.1–7.2.1 have a critical security advisory). The current lockfile pins `@whiskeysockets/baileys` `^7.3.0`.

```bash
cd /opt/whatsapp-mcp
git pull --ff-only
npm ci
npm run build
systemctl restart whatsapp-mcp
```

Baileys 7.x adds LID-aware session resolution (`PN → LID` before fetching encryption sessions) and retries per device when one device's session cannot be fetched. Existing auth state is migrated in place; do **not** delete or re-pair accounts as a first step.

Before a major upgrade, back up auth state and the database:

```bash
B=/mnt/cloud/whatsapp-mcp/backups/pre-baileys7
mkdir -p "$B"
systemctl stop whatsapp-mcp
cp -a /mnt/cloud/whatsapp-mcp/accounts "$B/accounts"
cp -a /mnt/cloud/whatsapp-mcp/auth_info "$B/auth_info"
# use a SQLite backup for a live DB, or copy it while the service is stopped
systemctl start whatsapp-mcp
```

**Verify**

Send one message to the account's **own** number — do not use a customer number for a test:

```
send_whatsapp_message({
  account: "old-indo",
  recipient_number: "+6282341610607",
  text: "MCP self-check — please ignore"
})
```

Expected response:

```json
{ "status": "sent", "account_id": "old-indo", "message_id": "…" }
```

The log should show `[whatsapp:old-indo] OUT …`, the message should appear in the CRM history, and a self-chat message should arrive on the phone. `sync_chat_history` should return `success: true` as well. If a send fails, the journal now contains a `Failed to send message to …` error with the full stack. Check:

```bash
journalctl -u whatsapp-mcp --since "2 hours ago" --no-pager -o cat | \
  grep -E "bad-request|Failed to send|requestChatHistory|Connected as"
```

The older 6.7.24 stack looked like this:

```
Error: bad-request
    at assertNodeErrorFree (.../baileys/lib/WABinary/generic-utils.js)
    at query (.../baileys/lib/Socket/socket.js)
    at async assertSessions (.../baileys/lib/Socket/messages-send.js)
    ...
    at async sendPeerDataOperationMessage (.../baileys/lib/Socket/messages-send.js)
    at async requestChatHistory (.../dist/whatsapp/manager.js)
```

**Do not send the eight messages again while the old error is still being returned.** Reformatting the recipient will not change the result; fix the session-fetch failure first.

## An account is stuck `connecting` after the Baileys 7 upgrade

Baileys 7 throws `AuthFileCorruptError` when a `creds.json` file is empty or malformed. (Baileys 6.7 tolerated some of these files, so an already-broken account can appear newly stuck after the upgrade.)

The server now handles this automatically: `initWhatsAppAccount` moves the unreadable auth directory aside and starts a fresh state for QR pairing:

```
/mnt/cloud/whatsapp-mcp/accounts/<account-id>/auth_info
  → auth_info.corrupt-<timestamp>
```

After the next restart, the account shows `qr_ready`; open `/profiles`, select the account and scan its QR code. The quarantined directory is kept so the old files are not lost.

To resolve it manually:

```bash
systemctl stop whatsapp-mcp
mv /mnt/cloud/whatsapp-mcp/accounts/<account-id>/auth_info \
   /mnt/cloud/whatsapp-mcp/accounts/<account-id>/auth_info.corrupt-$(date +%s)
mkdir -p /mnt/cloud/whatsapp-mcp/accounts/<account-id>/auth_info
systemctl start whatsapp-mcp
```

Only do this for an account that is actually logged out or has a corrupt auth file. Removing a valid auth directory logs the account out and requires a new QR scan.

## The Auth Wall shows an old login form after an update

`/profiles` is served with a `no-store` HTML shell. Its JS and CSS URLs carry a content hash (`/profiles/app.js?v=<hash>`), so a browser or CDN cache cannot keep running old auth code after a deploy.

If a tab open from before a deploy still shows old UI, reload it once. The refreshed HTML points at the new asset URLs. Do not edit `/profiles` front-end files in the browser: the source files are `public/index.html`, `public/app.js` and `public/styles.css` in the repository.

## First-run Auth Wall password

If no `CRM_PASSWORD`/`API_KEY` is configured, the first visit to `/profiles` shows **Set a workspace password** and stores a salted scrypt hash in `app_meta` (SQLite). Environment variables still take precedence. For reset options, see the *Browser auth wall and QR security* section in [`deploy/README.md`](../deploy/README.md#browser-auth-wall-and-qr-security).

## References

- [Baileys v7 migration guide](https://baileys.wiki/migration/v7)
- [Baileys issue #2477 — props initialization bad-request](https://github.com/WhiskeySockets/Baileys/issues/2477)
