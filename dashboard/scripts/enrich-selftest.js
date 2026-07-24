/**
 * Offline self-test for the enrichment worker — no API key or network needed.
 * Injects a mock Claude client and verifies the full path: claim pending row →
 * build request (with image bytes read off disk) → parse structured reply →
 * map to the internal event shape → write back to SQLite.
 *
 *   node scripts/enrich-selftest.js
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert';
import { openDb } from '../server/db.js';
import { startEnrichment } from '../server/enrich.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'csp-enrich-'));
const mediaDir = path.join(tmp, 'media');
fs.mkdirSync(mediaDir, { recursive: true });

// A 1x1 PNG so readImageBase64 has a real file to encode.
const pngB64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const imgPath = path.join(mediaDir, 'stone.png');
fs.writeFileSync(imgPath, Buffer.from(pngB64, 'base64'));

const db = openDb(path.join(tmp, 'test.db'));
const insert = db.prepare(`
  INSERT INTO events (event_id, source_group, ts, ts_epoch, message_type, raw_text, caption,
                      media_json, received_at, json, parse_status)
  VALUES (@event_id, @source_group, @ts, @ts_epoch, @message_type, @raw_text, @caption,
          @media_json, @received_at, @json, 'pending')
`);
const now = '2026-07-08T11:00:00+05:00';
insert.run({
  event_id: 'txt-1', source_group: 'CSP - MACHINE #03', ts: now, ts_epoch: 1,
  message_type: 'text', raw_text: 'مشین نمبر 03 کا بلور دھواں مار رہا ہے', caption: null,
  media_json: null, received_at: now, json: '{}',
});
insert.run({
  event_id: 'img-1', source_group: 'CSP - STONE QUALITY', ts: now, ts_epoch: 2,
  message_type: 'image', raw_text: null, caption: 'A-Rehman Khan',
  media_json: JSON.stringify({ local_path: imgPath, mime: 'image/png' }),
  received_at: now, json: '{}',
});

let sawImageBlock = false;
const mockClient = {
  messages: {
    async create(params) {
      const hasImage = params.messages[0].content.some((b) => b.type === 'image');
      if (hasImage) sawImageBlock = true;
      const obj = hasImage
        ? {
            kind: 'STONE_INTAKE', power_state: null, machine: null, machine_cls: null,
            filter_hours: null, labor_shift: null, labor_count: null,
            summary: 'Raw stone photo from supplier', confidence: 0.8,
            extracted: [{ label: 'supplier', value: 'A-Rehman Khan' }],
          }
        : {
            kind: 'MACHINE', power_state: null, machine: '3', machine_cls: 'ISSUE',
            filter_hours: null, labor_shift: null, labor_count: null,
            summary: 'Machine 3 blower emitting smoke', confidence: 0.92,
          };
      return { content: [{ type: 'text', text: JSON.stringify(obj) }], model: params.model };
    },
  },
};

const cfg = {
  mediaDir, enrichEnabled: true, enrichModel: 'mock-text', enrichImageModel: 'mock-image',
  enrichConcurrency: 2, enrichMaxAttempts: 4, anthropicApiKey: 'x',
};
const log = { info() {}, warn() {}, error() {} };

const worker = startEnrichment(db, cfg, log, { client: mockClient });
assert(worker.enabled, 'worker should be enabled');
worker.kick();

const deadline = Date.now() + 5000;
const row = db.prepare('SELECT * FROM events WHERE event_id = ?');
while (Date.now() < deadline) {
  const a = row.get('txt-1');
  const b = row.get('img-1');
  if (a.parse_status === 'done' && b.parse_status === 'done') break;
  await new Promise((r) => setTimeout(r, 100));
}

const txt = row.get('txt-1');
const img = row.get('img-1');

assert.strictEqual(txt.parse_status, 'done', 'text event enriched');
assert.deepStrictEqual(JSON.parse(txt.parsed_json), { kind: 'MACHINE', machine: '03', cls: 'ISSUE', hours: null }, 'machine mapped + zero-padded');
assert.strictEqual(txt.parse_confidence, 0.92, 'confidence stored');
assert.match(txt.parse_summary, /blower/, 'summary stored');
assert.strictEqual(txt.parse_model, 'mock-text', 'text model recorded');

assert.strictEqual(img.parse_status, 'done', 'image event enriched');
assert.strictEqual(img.parsed_json, null, 'STONE_INTAKE maps to no operational event');
assert.deepStrictEqual(JSON.parse(img.parse_extracted), [{ label: 'supplier', value: 'A-Rehman Khan' }], 'extracted stored');
assert.strictEqual(img.parse_model, 'mock-image', 'image model recorded');
assert(sawImageBlock, 'image bytes were read off disk and sent to the model');

db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('enrich self-test PASSED — request build, image read, mapping, and DB writes all verified.');
