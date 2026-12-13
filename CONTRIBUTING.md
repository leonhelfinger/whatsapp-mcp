# Contributing

Contributions, bug reports, and pull requests are welcome.

## Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

To develop the Web UI or run checks without opening live WhatsApp WebSocket sessions:

```bash
SKIP_WHATSAPP_INIT=true npm run dev
```

## Verification

Before submitting a pull request, make sure all checks pass:

```bash
npm run typecheck
npm run build
npm test
```

## Architecture

- `src/db/`: SQLite schema, migrations, multi-account queries, and cleanup utilities.
- `src/whatsapp/`: Message parsing helpers and Baileys multi-socket lifecycle manager.
- `src/profiles/`: Statistical writing-DNA metrics and contact profile merge/enrichment service.
- `src/mcp/`: Model Context Protocol server, formatters, and grouped tool definitions.
- `src/routes/`: REST and SSE HTTP endpoints.
- `public/`: Static HTML/CSS/JS frontend for the Contact Intelligence CRM UI.
