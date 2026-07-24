import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import Fastify from 'fastify';
import fstatic from '@fastify/static';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { startEnrichment } from './enrich.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cfg = loadConfig();
const db = openDb(cfg.dbPath);

const app = Fastify({ logger: true, bodyLimit: 4 * 1024 * 1024 });

// The LLM parser. Runs async against stored events; never blocks ingest.
const enrichment = startEnrichment(db, cfg, app.log);

/* --------------------------- auth (constant time) --------------------------- */
const secretBuf = Buffer.from(cfg.secret, 'utf8');
function authOk(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const got = Buffer.from(m[1], 'utf8');
  // timingSafeEqual throws on length mismatch — guard first (length is not secret).
  if (got.length !== secretBuf.length) return false;
  return crypto.timingSafeEqual(got, secretBuf);
}

/* ------------------------------- statements -------------------------------- */
const insertEvent = db.prepare(`
  INSERT OR IGNORE INTO events
    (event_id, source_group, source_group_jid, sender_name, sender_number, ts, ts_epoch,
     message_type, raw_text, caption, quoted_text, system_action, media_json, backfill,
     bridge_version, received_at, json, parse_status)
  VALUES
    (@event_id, @source_group, @source_group_jid, @sender_name, @sender_number, @ts, @ts_epoch,
     @message_type, @raw_text, @caption, @quoted_text, @system_action, @media_json, @backfill,
     @bridge_version, @received_at, @json, @parse_status)
`);
const setMeta = db.prepare(
  `INSERT INTO meta (key, value) VALUES (?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
);
const getMeta = db.prepare(`SELECT value FROM meta WHERE key = ?`);
const countEvents = db.prepare(`SELECT COUNT(*) AS n FROM events`);

/* --------------------------------- ingest ---------------------------------- */
/**
 * The bridge's only pipe. Bearer-authenticated. Idempotent on event_id.
 * Heartbeats (system/heartbeat) update liveness but never enter the feed —
 * a stale heartbeat delivered late must not masquerade as a real event.
 */
app.post('/api/ingest', async (req, reply) => {
  if (!authOk(req)) return reply.code(401).send({ ok: false, error: 'unauthorized' });

  const e = req.body;
  if (!e || typeof e !== 'object' || !e.event_id) {
    return reply.code(400).send({ ok: false, error: 'missing event_id' });
  }

  const now = new Date().toISOString();

  if (e.message_type === 'system' && e.system_action === 'heartbeat') {
    setMeta.run('last_heartbeat_at', now);
    return { ok: true, heartbeat: true };
  }

  const tsEpoch = Number.isFinite(Date.parse(e.ts)) ? Date.parse(e.ts) : Date.now();
  // Nothing to parse in a bare system notice (participant add, subject change);
  // anything with text or an image gets queued for the LLM parser.
  const hasContent = !!(e.raw_text || e.caption || e.media);
  const parseStatus = e.message_type === 'system' || !hasContent ? 'skipped' : 'pending';
  const res = insertEvent.run({
    event_id: String(e.event_id),
    source_group: e.source_group ?? null,
    source_group_jid: e.source_group_jid ?? null,
    sender_name: e.sender_name ?? null,
    sender_number: e.sender_number ?? null,
    ts: e.ts ?? now,
    ts_epoch: tsEpoch,
    message_type: e.message_type ?? 'text',
    raw_text: e.raw_text ?? null,
    caption: e.caption ?? null,
    quoted_text: e.quoted_text ?? null,
    system_action: e.system_action ?? null,
    media_json: e.media ? JSON.stringify(e.media) : null,
    backfill: e.backfill ? 1 : 0,
    bridge_version: e.bridge_version ?? null,
    received_at: now,
    json: JSON.stringify(e),
    parse_status: parseStatus,
  });

  setMeta.run('last_event_at', now);
  if (res.changes && parseStatus === 'pending') enrichment.kick?.();
  return { ok: true, duplicate: res.changes === 0 };
});

/* --------------------------------- events ---------------------------------- */
/**
 * The UI's read side. Filters: ?since=<ISO|epoch> ?group=<name> ?limit=<n>
 * ?order=asc|desc (default desc). Each event gets a browser-usable media.url
 * derived from its on-disk local_path (only if it resolves under mediaDir).
 */
app.get('/api/events', async (req) => {
  const q = req.query || {};
  const lim = Math.min(Math.max(Number(q.limit) || 500, 1), 2000);
  const desc = (q.order || 'desc') !== 'asc';

  const clauses = [];
  const params = { lim };
  if (q.since != null && q.since !== '') {
    const s = /^\d+$/.test(String(q.since)) ? Number(q.since) : Date.parse(q.since);
    if (Number.isFinite(s)) {
      clauses.push('ts_epoch > @since');
      params.since = s;
    }
  }
  if (q.group) {
    clauses.push('source_group = @group');
    params.group = q.group;
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const rows = db
    .prepare(
      `SELECT json, received_at, parse_status, parsed_json, parse_confidence,
              parse_summary, parse_extracted, parse_model FROM events ${where}
       ORDER BY ts_epoch ${desc ? 'DESC' : 'ASC'} LIMIT @lim`,
    )
    .all(params);

  const events = rows.map((r) => {
    const ev = JSON.parse(r.json);
    ev.received_at = r.received_at;
    if (ev.media && ev.media.local_path && cfg.mediaDir) {
      const rel = path.relative(path.resolve(cfg.mediaDir), path.resolve(ev.media.local_path));
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        ev.media.url = '/media/' + rel.split(path.sep).join('/');
      }
    }
    // LLM enrichment (the parse) rides alongside the raw event.
    ev.enrichment = {
      status: r.parse_status,
      parsed: r.parsed_json ? JSON.parse(r.parsed_json) : null,
      confidence: r.parse_confidence,
      summary: r.parse_summary,
      extracted: r.parse_extracted ? JSON.parse(r.parse_extracted) : null,
      model: r.parse_model,
    };
    return ev;
  });

  return { ok: true, count: events.length, events };
});

/* --------------------------------- health ---------------------------------- */
const parseStats = db.prepare(
  `SELECT parse_status AS status, COUNT(*) AS n FROM events GROUP BY parse_status`,
);
app.get('/api/health', async () => {
  const lastHb = getMeta.get('last_heartbeat_at')?.value ?? null;
  const lastEv = getMeta.get('last_event_at')?.value ?? null;
  const liveMs = cfg.heartbeatTimeoutMin * 60_000;
  const connected = lastHb ? Date.now() - Date.parse(lastHb) < liveMs : false;
  const parse = { pending: 0, done: 0, error: 0, skipped: 0 };
  for (const r of parseStats.all()) if (r.status in parse) parse[r.status] = r.n;
  return {
    ok: true,
    connected,
    last_heartbeat_at: lastHb,
    last_event_at: lastEv,
    event_count: countEvents.get().n,
    enrichment: { enabled: cfg.enrichEnabled, model: cfg.enrichModel, ...parse },
  };
});

// Re-run the parser over history (e.g. after editing prompts/schema). Admin
// action — same Bearer secret as ingest. Resets non-skipped events to pending.
app.post('/api/reparse', async (req, reply) => {
  if (!authOk(req)) return reply.code(401).send({ ok: false, error: 'unauthorized' });
  const res = db
    .prepare(
      `UPDATE events SET parse_status='pending', parse_attempts=0, parse_error=NULL
       WHERE parse_status IN ('done','error')`,
    )
    .run();
  enrichment.kick?.();
  return { ok: true, requeued: res.changes };
});

/* ------------------------------ static serving ----------------------------- */
let decorated = false;
const webDist = path.resolve(__dirname, '../web/dist');
if (fs.existsSync(webDist)) {
  app.register(fstatic, { root: webDist, prefix: '/' });
  decorated = true;
  // SPA fallback for client routes; API/media 404s stay JSON.
  app.setNotFoundHandler((req, reply) => {
    const url = req.raw.url || '';
    if (url.startsWith('/api') || url.startsWith('/media')) {
      return reply.code(404).send({ ok: false, error: 'not found' });
    }
    return reply.sendFile('index.html');
  });
}
if (cfg.mediaDir && fs.existsSync(path.resolve(cfg.mediaDir))) {
  app.register(fstatic, {
    root: path.resolve(cfg.mediaDir),
    prefix: '/media/',
    decorateReply: !decorated,
  });
  decorated = true;
}

/* --------------------------------- listen ---------------------------------- */
app
  .listen({ port: cfg.port, host: cfg.host })
  .then(() => {
    app.log.info(
      `CSP dashboard listening on http://${cfg.host}:${cfg.port} ` +
        `(ingest: POST /api/ingest, media: ${cfg.mediaDir || 'disabled'}, ` +
        `web: ${fs.existsSync(webDist) ? 'built' : 'dev — run vite'})`,
    );
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
