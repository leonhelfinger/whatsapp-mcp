import { readFileSync } from 'node:fs';

let cachedVersion: string | undefined;

/** Single source of truth for the server version: the package.json version. */
export function getAppVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkgPath = new URL('../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    cachedVersion =
      typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

export const APP_VERSION = getAppVersion();
