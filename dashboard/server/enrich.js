import fs from 'fs';
import path from 'path';
import Anthropic from '@anthropic-ai/sdk';

/**
 * LLM enrichment — the parser.
 *
 * Claude reads every ingested message (and, when present, its image) and
 * produces a structured operational event plus a confidence score. This runs
 * ASYNCHRONOUSLY, after the raw event is durably stored: the bridge's ingest
 * path never waits on an API call, and enrichment is fully re-runnable (change
 * the prompt, POST /api/reparse, and it re-reads history — nothing is
 * re-collected). No API key => the worker no-ops and the UI falls back to the
 * built-in phrase parser so the dashboard still runs offline.
 *
 * The structured output is constrained by a JSON schema, so the model's reply
 * is guaranteed to validate — no brittle text parsing on our side.
 */

// The operational vocabulary the dashboard's floor-state derivation consumes.
const OPS_FIELDS = {
  kind: {
    type: 'string',
    enum: ['POWER', 'GEN', 'MACHINE', 'LABOR', 'STONE_INTAKE', 'REPORT', 'OTHER', 'NONE'],
    description:
      'The operational category. POWER = grid electricity ("light"). GEN = generator. ' +
      'MACHINE = a crusher machine status. LABOR = shift head-count. STONE_INTAKE = raw stone ' +
      'photo/quality. REPORT = a photographed sheet (meter/accounts/lab/ops). OTHER = operational ' +
      'but none of these. NONE = chatter with no operational signal.',
  },
  power_state: {
    type: ['string', 'null'],
    enum: ['ON', 'OFF', null],
    description: 'For POWER or GEN: the new state. Otherwise null.',
  },
  machine: {
    type: ['string', 'null'],
    description: 'For MACHINE: the machine number as seen (e.g. "3", "03", "5"). Otherwise null.',
  },
  machine_cls: {
    type: ['string', 'null'],
    enum: ['RUNNING', 'STOPPED', 'MAINTENANCE', 'ISSUE', null],
    description:
      'For MACHINE: RUNNING (started), STOPPED (band/stopped), MAINTENANCE (filter/oil change), ' +
      'ISSUE (smoke/breakdown/fault). Otherwise null.',
  },
  filter_hours: {
    type: ['integer', 'null'],
    description: 'For MACHINE: filter runtime hours if stated (e.g. "1725 گھنٹے"). Otherwise null.',
  },
  labor_shift: {
    type: ['string', 'null'],
    enum: ['DAY', 'NIGHT', null],
    description: 'For LABOR: which shift (دن=DAY, رات=NIGHT). Otherwise null.',
  },
  labor_count: {
    type: ['integer', 'null'],
    description: 'For LABOR: number of workers present. Otherwise null.',
  },
  summary: {
    type: 'string',
    description: 'One short English sentence describing what the message reports.',
  },
  confidence: {
    type: 'number',
    description: 'Your confidence 0..1 that this classification is correct.',
  },
};

const TEXT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: OPS_FIELDS,
  required: Object.keys(OPS_FIELDS),
};

// Images can also be photographed sheets — pull any readable key/values out.
const IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...OPS_FIELDS,
    extracted: {
      type: 'array',
      description:
        'Readable data points from the image, especially if it is a photographed sheet ' +
        '(meter readings, quantities, cash figures, lab values). Empty if none.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          label: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['label', 'value'],
      },
    },
  },
  required: [...Object.keys(OPS_FIELDS), 'extracted'],
};

const SYSTEM = `You are the message parser for Commander Stone Products, a stone-crushing factory in Pakistan. Messages arrive from the factory's WhatsApp groups in a mix of Urdu, Roman-Urdu, and English — often terse, abbreviated, or with typos. Your job is to turn each message into one structured operational event.

Context you can rely on:
- "light" means grid electricity (POWER). "generator"/"جنریٹر" is the backup GEN.
- Groups named "MACHINE #03/#04/#05" carry status for that crusher; a bare "بند" (stopped) or "سٹارٹ" (started) there refers to that machine.
- Machine states: started=RUNNING, band/بند/stopped=STOPPED, filter/oil change (فلٹر/گیئر آئل تبدیل)=MAINTENANCE, smoke/دھواں/breakdown/fault=ISSUE.
- Labor lines look like "دن والی شفٹ میں 17 بندے" (DAY shift, 17) or "رات والی شفٹ میں 13".
- "STONE QUALITY" photos are raw-stone intake. Photographed report/meter/accounts/lab sheets are REPORT.

Do not force a classification. If a message is greetings, coordination, or otherwise has no operational signal, return kind=NONE with low-to-moderate confidence. Always fill summary and confidence.`;

function readImageBase64(mediaJson, mediaDir) {
  if (!mediaJson || !mediaDir) return null;
  try {
    const media = JSON.parse(mediaJson);
    if (!media || !media.local_path || !media.mime || !media.mime.startsWith('image/')) return null;
    // Only serve files that resolve under the configured media dir.
    const abs = path.resolve(media.local_path);
    const rel = path.relative(path.resolve(mediaDir), abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!fs.existsSync(abs)) return null;
    return { data: fs.readFileSync(abs).toString('base64'), media_type: media.mime };
  } catch {
    return null;
  }
}

// Map the model's flat result to the internal parsed shape the UI derives from.
function toParsed(r) {
  switch (r.kind) {
    case 'POWER':
      return r.power_state ? { kind: 'POWER', state: r.power_state } : null;
    case 'GEN':
      return r.power_state ? { kind: 'GEN', state: r.power_state } : null;
    case 'MACHINE':
      return r.machine && r.machine_cls
        ? {
            kind: 'MACHINE',
            machine: String(parseInt(r.machine, 10)).padStart(2, '0'),
            cls: r.machine_cls,
            hours: r.filter_hours ?? null,
          }
        : null;
    case 'LABOR':
      return r.labor_shift && r.labor_count != null
        ? { kind: 'LABOR', shift: r.labor_shift, count: r.labor_count }
        : null;
    default:
      return null;
  }
}

export function startEnrichment(db, cfg, log, deps = {}) {
  const claimStmt = db.prepare(
    `SELECT event_id, source_group, message_type, raw_text, caption, media_json, parse_attempts
     FROM events
     WHERE parse_status = 'pending' AND parse_attempts < @maxAttempts
     ORDER BY ts_epoch DESC LIMIT @limit`,
  );
  const doneStmt = db.prepare(
    `UPDATE events SET parse_status='done', parsed_json=@parsed_json, parse_confidence=@confidence,
       parse_summary=@summary, parse_extracted=@extracted, parse_model=@model, parse_error=NULL,
       enriched_at=@at WHERE event_id=@event_id`,
  );
  const failStmt = db.prepare(
    `UPDATE events SET parse_status=@status, parse_attempts=parse_attempts+1, parse_error=@error,
       parse_model=@model WHERE event_id=@event_id`,
  );

  if (!cfg.enrichEnabled) {
    log.warn(
      'LLM enrichment DISABLED (no ANTHROPIC_API_KEY, or ENRICH=off). ' +
        'Events stay pending; the UI falls back to the built-in phrase parser.',
    );
    return { enabled: false };
  }

  const client = deps.client || new Anthropic({ apiKey: cfg.anthropicApiKey });
  let running = false;

  async function enrichOne(row) {
    const image = readImageBase64(row.media_json, cfg.mediaDir);
    const text = row.raw_text || row.caption || '';
    const model = image ? cfg.enrichImageModel : cfg.enrichModel;
    const schema = image ? IMAGE_SCHEMA : TEXT_SCHEMA;

    const userContent = [];
    if (image) {
      userContent.push({
        type: 'image',
        source: { type: 'base64', media_type: image.media_type, data: image.data },
      });
    }
    userContent.push({
      type: 'text',
      text:
        `Source group: ${row.source_group || 'unknown'}\n` +
        `Message text: ${text || '(no text — see image)'}\n\n` +
        `Classify this into the structured operational event.` +
        (image
          ? ' The image is a photo from the group; if it is a photographed sheet, read its key values into "extracted".'
          : ''),
    });

    const res = await client.messages.create({
      model,
      max_tokens: 1024,
      system: SYSTEM,
      messages: [{ role: 'user', content: userContent }],
      output_config: { format: { type: 'json_schema', schema } },
    });

    const block = res.content.find((b) => b.type === 'text');
    const parsedResult = JSON.parse(block.text);
    return { parsedResult, model: res.model || model };
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const rows = claimStmt.all({ maxAttempts: cfg.enrichMaxAttempts, limit: 30 });
      // Bounded parallelism so a backlog drains without hammering rate limits.
      for (let i = 0; i < rows.length; i += cfg.enrichConcurrency) {
        const batch = rows.slice(i, i + cfg.enrichConcurrency);
        await Promise.all(
          batch.map(async (row) => {
            try {
              const { parsedResult, model } = await enrichOne(row);
              const parsed = toParsed(parsedResult);
              doneStmt.run({
                event_id: row.event_id,
                parsed_json: parsed ? JSON.stringify(parsed) : null,
                confidence: typeof parsedResult.confidence === 'number' ? parsedResult.confidence : null,
                summary: parsedResult.summary ?? null,
                extracted:
                  parsedResult.extracted && parsedResult.extracted.length
                    ? JSON.stringify(parsedResult.extracted)
                    : null,
                model,
                at: new Date().toISOString(),
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              const willRetry = row.parse_attempts + 1 < cfg.enrichMaxAttempts;
              failStmt.run({
                event_id: row.event_id,
                status: willRetry ? 'pending' : 'error',
                error: message.slice(0, 500),
                model: image_model_of(row, cfg),
              });
              if (row.parse_attempts === 0) {
                log.warn({ event_id: row.event_id, err: message }, 'enrichment failed; will retry');
              }
            }
          }),
        );
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), 5000);
  timer.unref();
  setImmediate(() => void tick());
  log.info(
    `LLM enrichment ENABLED (text: ${cfg.enrichModel}, image: ${cfg.enrichImageModel}, ` +
      `concurrency: ${cfg.enrichConcurrency})`,
  );
  return { enabled: true, kick: () => void tick() };
}

function image_model_of(row, cfg) {
  const hasImage = !!(row.media_json && row.media_json.includes('image/'));
  return hasImage ? cfg.enrichImageModel : cfg.enrichModel;
}
