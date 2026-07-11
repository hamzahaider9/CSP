import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Outbox } from '../src/outbox';
import { BridgeEvent, BRIDGE_VERSION } from '../src/types';

const silent = pino({ level: 'silent' });

function evt(id: string): BridgeEvent {
  return {
    event_id: id,
    source_group: 'CSP - MACHINE #03',
    source_group_jid: '123@g.us',
    sender_name: 'Nadeem',
    sender_number: '+92345',
    ts: '2026-07-10T17:22:00+05:00',
    message_type: 'text',
    raw_text: 'test',
    caption: null,
    media: null,
    quoted_text: null,
    system_action: null,
    bridge_version: BRIDGE_VERSION,
  };
}

describe('Outbox', () => {
  let dir: string;
  let dbPath: string;
  let outbox: Outbox;
  const fetchMock = vi.fn();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-test-'));
    dbPath = path.join(dir, 'outbox.db');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    outbox = new Outbox(dbPath, 'http://dash.test', 'secret-1', silent);
  });

  afterEach(() => {
    outbox.close();
    vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('persists before delivery and enqueue is idempotent', () => {
    expect(outbox.enqueue(evt('e1'))).toBe(true);
    expect(outbox.enqueue(evt('e1'))).toBe(false); // replay -> ignored
    expect(outbox.pendingCount()).toBe(1);
  });

  it('delivers pending rows with auth header and marks them delivered', async () => {
    fetchMock.mockResolvedValue({ ok: true, text: async () => '' });
    outbox.enqueue(evt('e1'));
    outbox.enqueue(evt('e2'));
    await outbox.deliverPending();
    expect(outbox.pendingCount()).toBe(0);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://dash.test/api/ingest');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Bearer secret-1');
    expect(JSON.parse(init.body).event_id).toBe('e1');
  });

  it('keeps events when the dashboard is down and retries later (nothing lost)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    for (let i = 0; i < 20; i++) outbox.enqueue(evt(`down-${i}`));
    await outbox.deliverPending();
    expect(outbox.pendingCount()).toBe(20); // still there

    // dashboard comes back; force rows due now (backoff had pushed them out)
    const raw = new Database(dbPath);
    raw.prepare('UPDATE outbox SET next_attempt_at = 0').run();
    raw.close();
    fetchMock.mockResolvedValue({ ok: true, text: async () => '' });
    await outbox.deliverPending();
    expect(outbox.pendingCount()).toBe(0); // all 20 delivered
  });

  it('applies exponential backoff and records the error', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });
    outbox.enqueue(evt('e1'));
    await outbox.deliverPending();

    const raw = new Database(dbPath);
    const row = raw.prepare('SELECT attempts, next_attempt_at, last_error FROM outbox').get() as {
      attempts: number;
      next_attempt_at: number;
      last_error: string;
    };
    raw.close();
    expect(row.attempts).toBe(1);
    expect(row.next_attempt_at).toBeGreaterThan(Date.now());
    expect(row.last_error).toContain('500');
  });

  it('a failing batch stops the drain loop instead of spinning', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    outbox.enqueue(evt('e1'));
    await outbox.deliverPending();
    const callsAfterFirst = fetchMock.mock.calls.length;
    await outbox.deliverPending(); // row is backed off; nothing due
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
  });

  it('prunes delivered rows past the 30-day audit window only', async () => {
    fetchMock.mockResolvedValue({ ok: true, text: async () => '' });
    outbox.enqueue(evt('old'));
    outbox.enqueue(evt('fresh'));
    await outbox.deliverPending();

    const raw = new Database(dbPath);
    raw
      .prepare(`UPDATE outbox SET delivered_at = ? WHERE event_id = 'old'`)
      .run(new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString());
    raw.close();

    outbox.prune();
    const raw2 = new Database(dbPath);
    const ids = raw2.prepare('SELECT event_id FROM outbox').all() as Array<{ event_id: string }>;
    raw2.close();
    expect(ids.map((r) => r.event_id)).toEqual(['fresh']);
  });

  it('never prunes undelivered rows, no matter how old', () => {
    outbox.enqueue(evt('stuck'));
    const raw = new Database(dbPath);
    raw
      .prepare(`UPDATE outbox SET created_at = ?`)
      .run(new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString());
    raw.close();
    outbox.prune();
    expect(outbox.pendingCount()).toBe(1);
  });

  it('reports stats for /health', async () => {
    fetchMock.mockResolvedValue({ ok: true, text: async () => '' });
    outbox.enqueue(evt('a'));
    await outbox.deliverPending();
    fetchMock.mockRejectedValue(new Error('down'));
    outbox.enqueue(evt('b'));
    await outbox.deliverPending();

    const s = outbox.stats();
    expect(s.delivered).toBe(1);
    expect(s.pending).toBe(1);
    expect(s.oldest_pending_created_at).not.toBeNull();
  });
});
