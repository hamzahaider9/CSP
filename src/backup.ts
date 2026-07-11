import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { Logger } from 'pino';
import { zonedDateStamp, zonedHour } from './time';

const execFileAsync = promisify(execFile);

/**
 * Nightly session backup: tar-gzip ./session/ into ./backups/, keep the
 * newest 7. Losing the session folder means re-pairing the phone, so a
 * recent copy makes "restore from backup, restart" a 1-minute fix.
 *
 * Checked hourly; runs once per (PKT) day during the 03:00 hour, when the
 * factory is quiet.
 */

const CHECK_INTERVAL_MS = 60 * 60_000;
const BACKUP_HOUR = 3;
const KEEP_COUNT = 7;

export class SessionBackup {
  private timer: NodeJS.Timeout | null = null;
  private lastBackupDay: string | null = null;

  constructor(
    private sessionDir: string,
    private backupsDir: string,
    private timezone: string,
    private log: Logger,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.maybeBackup(), CHECK_INTERVAL_MS);
    this.timer.unref();
    // Also check shortly after boot so a bridge that only runs at night
    // still gets its backup.
    setTimeout(() => void this.maybeBackup(), 30_000).unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async maybeBackup(now: Date = new Date()): Promise<void> {
    const day = zonedDateStamp(now, this.timezone);
    // ">=" rather than "===": a bridge that was down (or a backup that
    // failed) at 03:00 still gets its daily backup at the next hourly
    // check. lastBackupDay is only recorded on SUCCESS so failures retry.
    if (zonedHour(now, this.timezone) < BACKUP_HOUR) return;
    if (this.lastBackupDay === day) return;
    const target = await this.runBackup(day);
    if (target) this.lastBackupDay = day;
  }

  /** Exposed for tests and for a manual `kill -USR2`-style trigger later. */
  async runBackup(day?: string): Promise<string | null> {
    const stamp = day ?? zonedDateStamp(new Date(), this.timezone);
    const sessionAbs = path.resolve(this.sessionDir);
    if (!fs.existsSync(sessionAbs)) {
      this.log.warn({ sessionDir: sessionAbs }, 'no session directory yet; skipping backup');
      return null;
    }
    fs.mkdirSync(this.backupsDir, { recursive: true });
    const target = path.resolve(this.backupsDir, `session-${stamp}.tar.gz`);
    try {
      await execFileAsync('tar', [
        '-czf',
        target,
        '-C',
        path.dirname(sessionAbs),
        path.basename(sessionAbs),
      ]);
      this.log.info({ target }, 'session backup written');
      this.pruneOld();
      return target;
    } catch (err) {
      this.log.error(
        { err: err instanceof Error ? err.message : String(err) },
        'session backup failed',
      );
      return null;
    }
  }

  private pruneOld(): void {
    const files = fs
      .readdirSync(this.backupsDir)
      .filter((f) => /^session-.*\.tar\.gz$/.test(f))
      .sort() // ISO date stamps sort chronologically
      .reverse();
    for (const stale of files.slice(KEEP_COUNT)) {
      try {
        fs.unlinkSync(path.join(this.backupsDir, stale));
        this.log.info({ file: stale }, 'pruned old session backup');
      } catch (err) {
        this.log.warn(
          { file: stale, err: err instanceof Error ? err.message : String(err) },
          'failed to prune old backup',
        );
      }
    }
  }
}
