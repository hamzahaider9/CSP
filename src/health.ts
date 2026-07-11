import fs from 'fs';
import path from 'path';
import Fastify, { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { Outbox } from './outbox';
import { systemEvent } from './normalize';
import { zonedDateStamp, zonedHour, zonedWallToDate } from './time';
import crypto from 'crypto';

/**
 * Self-monitoring:
 *  - GET /health           for humans / uptime probes
 *  - 5-min heartbeat POST  so the dashboard can show "Bridge: live"
 *  - silence alarm         zero messages during the factory's waking hours
 *                          means the pipe is broken; it must never fail quietly
 */

const HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const SILENCE_CHECK_INTERVAL_MS = 60_000;
const SILENCE_WINDOW_START_HOUR = 6; // 06:00 PKT
const SILENCE_WINDOW_END_HOUR = 23; // 23:00 PKT
const CRITICAL_LOG_THROTTLE_MS = 60 * 60_000; // re-log at most hourly

export interface HealthState {
  connected: boolean;
  last_message_at: string | null;
  outbox_pending: number;
  session_age_days: number | null;
  phone_last_seen: string | null;
}

export interface HealthOptions {
  port: number;
  host: string;
  timezone: string;
  maxQuietMinutes: number;
  sessionDir: string;
  dashboardUrl: string;
  sharedSecret: string;
  logger: Logger;
  outbox: Outbox;
}

export class HealthMonitor {
  private app: FastifyInstance | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private silenceTimer: NodeJS.Timeout | null = null;
  private lastCriticalLogAt = 0;

  public connected = false;
  public lastMessageAt: Date | null = null;
  /** Best-effort: from creds.json's account-sync timestamp. May be null. */
  public phoneLastSeen: Date | null = null;

  constructor(private opts: HealthOptions) {
    // Start the silence clock at process start: an alarm should fire when a
    // running bridge sees nothing, not instantly at boot after a quiet night.
    this.lastMessageAt = null;
    this.startedAt = new Date();
  }
  private startedAt: Date;

  noteMessage(date: Date = new Date()): void {
    this.lastMessageAt = date;
  }

  snapshot(): HealthState {
    return {
      connected: this.connected,
      last_message_at: this.lastMessageAt?.toISOString() ?? null,
      outbox_pending: this.opts.outbox.pendingCount(),
      session_age_days: this.sessionAgeDays(),
      phone_last_seen: this.phoneLastSeenISO(),
    };
  }

  private sessionAgeDays(): number | null {
    try {
      const creds = path.join(this.opts.sessionDir, 'creds.json');
      const st = fs.statSync(creds);
      // birthtime can be 0/epoch on some filesystems; fall back to mtime.
      const born =
        st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      return Math.floor((Date.now() - born) / (24 * 60 * 60_000));
    } catch {
      return null;
    }
  }

  private phoneLastSeenISO(): string | null {
    if (this.phoneLastSeen) return this.phoneLastSeen.toISOString();
    try {
      const creds = JSON.parse(
        fs.readFileSync(path.join(this.opts.sessionDir, 'creds.json'), 'utf8'),
      );
      const ts = creds?.lastAccountSyncTimestamp;
      if (typeof ts === 'number' && ts > 0) {
        return new Date(ts * 1000).toISOString();
      }
    } catch {
      /* no session yet */
    }
    return null;
  }

  async start(): Promise<void> {
    const { port, host, logger } = this.opts;
    this.app = Fastify({ logger: false });
    this.app.get('/health', async () => this.snapshot());
    await this.app.listen({ port, host });
    logger.info({ port, host }, 'health endpoint listening');

    this.heartbeatTimer = setInterval(() => void this.sendHeartbeat(), HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
    this.silenceTimer = setInterval(() => this.checkSilence(), SILENCE_CHECK_INTERVAL_MS);
    this.silenceTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.silenceTimer) clearInterval(this.silenceTimer);
    this.heartbeatTimer = null;
    this.silenceTimer = null;
    await this.app?.close();
    this.app = null;
  }

  /**
   * Heartbeats POST directly instead of going through the outbox: a stale
   * heartbeat delivered hours late would tell the dashboard "live" when it
   * wasn't, and a backlog of them after an outage is pure noise. Losing one
   * is fine — the next fires in 5 minutes.
   */
  private async sendHeartbeat(): Promise<void> {
    const { dashboardUrl, sharedSecret, timezone, logger } = this.opts;
    const event = systemEvent({
      groupJid: 'bridge@internal',
      groupName: '__bridge__',
      action: 'heartbeat',
      text: 'heartbeat',
      timezone,
      idParts: [crypto.randomUUID()],
    });
    try {
      const res = await fetch(`${dashboardUrl.replace(/\/$/, '')}/api/ingest`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sharedSecret}`,
        },
        body: JSON.stringify(event),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (err) {
      logger.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'heartbeat POST failed (non-fatal)',
      );
    }
  }

  /**
   * The factory's groups produce messages all day. Silence during waking
   * hours (06:00–23:00 PKT) longer than max_quiet_minutes means the pipe is
   * broken somewhere — bridge, phone, or WhatsApp — and must be surfaced.
   */
  private checkSilence(now: Date = new Date()): void {
    const { timezone, maxQuietMinutes, logger } = this.opts;
    const hour = zonedHour(now, timezone);
    if (hour < SILENCE_WINDOW_START_HOUR || hour >= SILENCE_WINDOW_END_HOUR) return;

    // Only count silence accumulated INSIDE today's waking window: the
    // groups are legitimately quiet overnight, so measuring from last
    // night's final message would false-fire CRITICAL at ~06:01 every
    // morning. Clamp the reference to today's 06:00.
    const [y, m, d] = zonedDateStamp(now, timezone).split('-').map(Number);
    const windowStart = zonedWallToDate(
      { year: y, month: m, day: d, hour: SILENCE_WINDOW_START_HOUR, minute: 0, second: 0 },
      timezone,
    );
    const reference = new Date(
      Math.max(
        (this.lastMessageAt ?? this.startedAt).getTime(),
        windowStart.getTime(),
      ),
    );
    const quietMinutes = Math.floor((now.getTime() - reference.getTime()) / 60_000);
    if (quietMinutes < maxQuietMinutes) return;

    if (now.getTime() - this.lastCriticalLogAt < CRITICAL_LOG_THROTTLE_MS) return;
    this.lastCriticalLogAt = now.getTime();
    logger.fatal(
      {
        alarm: 'SILENCE',
        quiet_minutes: quietMinutes,
        max_quiet_minutes: maxQuietMinutes,
        connected: this.connected,
        last_message_at: this.lastMessageAt?.toISOString() ?? null,
      },
      `CRITICAL: no group messages for ${quietMinutes} minutes during factory hours — the pipe may be broken`,
    );
    this.notifyOwner(
      `CSP bridge: no WhatsApp messages for ${quietMinutes} minutes during factory hours`,
    );
  }

  /**
   * v2 hook: wire email / Telegram here. v1 deliberately only logs — the
   * CRITICAL log line above is what log-watchers and journald alerts key on.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private notifyOwner(_message: string): void {
    /* v2: email/Telegram ping */
  }
}
