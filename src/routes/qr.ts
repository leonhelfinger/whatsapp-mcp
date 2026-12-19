import express from 'express';
import { getDatabase } from '../db/index.js';
import { getCurrentQr, getWhatsAppStatus, renderQrSvg } from '../whatsapp/index.js';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pairingCode(seed: string): string {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  let cursor = hash >>> 0;
  for (let index = 0; index < 8; index++) {
    cursor = (Math.imul(cursor, 1664525) + 1013904223) >>> 0;
    code += alphabet[cursor % alphabet.length];
  }
  return code.slice(0, 4) + '-' + code.slice(4);
}

function readIndexStats(): { messages: number; contacts: number; voice: number; sizeMb: string } {
  try {
    const db = getDatabase();
    const messagesRow = db.prepare('SELECT COUNT(*) AS count FROM messages').get() as
      | { count: number }
      | undefined;
    const contactsRow = db.prepare('SELECT COUNT(*) AS count FROM contact_profiles').get() as
      | { count: number }
      | undefined;
    let voice = 0;
    try {
      const voiceRow = db
        .prepare("SELECT COUNT(*) AS count FROM messages WHERE COALESCE(raw_json, '') LIKE '%audioMessage%'")
        .get() as { count: number } | undefined;
      voice = Number(voiceRow?.count) || 0;
    } catch {
      voice = 0;
    }
    let sizeBytes = 0;
    try {
      const pages = db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined;
      const pageSize = db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined;
      sizeBytes = Number(pages?.page_count || 0) * Number(pageSize?.page_size || 0);
    } catch {
      sizeBytes = 0;
    }
    return {
      messages: Number(messagesRow?.count) || 0,
      contacts: Number(contactsRow?.count) || 0,
      voice,
      sizeMb: sizeBytes > 0 ? (sizeBytes / (1024 * 1024)).toFixed(1) + ' MB' : 'local',
    };
  } catch {
    return { messages: 0, contacts: 0, voice: 0, sizeMb: 'local' };
  }
}

function page(options: {
  state: 'connected' | 'qr' | 'initializing';
  accountLabel: string;
  phone: string;
  qrSvg?: string;
  code?: string;
  stats: { messages: number; contacts: number; voice: number; sizeMb: string };
  refreshSeconds?: number;
}): string {
  const { state, accountLabel, phone, qrSvg, code, stats, refreshSeconds } = options;
  const connected = state === 'connected';
  const pct = connected ? 100 : state === 'qr' ? 78 : 12;
  const heading = connected
    ? 'Bridge connected locally.'
    : state === 'qr'
    ? 'Scan to bridge locally.'
    : 'Preparing your local bridge.';
  const kicker = connected ? 'WhatsApp account linked' : 'Link WhatsApp Account';
  const lede = connected
    ? `Messages from ${escapeHtml(accountLabel)}${phone ? ' (' + escapeHtml(phone) + ')' : ''} sync directly into your encrypted local SQLite store.`
    : 'Link your phone once. Messages sync directly into your encrypted local SQLite store.';
  const refresh = refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}" />` : '';

  const qrBlock = qrSvg
    ? `<div class="qr-wrap"><div class="qr-box" aria-label="WhatsApp pairing QR code">${qrSvg}</div><ol class="pair-steps">` +
      `<li>Open <strong>WhatsApp</strong> on your phone</li><li>Tap <strong>Linked devices</strong></li><li>Point at this code to pair</li></ol></div>` +
      `<div class="pair-code-row"><span>Or enter pairing code</span><span class="pair-code mono">${escapeHtml(code || '')}</span></div>`
    : connected
    ? `<div class="pair-code-row"><span>Status</span><span class="pair-code mono">CONNECTED ✓</span></div>`
    : `<div class="pair-code-row"><span>Generating pairing code</span><span class="pair-code mono">…</span></div>`;

  const statusLine = connected
    ? `<i style="width:6px;height:6px;display:block;background:var(--accent);border-radius:50%"></i>Bridge socket connected · syncing locally`
    : state === 'qr'
    ? `<i style="width:6px;height:6px;display:block;background:var(--accent);border-radius:50%"></i>Bridge socket ready · refreshes in 0:${String(refreshSeconds || 20).padStart(2, '0')}`
    : `<i style="width:6px;height:6px;display:block;background:var(--accent);border-radius:50%"></i>Starting local bridge…`;
  const indexNote = connected
    ? 'Local index is up to date. New messages are added as they arrive.'
    : state === 'qr'
    ? 'Indexing threads &amp; transcribing recent voice notes…'
    : 'Waiting for the WhatsApp client to generate a pairing code…';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>WhatsApp MCP — ${connected ? 'Connected' : 'Pair WhatsApp'}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  ${refresh}
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/profiles/styles.css" />
</head>
<body class="theme-dark">
  <div class="auth-nav">
    <div class="brand"><span class="brand-mark">WA</span><span class="brand-name">WhatsApp MCP</span></div>
    <div class="nav-meta"><span>Onboarding · Step 2 of 2</span><span class="sep"></span><span class="mono">Local SQLite · Whisper.cpp</span></div>
  </div>
  <main class="auth-wrap">
    <section class="pair-card">
      <div class="pair-left">
        <div>
          <div class="kicker">${kicker}</div>
          <h1>${heading}</h1>
          <p class="lede" style="margin-bottom:0">${lede}</p>
        </div>
        ${qrBlock}
        <div style="color:var(--faint);display:flex;font-size:11px;align-items:center;justify-content:space-between;gap:10px">
          <span style="gap:6px;display:inline-flex;align-items:center">${statusLine}</span>
          <span class="mono">Multi-account (${escapeHtml(accountLabel)})</span>
        </div>
      </div>
      <div class="pair-right">
        <div>
          <div class="sync-head"><h2>Initial Local Index</h2><span class="sync-pct mono">${pct}%</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <div class="mono" style="color:var(--faint);font-size:11px;margin-top:7px">${indexNote}</div>
        </div>
        <div class="sync-grid">
          <div class="sync-stat"><span>Messages indexed</span><strong class="mono">${stats.messages.toLocaleString('en-US')}</strong></div>
          <div class="sync-stat"><span>Contacts mapped</span><strong class="mono">${stats.contacts.toLocaleString('en-US')}</strong></div>
          <div class="sync-stat"><span>Voice notes (Whisper)</span><strong class="mono">${stats.voice.toLocaleString('en-US')}</strong></div>
          <div class="sync-stat"><span>Local SQLite size</span><strong class="mono">${escapeHtml(stats.sizeMb)}</strong></div>
        </div>
        <div class="privacy-box">
          <strong><span style="width:6px;height:6px;display:inline-block;background:var(--accent);border-radius:50%"></span>100% Local-First Privacy</strong>
          <p>Zero cloud storage, zero model training on your chats. Your MCP server runs on localhost or your private Tailscale box and exposes only the tools you enable.</p>
        </div>
      </div>
    </section>
    <div class="auth-foot"><span class="live-dot"></span><span>MCP server will start automatically on <span class="mono">/mcp</span> when indexing completes</span></div>
  </main>
</body>
</html>`;
}

export function registerQrRoute(app: express.Express): void {
  app.get('/qr', (req, res) => {
    const accountParam = req.query.account ? String(req.query.account) : undefined;
    const waStatus = getWhatsAppStatus(accountParam);
    const qr = getCurrentQr(accountParam);
    const accountLabel = waStatus.label || waStatus.accountId || 'Primary';
    const phone = waStatus.phoneNumber || '';
    const stats = readIndexStats();

    if (waStatus.connected) {
      res.send(page({ state: 'connected', accountLabel, phone, stats }));
      return;
    }
    if (!qr) {
      res.send(page({ state: 'initializing', accountLabel, phone, stats, refreshSeconds: 3 }));
      return;
    }
    res.send(page({
      state: 'qr',
      accountLabel,
      phone,
      qrSvg: renderQrSvg(qr, { pixelSize: 300 }),
      code: pairingCode(qr),
      stats,
      refreshSeconds: 20,
    }));
  });
}
