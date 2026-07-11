import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { downloadMediaMessage, WAMessage } from '@whiskeysockets/baileys';
import type { Logger } from 'pino';
import { MediaInfo } from './types';
import { toZonedISO } from './time';

/**
 * Downloads a message's media, stores it content-addressed under
 * {media_dir}/YYYY/MM/<sha256>.<ext> (reposts of the same file dedupe to a
 * single copy), and returns the contract's `media` object. The media itself
 * is never POSTed — bridge and dashboard share the VPS filesystem, so
 * `local_path` is directly readable.
 *
 * Read-only rule: we deliberately do NOT pass a `reuploadRequest` context to
 * downloadMediaMessage. On an expired CDN URL (HTTP 404/410) Baileys would
 * use it to TRANSMIT a media-retry receipt stanza asking the phone to
 * re-upload — an outbound send, which this bridge never does. The cost is
 * that media older than the CDN retention window (rare outside long offline
 * replays) ships as media: null; the caption/text is still captured.
 *
 * TODO(v2): if bridge and dashboard are ever split across machines, replace
 * the local_path handoff with a multipart upload to the dashboard here.
 */

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
  'audio/ogg; codecs=opus': 'ogg',
  'audio/ogg': 'ogg',
  'video/mp4': 'mp4',
};

const DOWNLOAD_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2_000;
/** Hard cap per attempt — Baileys' HTTP fetch has no timeout of its own. */
const ATTEMPT_TIMEOUT_MS = 60_000;

function extensionFor(mime: string | null | undefined, originalName?: string | null): string {
  if (mime && EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  if (originalName) {
    const ext = path.extname(originalName).replace(/^\./, '').toLowerCase();
    if (ext && /^[a-z0-9]{1,8}$/.test(ext)) return ext;
  }
  if (mime) {
    const sub = mime.split('/')[1]?.split(';')[0]?.trim();
    if (sub && /^[a-z0-9.+-]{1,12}$/i.test(sub)) return sub.toLowerCase();
  }
  return 'bin';
}

export interface MediaStoreOptions {
  mediaDir: string;
  timezone: string;
  logger: Logger;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`media download timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Returns the stored MediaInfo, or null if the download ultimately failed.
 * A failed download never blocks or drops the event: the caller has already
 * persisted it with `media: null`, so text/caption content is never lost.
 */
export async function storeMedia(
  msg: WAMessage,
  mime: string | null | undefined,
  originalName: string | null | undefined,
  eventDate: Date,
  opts: MediaStoreOptions,
): Promise<MediaInfo | null> {
  const { mediaDir, timezone, logger } = opts;

  let buffer: Buffer | null = null;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      buffer = await withTimeout(
        downloadMediaMessage(msg, 'buffer', {}, undefined),
        ATTEMPT_TIMEOUT_MS,
      );
      break;
    } catch (err) {
      logger.warn(
        { msg_id: msg.key?.id, attempt, err: err instanceof Error ? err.message : String(err) },
        'media download failed',
      );
      if (attempt < DOWNLOAD_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * attempt));
      }
    }
  }
  if (!buffer || buffer.length === 0) {
    logger.error({ msg_id: msg.key?.id }, 'giving up on media download; event ships without media');
    return null;
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const ext = extensionFor(mime, originalName);
  // YYYY/MM from the event's wall-clock time in the configured zone.
  const iso = toZonedISO(eventDate, timezone); // 2026-07-10T17:22:00+05:00
  const yyyy = iso.slice(0, 4);
  const mm = iso.slice(5, 7);
  const dir = path.join(mediaDir, yyyy, mm);
  fs.mkdirSync(dir, { recursive: true });
  const filename = `${sha256}.${ext}`;
  const localPath = path.resolve(dir, filename);

  if (!fs.existsSync(localPath)) {
    // Write via a temp file + rename so a crash mid-write can't leave a
    // truncated file at the content-addressed path.
    const tmp = path.join(dir, `.${filename}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, localPath);
  }

  return {
    filename,
    mime: mime ?? 'application/octet-stream',
    sha256,
    size_bytes: buffer.length,
    local_path: localPath,
  };
}
