import type { ContentBlock } from '@modelcontextprotocol/sdk/types.js';

export type ViewableMediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker';

export interface ViewMediaInput {
  messageId: string;
  mediaType: ViewableMediaType;
  mimetype: string;
  fileName?: string | null;
  fileSize: number;
  filePath: string;
  mediaUrl: string;
  width?: number;
  height?: number;
  seconds?: number;
  isVoiceNote?: boolean;
  convertedToMp3?: boolean;
}

const TEXT_MIME_TYPES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/yaml',
  'application/x-yaml',
  'application/toml',
  'application/sql',
  'application/csv',
  'application/rtf',
  'application/x-sh',
]);

const TEXT_EXTENSIONS = new Set([
  'txt',
  'text',
  'md',
  'markdown',
  'json',
  'jsonl',
  'ndjson',
  'csv',
  'tsv',
  'log',
  'xml',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'html',
  'htm',
  'css',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'srt',
  'vtt',
  'ics',
  'vcf',
  'env',
  'gitignore',
  'svg',
]);

/** Decide whether a document attachment is text we can return verbatim. */
export function isTextDocument(
  mimetype?: string | null,
  fileName?: string | null
): boolean {
  const mime = (mimetype || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (TEXT_MIME_TYPES.has(mime)) return true;
  if (mime.endsWith('+json') || mime.endsWith('+xml')) return true;

  const name = (fileName || '').trim().toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot >= 0) return TEXT_EXTENSIONS.has(name.slice(dot + 1));
  return false;
}

/** Binary sniffing so a mislabeled document is not dumped as mojibake. */
export function isProbablyTextBuffer(buffer: Buffer): boolean {
  if (buffer.length === 0) return true;
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return false;
  const decoded = sample.toString('utf8');
  const replacements = (decoded.match(/\uFFFD/g) || []).length;
  return replacements / Math.max(1, decoded.length) < 0.05;
}

function embeddedResourceBlock(uri: string, mimeType: string, buffer: Buffer): ContentBlock {
  return {
    type: 'resource',
    resource: {
      uri,
      mimeType,
      blob: buffer.toString('base64'),
    },
  };
}

/**
 * Build the MCP tool-result content for one WhatsApp attachment.
 *
 * Images and stickers are inline image blocks, audio is an inline audio block,
 * text documents are returned in full as text, and full videos / PDFs / other
 * binaries are embedded as resource blobs (plus a resource link to the
 * existing /media/:messageId download URL).
 */
export function buildViewMediaContent(input: ViewMediaInput, buffer: Buffer): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const documentIsText =
    input.mediaType === 'document' &&
    isTextDocument(input.mimetype, input.fileName) &&
    isProbablyTextBuffer(buffer);

  let delivery: string;
  let note: string | undefined;

  if (input.mediaType === 'image' || input.mediaType === 'sticker') {
    delivery = 'inline_image';
    note = 'The full image is included as an image content block.';
  } else if (input.mediaType === 'audio') {
    delivery = 'inline_audio';
    note = input.convertedToMp3
      ? 'The full audio is included as an audio content block, converted to MP3.'
      : 'The full audio is included as an audio content block in its original WhatsApp format (MP3 conversion was unavailable).';
  } else if (input.mediaType === 'video') {
    delivery = 'embedded_resource';
    note = 'The complete video is embedded as an MCP resource blob and linked below (no frames were extracted).';
  } else if (documentIsText) {
    delivery = 'inline_text';
    note = 'The complete document text follows in the next content block (no truncation).';
  } else if ((input.mimetype || '').toLowerCase() === 'application/pdf') {
    delivery = 'embedded_resource';
    note = 'The complete PDF is embedded as an MCP resource blob and linked below.';
  } else {
    delivery = 'embedded_resource';
    note = 'The complete file is embedded as an MCP resource blob and linked below.';
  }

  const summary: Record<string, unknown> = {
    message_id: input.messageId,
    media_type: input.mediaType,
    mime_type: input.mimetype,
    file_name: input.fileName || null,
    size_bytes: input.fileSize,
  };
  if (input.width !== undefined) summary.width = input.width;
  if (input.height !== undefined) summary.height = input.height;
  if (input.seconds !== undefined) summary.seconds = input.seconds;
  if (input.isVoiceNote !== undefined) summary.is_voice_note = input.isVoiceNote;
  if (input.mediaType === 'audio') summary.converted_to_mp3 = Boolean(input.convertedToMp3);
  summary.saved_path = input.filePath;
  summary.media_url = input.mediaUrl;
  summary.delivery = delivery;
  if (note) summary.note = note;

  blocks.push({ type: 'text', text: JSON.stringify(summary, null, 2) });

  if (input.mediaType === 'image' || input.mediaType === 'sticker') {
    if (input.mimetype.startsWith('image/')) {
      blocks.push({
        type: 'image',
        data: buffer.toString('base64'),
        mimeType: input.mimetype,
      });
    } else {
      blocks.push(embeddedResourceBlock(input.mediaUrl, input.mimetype, buffer));
    }
  } else if (input.mediaType === 'audio') {
    blocks.push({
      type: 'audio',
      data: buffer.toString('base64'),
      mimeType: input.mimetype,
    });
  } else if (input.mediaType === 'video') {
    blocks.push(embeddedResourceBlock(input.mediaUrl, input.mimetype, buffer));
  } else if (documentIsText) {
    blocks.push({ type: 'text', text: buffer.toString('utf8') });
  } else {
    blocks.push(embeddedResourceBlock(input.mediaUrl, input.mimetype, buffer));
  }

  blocks.push({
    type: 'resource_link',
    uri: input.mediaUrl,
    name: input.fileName || input.messageId,
    mimeType: input.mimetype,
    size: input.fileSize,
    description: `Full ${input.mediaType} attachment from WhatsApp message ${input.messageId}`,
  });

  return blocks;
}
