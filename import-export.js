#!/usr/bin/env node
/**
 * CSP bridge — history backfill CLI.
 *
 * Parses a WhatsApp "Export chat" .txt file and writes contract events
 * (with `"backfill": true`) straight into the bridge's outbox, from where
 * the normal delivery loop ships them to the dashboard.
 *
 *   node import-export.js --file "CSP - Administration.txt" \
 *        --group "CSP - Administration"
 *
 * Options:
 *   --file <path>          exported .txt (required)
 *   --group <name>         canonical group name; must match config.yaml
 *                          (or pass --jid explicitly)
 *   --jid <jid>            group JID if the group isn't in config.yaml
 *   --config <path>        config file (default ./config.yaml)
 *   --db <path>            outbox DB (default from config)
 *   --tz <zone>            timezone of the export (default from config)
 *   --date-format <DMY|MDY>  export date order (default DMY — Pakistan)
 *   --dry-run              parse and print a summary + samples; write nothing
 *
 * Handles Android exports (24h `10/07/2026, 17:22 - Sender: text` and 12h
 * `10/07/2026, 5:22 pm - Sender: text`) and iOS exports
 * (`[10/07/2026, 5:22:31 PM] Sender: text`), multi-line messages, system
 * lines, and `<Media omitted>` placeholders (emitted as system-note events).
 *
 * Event ids are deterministic (derived from group/timestamp/sender/text and
 * an occurrence counter), so re-running an import — or importing overlapping
 * exports — never creates duplicates: the outbox and the dashboard both
 * dedupe on event_id.
 *
 * Urdu / any non-Latin text passes through untouched. Only WhatsApp's
 * invisible directional marks (U+200E / U+200F) are stripped from line
 * edges — they are export formatting, not content.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BRIDGE_VERSION = '1.0.0';

/* ------------------------------------------------------------------ */
/* time helpers (standalone copies — this CLI has no TS build step)    */
/* ------------------------------------------------------------------ */

const dtfCache = new Map();
function formatter(timeZone) {
  let dtf = dtfCache.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, dtf);
  }
  return dtf;
}

function wallPartsOf(date, timeZone) {
  const parts = {};
  for (const p of formatter(timeZone).formatToParts(date)) parts[p.type] = p.value;
  return {
    year: +parts.year,
    month: +parts.month,
    day: +parts.day,
    hour: +parts.hour,
    minute: +parts.minute,
    second: +parts.second,
  };
}

function offsetMinutes(date, timeZone) {
  const w = wallPartsOf(date, timeZone);
  const asUTC = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  const dateSec = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((asUTC - dateSec) / 60000);
}

function toZonedISO(date, timeZone) {
  const w = wallPartsOf(date, timeZone);
  const off = offsetMinutes(date, timeZone);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return (
    `${p(w.year, 4)}-${p(w.month)}-${p(w.day)}T${p(w.hour)}:${p(w.minute)}:${p(w.second)}` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}

/** Wall-clock components in `timeZone` -> ISO-8601 string with offset. */
function wallToZonedISO(w, timeZone) {
  let guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second || 0);
  for (let i = 0; i < 2; i++) {
    const off = offsetMinutes(new Date(guess), timeZone);
    guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second || 0) - off * 60000;
  }
  return toZonedISO(new Date(guess), timeZone);
}

/* ------------------------------------------------------------------ */
/* deterministic event ids (same scheme as src/normalize.ts)           */
/* ------------------------------------------------------------------ */

function deterministicEventId(...parts) {
  // NUL separator, same scheme as src/normalize.ts. Free-text parts (sender
  // names, message text) contain spaces, so a space join would let two
  // different messages collide: ("Ahmed", "Khan ok") vs ("Ahmed Khan", "ok").
  const hash = crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
  const h = hash.slice(0, 32).split('');
  h[12] = '4';
  h[16] = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/* ------------------------------------------------------------------ */
/* the parser                                                          */
/* ------------------------------------------------------------------ */

// Matches the timestamp prefix of a new export line, Android or iOS:
//   10/07/2026, 17:22 - rest
//   10/07/2026, 5:22 pm - rest
//   [10/07/2026, 5:22:31 PM] rest
// Date separators / or . or -, optional seconds, optional am/pm (possibly
// preceded by a narrow no-break space U+202F), optional [brackets].
const LINE_RE = new RegExp(
  '^(\\[)?' + // 1 optional opening bracket (iOS)
    '(\\d{1,2})[\\/.\\-](\\d{1,2})[\\/.\\-](\\d{2,4})' + // 2,3,4 date
    ',?\\s+' +
    '(\\d{1,2}):(\\d{2})(?::(\\d{2}))?' + // 5,6,7 time
    '[\\s\\u202F\\u00A0]*([AaPp])?\\.?[Mm]?\\.?' + // 8 meridiem letter
    '(?:\\]\\s*|\\s+-\\s+)' + // closing "] " or " - "
    '([\\s\\S]*)$', // 9 rest of line
);

const MEDIA_PLACEHOLDER_RE =
  /^(?:<Media omitted>|<Media weggelaten>|image omitted|video omitted|audio omitted|voice message omitted|sticker omitted|GIF omitted|document omitted|Contact card omitted|<attached:\s*(.+?)>)$/i;

const STRIP_MARKS_RE = /^[‎‏﻿]+|[‎‏]+$/g;

// Recognizes WhatsApp's own system phrasings. Used both to classify system
// lines and to catch two format traps: (a) Android system lines whose text
// contains ": " (e.g. a quoted subject 'changed the subject to "M3: urgent"')
// which would otherwise be split as sender+message, and (b) iOS exports,
// which prefix system lines with the chat title as a pseudo-sender.
const SYSTEM_PHRASE_RE =
  /\badded\b|\bremoved\b|\bleft\b|you were added|joined using this group's invite link|changed the subject|changed the group name|changed this group's icon|created group|created this group|end-to-end encrypted|\bnow an admin\b|changed their phone number|turned (on|off) disappearing messages|changed the message timer/i;

function classifySystemLine(text) {
  const t = text.toLowerCase();
  if (/\badded\b|you were added|joined using this group's invite link/.test(t)) return 'participant_add';
  if (/\bremoved\b|\bleft\b/.test(t)) return 'participant_remove';
  if (/changed the subject|changed the group name/.test(t)) return 'subject_change';
  return 'notice';
}

// Some phone locales (Urdu/Arabic) write export timestamps with
// Arabic-Indic (٠-٩) or Extended Arabic-Indic (۰-۹) digits. Normalize the
// TIMESTAMP matching only — message content is never touched.
function normalizeDigits(line) {
  return line.replace(/[٠-٩۰-۹]/g, (d) => {
    const c = d.charCodeAt(0);
    return String(c >= 0x06f0 ? c - 0x06f0 : c - 0x0660);
  });
}

function senderToNumber(sender) {
  // Contact not saved -> export shows the raw number as the sender,
  // e.g. "+92 345 1234567".
  const compact = sender.replace(/[\s ().-]/g, '');
  if (/^\+\d{7,15}$/.test(compact)) return compact;
  return null;
}

/**
 * Parses the full text of a WhatsApp export.
 * Returns { events, stats } where events are contract events (backfill).
 */
function parseExportText(text, opts) {
  const { group, jid, timezone, dateFormat = 'DMY' } = opts;
  const lines = text.split(/\r?\n/);
  // A trailing newline yields one empty final element — an artifact of the
  // split, not a continuation line. Blank lines INSIDE a message survive.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  /** raw parsed items before event conversion */
  const items = [];
  let current = null;
  let skipped = 0;

  for (const rawLine of lines) {
    const line = rawLine.replace(STRIP_MARKS_RE, '');
    // Match against a digit-normalized copy (Urdu/Arabic-locale exports use
    // Arabic-Indic digits in timestamps) but slice all CONTENT from the
    // original line — the replacement is 1 char : 1 char, so offsets align
    // and message text (which may legitimately contain such digits) is
    // never altered.
    const norm = normalizeDigits(line);
    const m = LINE_RE.exec(norm);
    if (!m) {
      // Continuation of a multi-line message (or leading junk before the
      // first timestamped line).
      if (current) {
        current.text += '\n' + line;
      } else if (line.trim() !== '') {
        skipped++;
      }
      continue;
    }

    if (current) items.push(current);

    const [, , a, b, yearRaw, hourRaw, minuteRaw, secondRaw, meridiem] = m;
    const restRaw = line.slice(line.length - m[9].length);
    let day, month;
    if (dateFormat === 'MDY') {
      month = +a;
      day = +b;
    } else {
      day = +a;
      month = +b;
    }
    let year = +yearRaw;
    if (year < 100) year += 2000;
    let hour = +hourRaw;
    if (meridiem) {
      const pm = /p/i.test(meridiem);
      hour = (hour % 12) + (pm ? 12 : 0);
    }
    const wall = { year, month, day, hour, minute: +minuteRaw, second: +(secondRaw || 0) };

    const rest = restRaw.replace(STRIP_MARKS_RE, '');
    const colonIdx = rest.indexOf(': ');
    if (colonIdx > 0) {
      const senderCandidate = rest.slice(0, colonIdx).replace(STRIP_MARKS_RE, '');
      const textRaw = rest.slice(colonIdx + 2);
      const textHasSystemMark = /^[‎‏]/.test(textRaw);
      const text = textRaw.replace(STRIP_MARKS_RE, '');
      if (SYSTEM_PHRASE_RE.test(senderCandidate)) {
        // Android system line whose text happens to contain ": " (e.g.
        // 'changed the subject to "M3: urgent"') — no sender at all.
        current = { kind: 'system', wall, sender: null, text: rest };
      } else if (
        textHasSystemMark &&
        !MEDIA_PLACEHOLDER_RE.test(text.trim()) &&
        SYSTEM_PHRASE_RE.test(text)
      ) {
        // iOS export: system lines carry the chat title as a pseudo-sender
        // and the system text itself starts with U+200E.
        current = { kind: 'system', wall, sender: null, text };
      } else {
        current = { kind: 'message', wall, sender: senderCandidate, text };
      }
    } else {
      current = { kind: 'system', wall, sender: null, text: rest };
    }
  }
  if (current) items.push(current);

  // Convert to contract events. Occurrence counter keyed by content makes
  // identical same-minute messages distinct while staying stable across
  // re-exports (unlike a global line index, which shifts).
  const occurrence = new Map();
  const events = [];
  let messages = 0;
  let systems = 0;
  let mediaNotes = 0;

  for (const item of items) {
    const ts = wallToZonedISO(item.wall, timezone);
    const key = `${ts}|${item.sender ?? ''}|${item.text}`;
    const n = occurrence.get(key) ?? 0;
    occurrence.set(key, n + 1);

    const base = {
      event_id: deterministicEventId('backfill', jid, ts, item.sender ?? '', item.text, n),
      source_group: group,
      source_group_jid: jid,
      sender_name: null,
      sender_number: null,
      ts,
      caption: null,
      media: null,
      quoted_text: null,
      system_action: null,
      bridge_version: BRIDGE_VERSION,
      backfill: true,
    };

    if (item.kind === 'system') {
      systems++;
      events.push({
        ...base,
        message_type: 'system',
        raw_text: item.text,
        system_action: classifySystemLine(item.text),
      });
      continue;
    }

    const number = senderToNumber(item.sender);
    base.sender_name = number ? null : item.sender;
    base.sender_number = number;

    const mediaMatch = MEDIA_PLACEHOLDER_RE.exec(item.text.trim());
    if (mediaMatch) {
      // Media files are not in (or not imported from) the export; emit a
      // system-note event so the timeline still shows that media was sent.
      mediaNotes++;
      const detail = mediaMatch[1] ? ` (${mediaMatch[1]})` : '';
      events.push({
        ...base,
        message_type: 'system',
        raw_text: `${item.sender} sent media (omitted in export)${detail}`,
        system_action: 'media_omitted',
      });
      continue;
    }

    messages++;
    events.push({ ...base, message_type: 'text', raw_text: item.text });
  }

  return { events, stats: { messages, systems, media_notes: mediaNotes, skipped_lines: skipped } };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = { 'dry-run': false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args['dry-run'] = true;
    else if (a.startsWith('--')) args[a.slice(2)] = argv[++i];
  }
  return args;
}

function loadYamlConfig(configPath) {
  // yaml is a dependency of the bridge itself, so it's always installed.
  const YAML = require('yaml');
  return YAML.parse(fs.readFileSync(configPath, 'utf8'));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file || !args.group) {
    console.error(
      'Usage: node import-export.js --file "<export.txt>" --group "<Canonical Name>" ' +
        '[--jid <jid@g.us>] [--config config.yaml] [--db path] [--tz Asia/Karachi] ' +
        '[--date-format DMY|MDY] [--dry-run]',
    );
    process.exit(2);
  }

  const configPath = path.resolve(args.config ?? './config.yaml');
  let config = {};
  if (fs.existsSync(configPath)) {
    config = loadYamlConfig(configPath) ?? {};
  } else if (!args.jid || (!args.db && !args['dry-run'])) {
    console.error(`Config not found at ${configPath}; pass --config, or --jid (plus --db unless --dry-run).`);
    process.exit(2);
  }

  const timezone = args.tz ?? config.timezone ?? 'Asia/Karachi';
  const dateFormat = (args['date-format'] ?? 'DMY').toUpperCase();
  if (dateFormat !== 'DMY' && dateFormat !== 'MDY') {
    console.error('--date-format must be DMY or MDY');
    process.exit(2);
  }

  // Resolve the JID: explicit flag wins, else reverse-lookup by canonical name.
  let jid = args.jid ?? null;
  if (!jid) {
    for (const [j, name] of Object.entries(config.groups ?? {})) {
      if (name === args.group) {
        jid = j;
        break;
      }
    }
  }
  if (!jid) {
    console.error(
      `Group "${args.group}" not found in ${configPath} and no --jid given.\n` +
        `Known groups:\n` +
        Object.entries(config.groups ?? {})
          .map(([j, n]) => `  ${n}  ->  ${j}`)
          .join('\n'),
    );
    process.exit(2);
  }

  const filePath = path.resolve(args.file);
  const text = fs.readFileSync(filePath, 'utf8');
  const { events, stats } = parseExportText(text, {
    group: args.group,
    jid,
    timezone,
    dateFormat,
  });

  console.log(
    `Parsed ${filePath}\n` +
      `  text messages : ${stats.messages}\n` +
      `  system lines  : ${stats.systems}\n` +
      `  media notes   : ${stats.media_notes}\n` +
      `  skipped lines : ${stats.skipped_lines}\n` +
      `  total events  : ${events.length}`,
  );

  if (args['dry-run']) {
    console.log('\n--dry-run: first 5 events:');
    for (const e of events.slice(0, 5)) console.log(JSON.stringify(e, null, 2));
    return;
  }

  const dbPath = path.resolve(args.db ?? config.outbox_db ?? './data/outbox.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  // Same schema as src/outbox.ts — keep in sync.
  db.exec(`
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

  const insert = db.prepare(
    `INSERT OR IGNORE INTO outbox (event_id, json, created_at) VALUES (?, ?, ?)`,
  );
  const now = new Date().toISOString();
  let inserted = 0;
  const insertAll = db.transaction(() => {
    for (const e of events) {
      const res = insert.run(e.event_id, JSON.stringify(e), now);
      inserted += res.changes;
    }
  });
  insertAll();
  db.close();

  console.log(
    `\nQueued ${inserted} new events into ${dbPath} ` +
      `(${events.length - inserted} were already queued — dedupe by event_id).\n` +
      `The running bridge will deliver them within ~30 seconds; if the bridge\n` +
      `is not running, they deliver on its next start.`,
  );
}

module.exports = {
  parseExportText,
  deterministicEventId,
  wallToZonedISO,
  classifySystemLine,
  normalizeDigits,
};

if (require.main === module) {
  main();
}
