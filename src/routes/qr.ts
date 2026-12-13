import express from 'express';
import { getCurrentQr, getWhatsAppStatus } from '../whatsapp/index.js';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function registerQrRoute(app: express.Express): void {
  app.get('/qr', (req, res) => {
    const accountParam = req.query.account ? String(req.query.account) : undefined;
    const waStatus = getWhatsAppStatus(accountParam);
    const qr = getCurrentQr(accountParam);

    if (waStatus.connected) {
      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>WhatsApp MCP — Connected</title>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; }
    .card { background: #1e293b; padding: 2rem; border-radius: 1rem; text-align: center; max-width: 400px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    .badge { display: inline-block; background: #22c55e; color: #000; font-weight: bold; padding: 0.25rem 0.75rem; border-radius: 9999px; margin-bottom: 1rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">CONNECTED</div>
    <h2>WhatsApp MCP is Ready</h2>
    <p><strong>Account:</strong> ${escapeHtml(waStatus.label || waStatus.accountId || 'Primary')} (${escapeHtml(waStatus.userName || 'WhatsApp User')})</p>
    <p><strong>Phone:</strong> ${escapeHtml(waStatus.phoneNumber || waStatus.userJid || 'N/A')}</p>
    <p style="color: #94a3b8; font-size: 0.875rem;">Session credentials are stored persistently.</p>
  </div>
</body>
</html>`);
      return;
    }

    if (!qr) {
      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>WhatsApp MCP — Initializing</title>
  <meta http-equiv="refresh" content="3" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; }
    .card { background: #1e293b; padding: 2rem; border-radius: 1rem; text-align: center; max-width: 400px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Initializing WhatsApp Client...</h2>
    <p>Generating pairing QR code. This page refreshes automatically.</p>
  </div>
</body>
</html>`);
      return;
    }

    const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=320x320&margin=10&data=${encodeURIComponent(qr)}`;

    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>WhatsApp MCP — Scan QR Code</title>
  <meta http-equiv="refresh" content="20" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #0f172a; color: #f8fafc; padding: 1rem; }
    .card { background: #1e293b; padding: 2rem; border-radius: 1rem; text-align: center; max-width: 440px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    img { border-radius: 0.5rem; background: white; padding: 10px; margin: 1rem 0; max-width: 100%; height: auto; }
    .inst { font-size: 0.9rem; color: #cbd5e1; line-height: 1.5; text-align: left; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Pair WhatsApp (${escapeHtml(waStatus.label || waStatus.accountId || 'Primary')})</h2>
    <p class="inst">1. Open WhatsApp on your phone.<br>2. Go to <strong>Settings</strong> &gt; <strong>Linked Devices</strong>.<br>3. Tap <strong>Link a Device</strong> and scan the QR code below.</p>
    <img src="${qrImageUrl}" alt="Scan QR code" width="300" height="300" />
    <p style="font-size: 0.75rem; color: #94a3b8;">Code refreshes automatically.</p>
  </div>
</body>
</html>`);
  });
}
