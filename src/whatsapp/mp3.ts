import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let ffmpegUnavailable = false;

export interface Mp3ConversionResult {
  success: boolean;
  filePath?: string;
  fileSize?: number;
  error?: string;
}

/**
 * Best-effort MP3 conversion using the system ffmpeg binary. Nothing extra is
 * installed: when ffmpeg is missing or fails, the caller keeps the original
 * WhatsApp audio (OGG/Opus or M4A).
 */
export async function convertAudioToMp3(
  sourcePath: string,
  messageId: string
): Promise<Mp3ConversionResult> {
  const targetPath = path.join(path.dirname(sourcePath), `${messageId}.mp3`);

  try {
    if (fs.existsSync(targetPath)) {
      const size = fs.statSync(targetPath).size;
      if (size > 0) return { success: true, filePath: targetPath, fileSize: size };
    }
  } catch {
    // Fall through and try converting again.
  }

  if (ffmpegUnavailable) {
    return { success: false, error: 'ffmpeg is not available on this machine' };
  }

  return await new Promise<Mp3ConversionResult>((resolve) => {
    execFile(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        sourcePath,
        '-vn',
        '-codec:a',
        'libmp3lame',
        '-q:a',
        '2',
        targetPath,
      ],
      { timeout: 300_000, maxBuffer: 10 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') ffmpegUnavailable = true;
          try {
            fs.rmSync(targetPath, { force: true });
          } catch {
            // Ignore cleanup errors.
          }
          resolve({
            success: false,
            error: (stderr || '').toString().trim() || err.message,
          });
          return;
        }

        try {
          const size = fs.statSync(targetPath).size;
          if (size > 0) {
            resolve({ success: true, filePath: targetPath, fileSize: size });
          } else {
            resolve({ success: false, error: 'ffmpeg produced an empty MP3 file' });
          }
        } catch (statErr) {
          resolve({
            success: false,
            error: statErr instanceof Error ? statErr.message : String(statErr),
          });
        }
      }
    );
  });
}
