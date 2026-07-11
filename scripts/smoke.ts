/**
 * End-to-end smoke test — no WhatsApp involved, everything else real:
 *
 *   backfill CLI -> real SQLite outbox -> real HTTP delivery to a mock
 *   /api/ingest server, exercising the dashboard-down/recovery path
 *   (acceptance test 4), then a live /health check (acceptance test 8).
 *
 * Run with:  npm run smoke
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import pino from 'pino';
import { Outbox } from '../src/outbox';
import { HealthMonitor } from '../src/health';

const ROOT = path.resolve(__dirname, '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'export-sample.txt');
const PORT = 18111;
const HEALTH_PORT = 18112;
const SECRET = 'smoke-secret';
const log = pino({ level: 'warn' });

function fail(msg: string): never {
  console.error(`SMOKE FAIL: ${msg}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csp-smoke-'));
  const DB = path.join(dir, 'outbox.db');

  // 1. Backfill CLI writes contract events into the outbox DB.
  const cliArgs = [
    path.join(ROOT, 'import-export.js'),
    '--file', FIXTURE,
    '--group', 'CSP - Administration',
    '--jid', '120363099999999999@g.us',
    '--db', DB,
    '--tz', 'Asia/Karachi',
  ];
  console.log(execFileSync('node', cliArgs, { encoding: 'utf8' }));

  // Re-run to prove idempotency (deterministic event ids -> 0 new rows).
  if (!/Queued 0 new events/.test(execFileSync('node', cliArgs, { encoding: 'utf8' }))) {
    fail('re-import was not idempotent');
  }
  console.log('re-import idempotent ✔');

  // 2. Dashboard DOWN: nothing delivers, nothing is lost.
  const outbox = new Outbox(DB, `http://127.0.0.1:${PORT}`, SECRET, log);
  const before = outbox.pendingCount();
  if (before !== 10) fail(`expected 10 pending from backfill, got ${before}`);
  await outbox.deliverPending();
  if (outbox.pendingCount() !== 10) fail('events were lost while dashboard was down');
  console.log(`dashboard down: ${outbox.pendingCount()} events safely queued ✔`);

  // 3. Dashboard comes back: every event arrives, auth-checked, Urdu intact.
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    if (req.url !== '/api/ingest') return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${SECRET}`) return void res.writeHead(401).end();
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(PORT, r));

  // The failed pass backed the rows off; force them due, exactly like the
  // 30s retry loop does once the backoff elapses.
  const raw = new Database(DB);
  raw.prepare('UPDATE outbox SET next_attempt_at = 0').run();
  raw.close();

  await outbox.deliverPending();
  if (outbox.pendingCount() !== 0) fail(`still pending: ${outbox.pendingCount()}`);
  if (received.length !== 10) fail(`dashboard received ${received.length}/10`);

  const urdu = received.find((e) => String(e.raw_text).includes('دھواں'));
  if (!urdu) fail('Urdu message did not arrive intact');
  if (urdu.ts !== '2026-07-10T17:22:00+05:00') fail(`12h PKT ts wrong: ${urdu.ts}`);
  if (urdu.backfill !== true) fail('backfill flag missing');
  const multi = received.find((e) => String(e.raw_text).startsWith('mistri'));
  if (!multi || multi.raw_text !== 'mistri ko bhejo\naur foreman ko batao\n\nphir mujhe report do') {
    fail(`multiline mangled: ${JSON.stringify(multi?.raw_text)}`);
  }
  if (!received.some((e) => e.system_action === 'media_omitted')) fail('media-omitted note missing');
  console.log('recovery: all 10 delivered — Urdu, multiline, auth all intact ✔');

  // 4. /health reflects reality.
  const health = new HealthMonitor({
    port: HEALTH_PORT,
    host: '127.0.0.1',
    timezone: 'Asia/Karachi',
    maxQuietMinutes: 120,
    sessionDir: path.join(dir, 'nonexistent-session'),
    dashboardUrl: `http://127.0.0.1:${PORT}`,
    sharedSecret: SECRET,
    logger: log,
    outbox,
  });
  await health.start();
  health.connected = true;
  health.noteMessage(new Date());
  const snap = (await (await fetch(`http://127.0.0.1:${HEALTH_PORT}/health`)).json()) as Record<
    string,
    unknown
  >;
  if (snap.connected !== true) fail('health.connected wrong');
  if (snap.outbox_pending !== 0) fail('health.outbox_pending wrong');
  if (typeof snap.last_message_at !== 'string') fail('health.last_message_at wrong');
  if (snap.session_age_days !== null) fail('session_age_days should be null with no session');
  console.log(`/health ✔  ${JSON.stringify(snap)}`);

  await health.stop();
  outbox.close();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\nSMOKE PASS');
  process.exit(0);
}

main().catch((e) => fail(e instanceof Error ? (e.stack ?? e.message) : String(e)));
