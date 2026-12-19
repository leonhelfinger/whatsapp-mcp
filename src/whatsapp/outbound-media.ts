import fs from 'node:fs';
import path from 'node:path';
import type { AnyMessageContent } from '@whiskeysockets/baileys';

export type OutboundMediaType = 'image' | 'video' | 'audio' | 'document';

export const MAX_OUTBOUND_MEDIA_BYTES = 25 * 1024 * 1024;

const MIME_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const DEFAULT_MIME_TYPES: Record<OutboundMediaType, string> = {
  image: 'image/jpeg',
  video: 'video/mp4',
  audio: 'audio/ogg',
  document: 'application/octet-stream',
};

export function inferMimeTypeFromName(fileName?: string | null): string | undefined {
  const name = (fileName || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot < 0) return undefined;
  return MIME_TYPES[name.slice(dot + 1)] || undefined;
}

function cleanContentType(value: string | null | undefined): string | undefined {
  const cleaned = (value || '').split(';')[0].trim().toLowerCase();
  return cleaned || undefined;
}

function readBodyWithLimit(body: ReadableStream<Uint8Array>, limit: number): Promise<Buffer> {
  return (async () => {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Media source exceeds the ${Math.round(limit / 1024 / 1024)} MB size limit.`
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  })();
}

export interface LoadedOutboundMedia {
  buffer: Buffer;
  fileName: string;
  mimetype: string;
  size: number;
}

export interface LoadOutboundMediaOptions {
  mediaType: OutboundMediaType;
  fileName?: string;
  mimetype?: string;
  timeoutMs?: number;
}

/**
 * Resolve a local path or http(s) URL into bytes plus a filename and MIME type.
 * Size is capped before/while reading so an outbound upload cannot exhaust memory.
 */
export async function loadOutboundMedia(
  source: string,
  options: LoadOutboundMediaOptions
): Promise<LoadedOutboundMedia> {
  const trimmed = (source || '').trim();
  if (!trimmed) throw new Error('Media source is required.');

  let buffer: Buffer;
  let fileName: string;
  let headerMime: string | undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    try {
      let response: Response;
      try {
        response = await fetch(trimmed, { signal: controller.signal, redirect: 'follow' });
      } catch (err) {
        if (controller.signal.aborted) throw new Error('Downloading the media URL timed out.');
        throw err;
      }
      if (!response.ok) {
        throw new Error(`Media URL returned HTTP ${response.status} ${response.statusText}.`);
      }

      const contentLength = Number(response.headers.get('content-length') || '');
      if (Number.isFinite(contentLength) && contentLength > MAX_OUTBOUND_MEDIA_BYTES) {
        throw new Error(
          `Media source exceeds the ${Math.round(MAX_OUTBOUND_MEDIA_BYTES / 1024 / 1024)} MB size limit.`
        );
      }

      headerMime = cleanContentType(response.headers.get('content-type'));
      if (response.body) {
        buffer = await readBodyWithLimit(response.body, MAX_OUTBOUND_MEDIA_BYTES);
      } else {
        buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.byteLength > MAX_OUTBOUND_MEDIA_BYTES) {
          throw new Error(
            `Media source exceeds the ${Math.round(MAX_OUTBOUND_MEDIA_BYTES / 1024 / 1024)} MB size limit.`
          );
        }
      }

      let urlName = '';
      try {
        urlName = path.basename(decodeURIComponent(new URL(trimmed).pathname));
      } catch {
        urlName = '';
      }
      fileName = urlName || `${options.mediaType}-${Date.now()}`;
    } finally {
      clearTimeout(timeout);
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new Error('Unsupported media source. Use a local file path or an http(s) URL.');
  } else {
    const resolved = path.resolve(trimmed);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`Media source not found: ${trimmed}`);
    }
    if (!stat.isFile()) throw new Error(`Media source is not a file: ${trimmed}`);
    if (stat.size === 0) throw new Error(`Media source is empty: ${trimmed}`);
    if (stat.size > MAX_OUTBOUND_MEDIA_BYTES) {
      throw new Error(
        `Media source exceeds the ${Math.round(MAX_OUTBOUND_MEDIA_BYTES / 1024 / 1024)} MB size limit.`
      );
    }
    buffer = fs.readFileSync(resolved);
    fileName = path.basename(resolved);
  }

  if (buffer.length === 0) throw new Error('Media source is empty.');
  if (buffer.length > MAX_OUTBOUND_MEDIA_BYTES) {
    throw new Error(
      `Media source exceeds the ${Math.round(MAX_OUTBOUND_MEDIA_BYTES / 1024 / 1024)} MB size limit.`
    );
  }

  const requestedName = (options.fileName || '').trim();
  if (requestedName) {
    const safeName = path.basename(requestedName);
    if (safeName && safeName !== '.' && safeName !== '..') fileName = safeName;
  }

  const requestedMime = cleanContentType(options.mimetype);
  const mimetype =
    requestedMime ||
    headerMime ||
    inferMimeTypeFromName(fileName) ||
    DEFAULT_MIME_TYPES[options.mediaType];

  return { buffer, fileName, mimetype, size: buffer.length };
}

export interface OutboundMediaContentInput {
  mediaType: OutboundMediaType;
  buffer: Buffer;
  mimetype: string;
  caption?: string;
  fileName?: string;
  ptt?: boolean;
}

export function buildOutboundMediaContent(input: OutboundMediaContentInput): AnyMessageContent {
  if (input.mediaType === 'image') {
    return { image: input.buffer, mimetype: input.mimetype, caption: input.caption };
  }
  if (input.mediaType === 'video') {
    return { video: input.buffer, mimetype: input.mimetype, caption: input.caption };
  }
  if (input.mediaType === 'audio') {
    return { audio: input.buffer, mimetype: input.mimetype, ptt: Boolean(input.ptt) };
  }
  return {
    document: input.buffer,
    mimetype: input.mimetype,
    fileName: input.fileName,
    caption: input.caption,
  };
}
