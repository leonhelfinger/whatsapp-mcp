# Deploy on Linux (systemd)

This is the path for an always-on x86-64 or arm64 host (VPS, Orange Pi, Raspberry Pi). Use Node.js 20 or 22.

## Install

```bash
sudo git clone https://github.com/leonhelfinger/whatsapp-mcp.git /opt/whatsapp-mcp
cd /opt/whatsapp-mcp
sudo npm ci
sudo npm run build
```

Create a service user and a data directory:

```bash
sudo useradd --system --home /var/lib/whatsapp-mcp --shell /usr/sbin/nologin whatsapp
sudo mkdir -p /var/lib/whatsapp-mcp
sudo chown -R whatsapp:whatsapp /var/lib/whatsapp-mcp /opt/whatsapp-mcp
```

Copy the unit and edit the environment values inside it:

```bash
sudo cp deploy/whatsapp-mcp.service /etc/systemd/system/
sudo systemctl edit --full whatsapp-mcp.service
```

At minimum set `STORAGE_DIR` and `PUBLIC_URL`. If the service is reachable beyond localhost, set `CRM_PASSWORD` for the browser Auth Wall and `API_KEY` for MCP/API clients (`CRM_PASSWORD` can be omitted to use `API_KEY` as the browser login fallback). The unit runs `node dist/index.js` from `/opt/whatsapp-mcp`. Then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now whatsapp-mcp
sudo journalctl -fu whatsapp-mcp
```

Check the service:

```bash
curl -s http://127.0.0.1:8080/health
```

## Cloudflare Tunnel

Point the tunnel at the local port and set `PUBLIC_URL` to the resulting HTTPS URL:

```bash
cloudflared tunnel login
cloudflared tunnel create whatsapp-mcp
cloudflared tunnel route dns whatsapp-mcp whatsapp.example.com
cloudflared tunnel run --url http://127.0.0.1:8080 whatsapp-mcp
```

A minimal `~/.cloudflared/config.yml`:

```yaml
tunnel: whatsapp-mcp
credentials-file: /root/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: whatsapp.example.com
    service: http://127.0.0.1:8080
  - service: http_status:404
```

Install cloudflared as a service on the host, or run it under systemd alongside the unit in this directory. Keep port 8080 on the loopback interface when a reverse proxy is in front of it.

## Browser auth wall and QR security

- **Browser login.** `/profiles` serves the Auth Wall. If `CRM_PASSWORD` (or the `API_KEY` fallback) is set, sign in with that password. If neither is set, the first visit shows **First-time setup** and lets you create a password in the browser; it is stored as a scrypt hash in `app_meta` inside the SQLite database. Login is constant-time and sets an `HttpOnly; SameSite=Lax; Path=/; Max-Age=…` `wa_crm_session` cookie, signed with HMAC-SHA256 from the password. The cookie lifetime is `CRM_SESSION_TTL_MS` (default `604800000`, seven days). It gets `Secure` when `PUBLIC_URL` starts with `https://` or the proxy sends `x-forwarded-proto: https`.
- **Lost password.** Set a new `CRM_PASSWORD` in the systemd unit/environment file (it takes precedence over the stored password), or remove the `crm_password_v1` row from `app_meta` and reload `/profiles` to run first-time setup again. Changing the password invalidates old sessions; stored data is untouched.
- **Lockout.** Five failed login attempts per IP lock that IP for 15 minutes and return `429` with `Retry-After`.
- **Access rules.** `/api/*` (except `/api/auth/*`) and `/media/*` require a valid session cookie or API key and otherwise return `401`. `/qr` redirects unauthenticated browsers to `/profiles?next=/qr`, then returns them to the pairing page after login. `/profiles` itself stays public only as the shell that renders the Auth Wall; no profile, account or SSE request runs before login.
- **API clients.** Bearer tokens and `X-API-Key` keep working for `/mcp`, `/sse`, `/messages` and API clients. Browser sessions do not replace API keys for MCP access.
- **Local QR only.** Pairing codes are rendered locally as SVG at `/api/accounts/:id/qr.svg` (authenticated) and inline on `/qr`; no pairing data is sent to a third-party image host.
- **Misconfiguration warning.** If `PUBLIC_URL` is non-localhost and neither `CRM_PASSWORD` nor `API_KEY` is set, startup logs a loud pino warning that the browser CRM, API and media are unprotected.

## Scoped keys, quiet hours and systemd environment files

Keep secrets out of the unit file. Put the production settings in a root-only
environment file and load it through a systemd drop-in:

```bash
sudo install -d -m 750 /etc/whatsapp-mcp
sudo install -m 600 /dev/null /etc/whatsapp-mcp/access-control.env
sudoedit /etc/whatsapp-mcp/access-control.env

sudo install -d /etc/systemd/system/whatsapp-mcp.service.d
printf '%s\n' '[Service]' 'EnvironmentFile=/etc/whatsapp-mcp/access-control.env' \
  | sudo tee /etc/systemd/system/whatsapp-mcp.service.d/30-access-control.conf
sudo systemctl daemon-reload
sudo systemctl restart whatsapp-mcp
```

Minimal contents of `access-control.env` (generate each token with
`openssl rand -hex 24`):

```bash
API_KEYS=reader:read:READER_TOKEN;assistant:read,draft,send:ASSISTANT_TOKEN;operator:admin:OPERATOR_TOKEN
CRM_PASSWORD=A_LONG_BROWSER_PASSWORD
QUIET_HOURS_START=22:00
QUIET_HOURS_END=07:00
QUIET_HOURS_TZ=Asia/Makassar
# Optional: require human approval for direct sends (see docs/DRAFTS.md)
# OUTBOUND_CONFIRMATION=required
```

Notes:

- **Roll out keys and clients together.** Once `API_KEYS` is set, `/mcp`, `/sse`
  and `/messages` return `401` without a valid token. Update every MCP client
  to send `Authorization: Bearer <token>` (or `X-API-Key`) in the same change,
  using the least scope it needs: `reader` for read-only agents, `assistant`
  (`read,draft,send`) for a normal personal assistant, `operator` (`admin`) for
  sync, webhooks, automations and QR pairing. See
  [`docs/ACCESS_CONTROL.md`](../docs/ACCESS_CONTROL.md).
- **The browser CRM** still signs in at `/profiles` with `CRM_PASSWORD`; without
  it, the browser has no way to log in when only `API_KEYS` is set.
- **`/health` stays public** but returns only basic status; send a key to see
  accounts, quiet hours and outbox diagnostics. The uptime probe therefore
  keeps working.
- **Quiet hours** defer non-forced outbound sends to the next allowed time.
  See [`docs/SCHEDULING.md`](../docs/SCHEDULING.md).
- **Verify after restart**: `curl -H "Authorization: Bearer $OPERATOR_TOKEN"
  http://127.0.0.1:8080/health` shows `quiet_hours` and account details, and
  `API_KEY=$OPERATOR_TOKEN npm run smoke -- --base-url https://your-host`
  confirms MCP tools plus `/profiles`.
- **Rotate** by editing the environment file and restarting the service; old
  tokens stop working immediately. `CRM_SESSION_TTL_MS` controls how long
  browser sessions remain valid (default seven days).

## Optional extras

- **MP3 for `view_media`**: `sudo apt-get install -y ffmpeg` on Debian/Armbian. Without ffmpeg, audio stays in WhatsApp's original OGG/M4A format.
- **Static site at `/`**: set `STATIC_SITE_DIR=/opt/site` to serve a folder with an `index.html` at the root URL. Leave it unset to keep the JSON status response.
- **Idle MCP sessions**: adjust `MCP_SESSION_TTL_MS` if your MCP client holds long-lived sessions. Default is 30 minutes.
- **Browser sessions**: adjust `CRM_SESSION_TTL_MS` for the signed `wa_crm_session` cookie lifetime (default seven days).
- **Rate limiting**: `RATE_LIMIT_RPM` defaults to 120 requests/minute per IP for `/api`, `/mcp`, `/sse`, `/messages`, `/qr` and `/media` (health checks are exempt). Set it to `0` to disable limiting.
- **Multiple numbers**: all linked accounts use the same `/mcp` URL (or `/sse` for legacy clients). Pass the `account` tool parameter to choose one; omit it for the primary account.

## Updating

```bash
cd /opt/whatsapp-mcp
sudo git pull --ff-only
sudo npm ci
sudo npm run build
sudo systemctl restart whatsapp-mcp
```

The SQLite database and WhatsApp auth state are kept in `STORAGE_DIR` and survive code updates and restarts.

### Unattended auto-deploy

`deploy/whatsapp-mcp-autodeploy.sh` and `deploy/whatsapp-mcp-watchdog.sh` are
the examples used on the reference Orange Pi host. Adjust the paths and
`FS_UUID` for your own machine before installing them under `/usr/local/bin`
and `/usr/local/sbin`.

During a dependency change the auto-deploy script stops `whatsapp-mcp.service`
before `npm ci`, then builds, restarts, and waits for `/health`. The watchdog
checks the same lock file and skips its recovery tick while that maintenance is
in progress, instead of restarting the service halfway through the install.

### Baileys 7.x notes

The server uses `@whiskeysockets/baileys` **^7.3.0**. Baileys 6.7.24 can show an account as `open` while `send_whatsapp_message` fails with `bad-request` because its session lookup cannot handle LID-enabled recipients; 7.x resolves PN → LID and retries per device. The 7.x upgrade also needs Node 20+ and is ESM-only (this repository is already ESM).

- Back up `STORAGE_DIR/accounts`, `STORAGE_DIR/auth_info` and the SQLite database before the first 7.x start. Existing auth state is migrated in place; do not re-pair a working account.
- If an account's `creds.json` is empty or malformed, Baileys 7 raises `AuthFileCorruptError`. On startup the server moves that account's `auth_info` to `auth_info.corrupt-<timestamp>` and starts a fresh `qr_ready` state; scan the QR to pair it again. The old directory is kept as a backup.
- Verify after upgrading by sending one message to the account's own number and checking for `status: "sent"` plus `[whatsapp:<account>] OUT` in `journalctl -u whatsapp-mcp`.
- Full symptoms, log signatures, backup and recovery commands: [`docs/TROUBLESHOOTING.md`](../docs/TROUBLESHOOTING.md).
