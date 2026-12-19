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

At minimum set `STORAGE_DIR`, `PUBLIC_URL` and, if the service is reachable from outside localhost, `API_KEY`. The unit runs `node dist/index.js` from `/opt/whatsapp-mcp`. Then:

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

## Optional extras

- **MP3 for `view_media`**: `sudo apt-get install -y ffmpeg` on Debian/Armbian. Without ffmpeg, audio stays in WhatsApp's original OGG/M4A format.
- **Static site at `/`**: set `STATIC_SITE_DIR=/opt/site` to serve a folder with an `index.html` at the root URL. Leave it unset to keep the JSON status response.
- **Idle MCP sessions**: adjust `MCP_SESSION_TTL_MS` if your MCP client holds long-lived sessions. Default is 30 minutes.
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
