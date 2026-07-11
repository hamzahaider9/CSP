import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import type { Logger } from 'pino';
import { BridgeEvent } from './types';

/**
 * Outbox pattern: every event is written to SQLite BEFORE any delivery
 * attempt, so a dashboard outage (or a bridge crash mid-delivery) never
 * loses an event. A background loop retries undelivered rows every 30s;
 * each row gets exponential backoff so a poison row can't hog the loop.
 * Delivered rows are kept 30 days for audit, then pruned.
 *
 * The dashboard deduplicates on event_id, so retries are always safe.
 */

const RETRY_LOOP_MS = 30_000;
const BATCH_SIZE = 100;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const DELIVERED_RETENTION_DAYS = 30;
const PRUNE_INTERVAL_MS = 24 * 60 * 60_000;
const POST_TIMEOUT_MS = 15_000;

export interface OutboxStats {
  pending: number;
  delivered: number;
  oldest_pending_created_at: string | null;
}

export class Outbox {
  private db: Database.Database;
  private retryTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  private delivering = false;
  private closed = false;
  /** Set when the most recent delivery batch hit an error; surfaced in /health logs. */
  public lastDeliveryError: string | null = null;

  constructor(
    dbPath: string,
    private dashboardUrl: string,
    private sharedSecret: string,
    private log: Logger,
  ) {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    // WAL so the backfill CLI can insert while the bridge is running.
    this.db.pragma('journal_mode = WAL');
    // FULL: an event WhatsApp has already acked must survive a power cut.
    // The write rate here (factory chat volume) makes the fsync cost noise.
    this.db.pragma('synchronous = FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS outbox (
        event_id        TEXT PRIMARY KEY,
        json            TEXT NOT NULL,
        created_at      TEXT NOT NULL,
        delivered_at    TEXT,
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_pending
        ON outbox (next_attempt_at) WHERE delivered_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_outbox_delivered
        ON outbox (delivered_at) WHERE delivered_at IS NOT NULL;
    `);
  }

  /**
   * Persists an event. Idempotent: a duplicate event_id is silently ignored,
   * which (combined with deterministic event ids for WhatsApp messages)
   * makes reconnect replays harmless. Returns true if the row was new.
   */
  enqueue(event: BridgeEvent): boolean {
    const inserted = this.insert(event, 0);
    if (inserted) {
      // Kick delivery immediately so the happy path is near-realtime
      // (contract: mapped-group message reaches /api/ingest within 5s).
      setImmediate(() => void this.deliverPending());
    }
    return inserted;
  }

  /**
   * Persists an event but holds delivery for up to `holdMs`, giving the
   * caller time to patch media into the row (attachMedia). The hold is just
   * a future next_attempt_at, so if the process crashes mid-download the row
   * simply becomes due and ships with media: null — the event itself can no
   * longer be lost once this returns.
   */
  enqueueHeld(event: BridgeEvent, holdMs: number): boolean {
    return this.insert(event, Date.now() + holdMs);
  }

  /**
   * Replaces a held row's JSON (media patched in) and releases it for
   * immediate delivery. No-op if the row was already delivered (a hold that
   * expired early) — the dashboard's event_id dedupe would reject a re-send
   * anyway, so we never re-send.
   */
  attachMedia(eventId: string, event: BridgeEvent): boolean {
    const res = this.db
      .prepare(
        `UPDATE outbox SET json = ?, next_attempt_at = 0
         WHERE event_id = ? AND delivered_at IS NULL`,
      )
      .run(JSON.stringify(event), eventId);
    setImmediate(() => void this.deliverPending());
    return res.changes > 0;
  }

  /** Releases a held row unchanged (media download failed -> media: null). */
  release(eventId: string): void {
    this.db
      .prepare(
        `UPDATE outbox SET next_attempt_at = 0
         WHERE event_id = ? AND delivered_at IS NULL`,
      )
      .run(eventId);
    setImmediate(() => void this.deliverPending());
  }

  private insert(event: BridgeEvent, nextAttemptAt: number): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox (event_id, json, created_at, next_attempt_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.event_id, JSON.stringify(event), new Date().toISOString(), nextAttemptAt);
    return res.changes > 0;
  }

  start(): void {
    this.retryTimer = setInterval(() => void this.deliverPending(), RETRY_LOOP_MS);
    this.retryTimer.unref();
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
    this.pruneTimer.unref();
    // Drain anything left over from a previous run right away.
    setImmediate(() => void this.deliverPending());
    this.prune();
  }

  stop(): void {
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.retryTimer = null;
    this.pruneTimer = null;
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.db.close();
  }

  pendingCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NULL`)
      .get() as { n: number };
    return row.n;
  }

  stats(): OutboxStats {
    const pending = this.pendingCount();
    const delivered = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM outbox WHERE delivered_at IS NOT NULL`)
        .get() as { n: number }
    ).n;
    const oldest = this.db
      .prepare(
        `SELECT created_at FROM outbox WHERE delivered_at IS NULL
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get() as { created_at: string } | undefined;
    return { pending, delivered, oldest_pending_created_at: oldest?.created_at ?? null };
  }

  /**
   * Attempts delivery of every due undelivered row, oldest first. Serialized:
   * overlapping invocations (timer + enqueue kicks) collapse into one pass.
   */
  async deliverPending(): Promise<void> {
    // A queued setImmediate kick can fire after shutdown; never touch a
    // closed database.
    if (this.delivering || this.closed) return;
    this.delivering = true;
    try {
      // Loop in batches until nothing is due, so a large backlog (e.g. after
      // a day-long dashboard outage) drains in one pass instead of 100/30s.
      for (;;) {
        const due = this.db
          .prepare(
            `SELECT event_id, json, attempts FROM outbox
             WHERE delivered_at IS NULL AND next_attempt_at <= ?
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(Date.now(), BATCH_SIZE) as Array<{
          event_id: string;
          json: string;
          attempts: number;
        }>;
        if (due.length === 0) break;

        let anyFailed = false;
        for (const row of due) {
          const ok = await this.deliverOne(row);
          if (!ok) anyFailed = true;
        }
        // If everything in this batch failed the endpoint is likely down;
        // stop and let the 30s loop retry rather than spinning.
        if (anyFailed) break;
      }
    } finally {
      this.delivering = false;
    }
  }

  private async deliverOne(row: {
    event_id: string;
    json: string;
    attempts: number;
  }): Promise<boolean> {
    try {
      const res = await fetch(`${this.dashboardUrl.replace(/\/$/, '')}/api/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.sharedSecret}`,
        },
        body: row.json,
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
      if (!res.ok) {
        // Read (and discard) the body so the socket is released.
        const body = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`);
      }
      this.db
        .prepare(`UPDATE outbox SET delivered_at = ?, last_error = NULL WHERE event_id = ?`)
        .run(new Date().toISOString(), row.event_id);
      this.lastDeliveryError = null;
      return true;
    } catch (err) {
      const attempts = row.attempts + 1;
      const backoff = Math.min(BASE_BACKOFF_MS * 2 ** Math.min(attempts - 1, 10), MAX_BACKOFF_MS);
      const message = err instanceof Error ? err.message : String(err);
      this.db
        .prepare(
          `UPDATE outbox SET attempts = ?, next_attempt_at = ?, last_error = ?
           WHERE event_id = ?`,
        )
        .run(attempts, Date.now() + backoff, message.slice(0, 500), row.event_id);
      this.lastDeliveryError = message;
      // Log the first failure and then every 10th, to avoid drowning the
      // logs during a long dashboard outage.
      if (attempts === 1 || attempts % 10 === 0) {
        this.log.warn(
          { event_id: row.event_id, attempts, backoff_ms: backoff, err: message },
          'outbox delivery failed; will retry',
        );
      }
      return false;
    }
  }

  /** Deletes delivered rows older than the 30-day audit window. */
  prune(): void {
    const cutoff = new Date(
      Date.now() - DELIVERED_RETENTION_DAYS * 24 * 60 * 60_000,
    ).toISOString();
    const res = this.db
      .prepare(`DELETE FROM outbox WHERE delivered_at IS NOT NULL AND delivered_at < ?`)
      .run(cutoff);
    if (res.changes > 0) {
      this.log.info({ pruned: res.changes }, 'pruned delivered outbox rows past retention');
    }
  }
}
