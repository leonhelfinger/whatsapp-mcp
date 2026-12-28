# Backup, restore and smoke checks

The SQLite database is the source of truth for chat history, profiles,
workflow state and audit entries. `whatsapp-mcp-autodeploy.sh` already makes a
consistency-checked backup before every deploy; these scripts add on-demand
backups and an actual restore path.

## Backup

```bash
npm run db:backup
# or with a custom location
npm run db:backup -- --db /mnt/cloud/whatsapp-mcp/db/whatsapp.db \
  --out /var/backups/whatsapp-mcp/manual.db
```

The default database path is `$STORAGE_DIR/db/whatsapp.db` (or
`./data/db/whatsapp.db`). The backup is made with the SQLite online-backup API,
then `PRAGMA integrity_check` is run and the message count is returned as JSON.
By default the backup is written next to the data directory in
`$STORAGE_DIR/backups/whatsapp-<timestamp>.db`.

## Restore

Stop the service first so no writer is using the old database:

```bash
sudo systemctl stop whatsapp-mcp
npm run db:restore -- /var/backups/whatsapp-mcp/manual.db --confirm \
  --db /mnt/cloud/whatsapp-mcp/db/whatsapp.db
sudo systemctl start whatsapp-mcp
npm run smoke -- --base-url http://127.0.0.1:8080
```

`--confirm` is required. Before replacing an existing database, the script
saves it as `<name>.pre-restore-<timestamp>.db`. The backup is integrity-checked
before restore; a corrupt backup is refused.

The same workflow is exercised in CI by `tests/backup-restore.test.ts`, which
creates a database, backs it up, restores the backup into a new DB and verifies
the message is intact.

## Post-deploy smoke test

```bash
npm run smoke -- --base-url http://127.0.0.1:8080
# authenticated remote host
API_KEY=... npm run smoke -- --base-url https://whatsapp.onlyzero.xyz
```

The smoke test checks `/health`, `/profiles`, connects to `/mcp`, lists tools
and asserts `wait_for_messages` and `get_inbox` are present.

## External uptime probe

`.github/workflows/uptime.yml` runs from GitHub every 15 minutes against the
public `/health` endpoint (override with the `HEALTH_URL` repository variable).
It makes three attempts, opens/updates a GitHub issue titled “Uptime alert:
WhatsApp MCP” when failing, and comments/closes it after recovery. This probe
is external to the Orange Pi, so it still works when the host or its
WhatsApp bridge is down.
