/**
 * Smoke test: POST a handful of realistic events to /api/ingest so the
 * dashboard lights up end-to-end WITHOUT needing the WhatsApp SIM paired.
 * This is exactly what the bridge does over the wire (same endpoint, same
 * Bearer auth, same event contract) — just driven by hand.
 *
 *   npm run smoke                 # against http://localhost:8000
 *   DASHBOARD_URL=... npm run smoke
 *
 * event_ids are fixed, so re-running is idempotent (you'll see duplicate:true)
 * — a live demonstration of the dedupe the real outbox relies on.
 */
const URL = (process.env.DASHBOARD_URL || 'http://localhost:8000').replace(/\/$/, '');
const SECRET = process.env.SHARED_SECRET || '';

if (!SECRET || SECRET === 'change-me') {
  console.error('SHARED_SECRET must be set (and not "change-me"). Copy .env.example to .env and set it.');
  process.exit(1);
}

const now = Date.now();
const at = (minAgo) => new Date(now - minAgo * 60_000).toISOString();

// Minimal builder for the bridge event contract.
const ev = (id, group, sender, text, extra = {}) => ({
  event_id: `smoke-${id}`,
  source_group: group,
  source_group_jid: '000000000000000@g.us',
  sender_name: sender,
  sender_number: null,
  ts: extra.ts || at(0),
  message_type: 'text',
  raw_text: text,
  caption: null,
  quoted_text: null,
  system_action: null,
  media: null,
  bridge_version: 'smoke',
  ...extra,
});

const EVENTS = [
  ev('power-off', 'CSP - Administration', '~CSP', 'Light off', { ts: at(90) }),
  ev('gen-on', 'CSP - Administration', 'M. Siddiq Operator', 'جنریٹر سٹارٹ کر دیا ہے', { ts: at(89) }),
  ev('power-on', 'CSP - Administration', '~CSP', 'Light ON', { ts: at(40) }),
  ev('gen-off', 'CSP - Administration', 'M. Siddiq Operator', 'جنریٹر بند', { ts: at(39) }),
  ev('labor-day', 'CSP - Administration', '~CSP', 'دن والی شفٹ میں17 بندے ڈیوٹی پر موجود ہیں', { ts: at(80) }),
  ev('labor-night', 'CSP - Administration', '~CSP', 'رات والی شفٹ میں13 بندے ڈیوٹی پر موجود ہیں', { ts: at(800) }),
  ev('m03-start', 'CSP - MACHINE #03', '~CSP', 'مشین نمبر03 سٹارٹ ہوگئ ہے', { ts: at(120) }),
  ev('m04-start', 'CSP - MACHINE #04', 'Asif Electric', 'مشین نمبر4 سٹارٹ ہو گئی ہے 1725 گھنٹے ہو گئے ہیں', { ts: at(30) }),
  ev('m05-maint', 'CSP - MACHINE #05', 'M. Siddiq Operator', 'مشین نمبر 05 کے فلٹر تبدیل کر رہے ہیں', { ts: at(50) }),
  ev('m03-issue', 'CSP - MACHINE #03', 'Nadeem CSP Operator', 'مشین نمبر 03 کا بلور دھواں مار رہا ہے', { ts: at(20) }),
  ev('stone-photo', 'CSP - STONE QUALITY', 'Ali Raza CSP Manager', 'A-Rehman Khan — Khanka Stone', { ts: at(15) }),
  // A heartbeat: liveness only, never enters the feed.
  {
    event_id: 'smoke-heartbeat',
    source_group: 'system',
    message_type: 'system',
    system_action: 'heartbeat',
    ts: at(0),
    bridge_version: 'smoke',
  },
];

async function post(e) {
  const res = await fetch(`${URL}/api/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
    body: JSON.stringify(e),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

(async () => {
  console.log(`Posting ${EVENTS.length} events to ${URL}/api/ingest ...\n`);
  let ok = 0;
  for (const e of EVENTS) {
    try {
      const { status, body } = await post(e);
      const tag = body.heartbeat ? 'heartbeat' : body.duplicate ? 'duplicate' : 'stored';
      console.log(`  ${String(status).padEnd(3)} ${tag.padEnd(9)} ${e.event_id}`);
      if (status === 200) ok++;
    } catch (err) {
      console.error(`  ERR ${e.event_id}: ${err.message}`);
    }
  }
  console.log(`\n${ok}/${EVENTS.length} accepted. Open the dashboard — the Floor tab should now show power ON, machines 03 (ISSUE) / 04 / 05, labor 17/13, and an alert or two.`);
})();
