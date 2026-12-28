# Installation

WhatsApp MCP runs either as a Docker Compose stack (recommended) or directly
with Node.js 20/22. The installer generates scoped API keys and a browser
password, starts the service, waits for health and runs the smoke test.

## One-command installer

From a checkout of the repository:

```bash
node scripts/install.mjs
# or: npm run install:wizard
```

You do not need `npm install` first — the installer script uses only Node.js
built-ins.

It will:

1. Create `.env` from `.env.example` with fresh secrets:
   - `API_KEYS` with three labelled keys: `reader` (read), `assistant`
     (read/draft/send) and `operator` (read/draft/send/admin);
   - a random `CRM_PASSWORD` for the `/profiles` browser login;
   - `PORT` / `PUBLIC_URL` matching the chosen port (default 8080).
   `.env` is written with mode `600`. An existing `.env` is kept unless you pass
   `--force`; with `--force` the old file is backed up as `.env.bak-<timestamp>`.
2. Prepare the data directory (`./data` or whatever `STORAGE_DIR` says).
   When running as root with Docker, it is chowned to uid 1000 because the
   container runs as the `node` user.
3. Start the service:
   - **Docker Compose** (`--compose`, or auto when Docker is available):
     `docker compose up -d --build`;
   - **Node.js** (`--node`, or auto when Docker is unavailable):
     `npm ci` when needed, `npm run build`, then start `dist/index.js`
     detached; logs go to `data/logs/server.log`, PID in `.whatsapp-mcp.pid`.
4. Wait for `GET /health` and run `scripts/smoke.mjs` with the operator key.

Options:

```text
--compose, --docker   Force Docker Compose
--node                Force local Node.js
--no-start            Only create .env and the data directory
--env-only            Only create .env (useful for provisioning/CI/tests)
--dir <path>          Install from/into another checkout
--port <port>         Host port (default: existing .env PORT or 8080)
--force               Regenerate .env (keeps a timestamped backup)
--reinstall           Run npm ci even if node_modules exists (--node)
--help                Show help
```

After it succeeds:

```bash
grep -E '^(API_KEYS|CRM_PASSWORD)=' .env   # credentials (keep secret)
open http://localhost:8080/profiles         # sign in with CRM_PASSWORD, pair a number
```

MCP clients connect to `http://localhost:8080/mcp` with
`Authorization: Bearer <assistant or operator key>`. See
[`ACCESS_CONTROL.md`](ACCESS_CONTROL.md) for the key format and scope matrix.

### Running the installer from a fresh clone

```bash
git clone https://github.com/leonhelfinger/whatsapp-mcp.git
cd whatsapp-mcp
node scripts/install.mjs --compose
```

If you are not root and your user id is not 1000, make sure `./data` is
writable by uid 1000 (or run the installer with `sudo`). On Docker Desktop
(macOS/Windows) bind mounts usually work without this.

## Manual Docker Compose

```bash
cp .env.example .env
# edit .env: set CRM_PASSWORD, and either API_KEY or API_KEYS
mkdir -p data
docker compose up -d --build
curl -fsS http://localhost:8080/health
node scripts/smoke.mjs --base-url http://localhost:8080   # add --api-key <key> if auth is enabled
```

The `data/` bind mount must be writable by the container user (uid 1000):

```bash
sudo chown -R 1000:1000 data
```

The default image does not include ffmpeg. For `view_media` audio → MP3
conversion, build with `INSTALL_FFMPEG=true docker compose up -d --build`.

## Prebuilt GHCR image

Tagged releases publish multi-arch images (`linux/amd64`, `linux/arm64`):

```bash
docker pull ghcr.io/leonhelfinger/whatsapp-mcp:latest
WHATSAPP_MCP_VERSION=2.0.0 docker compose up -d --no-build
```

Pin a release tag (or digest) for production. See
[`RELEASING.md`](RELEASING.md) and the GitHub Releases page.

## Manual Node.js

Requires Node.js 20 or 22 and a C++ toolchain for `better-sqlite3`.

```bash
npm ci
cp .env.example .env   # set CRM_PASSWORD and API_KEYS/API_KEY
npm run build
npm start
```

For UI/API work without opening WhatsApp sockets:

```bash
SKIP_WHATSAPP_INIT=true npm run dev
```

Stop a background Node install started by the wizard with
`kill "$(cat .whatsapp-mcp.pid)"` (or use a process manager/service for
long-running production; see [`deploy/README.md`](../deploy/README.md)).

## Verify and operate

```bash
curl -fsS http://127.0.0.1:8080/health
node scripts/smoke.mjs --base-url http://127.0.0.1:8080 --api-key "$OPERATOR_KEY"
```

- Health diagnostics/alerts: [`MONITORING.md`](MONITORING.md)
- Backups, restore, uptime probe: [`BACKUPS.md`](BACKUPS.md)
- Unattended Linux/systemd deploy + auto-deploy/watchdog:
  [`deploy/README.md`](../deploy/README.md)
- Read-only seeded showcase: [`DEMO_MODE.md`](DEMO_MODE.md) (`npm run demo`)

## Updating

- **Docker Compose (prebuilt image):** set `WHATSAPP_MCP_VERSION` to the new
  release, `docker compose pull`, `docker compose up -d --no-build`.
- **Docker Compose (local build):** `git pull && docker compose up -d --build`.
- **Node.js:** `git pull && npm ci && npm run build`, then restart. The
  installer's detached process can be restarted with
  `kill "$(cat .whatsapp-mcp.pid)" && node scripts/install.mjs --node`
  (or just run `npm start`).

Database migrations run automatically on startup; the deploy scripts take a
consistent SQLite backup first. See [`BACKUPS.md`](BACKUPS.md).

## Troubleshooting

- **Port already in use** — `--port 8081` (and `PUBLIC_URL=http://localhost:8081`);
  Docker Compose uses `PORT` from `.env`.
- **Container starts then exits / database permission error** — the bind
  mount is not writable by uid 1000; run `sudo chown -R 1000:1000 data`.
- **`/profiles` shows first-time setup instead of the demo** — you are not in
  demo mode and no password/key is set; use `CRM_PASSWORD` from `.env`.
- **Smoke test 401** — authentication is enabled; pass
  `--api-key <operator key>` (the installer does this automatically).
- **Docker not running** — the installer falls back to `--node`; or start
  Docker and rerun with `--compose`.
- **`npm ci` fails on native better-sqlite3** — use Node 20 or 22 with a C++
  toolchain (`python3`, `make`, `g++`), or use Docker.

## Uninstall

Stop the stack (`docker compose down`) or kill the PID, then optionally remove
`./data` and `.env`. `docker compose down -v` removes named volumes only; the
repo's default data is a bind mount at `./data`, so it must be deleted
explicitly. **Back up first** — `data/` contains the message database and
WhatsApp auth state.
