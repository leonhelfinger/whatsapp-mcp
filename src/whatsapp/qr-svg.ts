import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

interface QrCodeInstance {
  addData(data: string): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}

type QrCodeConstructor = new (typeNumber: number, errorCorrectLevel: number) => QrCodeInstance;

interface QrModule {
  L: number;
}

/**
 * Renders a pairing QR code as a standalone, self-contained SVG string.
 * The module matrix comes from the bundled qrcode-terminal QR encoder; no
 * external image service is contacted, so the pairing payload stays local.
 */
export function renderQrSvg(data: string, options: { quietZone?: number; pixelSize?: number } = {}): string {
  if (!data) {
    throw new Error('QR payload is empty.');
  }
  const QRCode = require('qrcode-terminal/vendor/QRCode') as QrCodeConstructor;
  const errorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as QrModule;
  const qr = new QRCode(-1, errorCorrectLevel.L);
  qr.addData(data);
  qr.make();

  const count = qr.getModuleCount();
  const quiet = Math.max(0, Math.floor(options.quietZone ?? 4));
  const dimension = count + quiet * 2;
  const pixelSize = Math.max(120, Math.floor(options.pixelSize ?? 320));

  let path = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) {
        path += `M${col + quiet} ${row + quiet}h1v1h-1z`;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" ` +
    `viewBox="0 0 ${dimension} ${dimension}" role="img" aria-label="WhatsApp pairing QR code" ` +
    `shape-rendering="crispEdges">` +
    `<rect width="${dimension}" height="${dimension}" fill="#ffffff"/>` +
    `<path fill="#0b1020" d="${path}"/>` +
    `</svg>`
  );
}
