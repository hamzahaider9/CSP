import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

/**
 * SQLite store for ingested bridge events. The primary key is `event_id`, so
 * `INSERT OR IGNORE` gives us the dedupe the bridge's outbox relies on: it
 * retries until it gets a 2xx, and re-delivered events (deterministic ids)
 * collapse to a single row. Nothing is ever lost, nothing is ever doubled.
 *
 * We keep the full original event in `json` (source of truth) and lift the
 * fields we filter/sort on into columns.
 */
export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      event_id         TEXT PRIMARY KEY,
      source_group     TEXT,
      source_group_jid TEXT,
      sender_name      TEXT,
      sender_number    TEXT,
      ts               TEXT,
      ts_epoch         INTEGER,
      message_type     TEXT,
      raw_text         TEXT,
      caption          TEXT,
      quoted_text      TEXT,
      system_action    TEXT,
      media_json       TEXT,
      backfill         INTEGER NOT NULL DEFAULT 0,
      bridge_version   TEXT,
      received_at      TEXT,
      json             TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_ts    ON events (ts_epoch);
    CREATE INDEX IF NOT EXISTS idx_events_group ON events (source_group);

    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // --- enrichment columns (added by migration so existing DBs upgrade) ---
  // parse_status: pending -> done | error, or skipped for events with nothing
  // to parse (system notices). parsed_json is the structured event the UI
  // derives from; parse_extracted holds sheet/meter key-values from images.
  const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map((c) => c.name));
  const addCol = (name, decl) => {
    if (!cols.has(name)) db.exec(`ALTER TABLE events ADD COLUMN ${name} ${decl}`);
  };
  addCol('parse_status', "TEXT NOT NULL DEFAULT 'pending'");
  addCol('parsed_json', 'TEXT');
  addCol('parse_confidence', 'REAL');
  addCol('parse_summary', 'TEXT');
  addCol('parse_extracted', 'TEXT');
  addCol('parse_model', 'TEXT');
  addCol('parse_error', 'TEXT');
  addCol('parse_attempts', 'INTEGER NOT NULL DEFAULT 0');
  addCol('enriched_at', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_parse ON events (parse_status)');

  return db;
}
