# csp-dashboard

The operations dashboard for Commander Stone Products — the other half of
[`csp-bridge`](../README.md). The bridge is a read-only WhatsApp listener that
POSTs every message it sees to `POST /api/ingest`. **This** is the service that
receives those events, stores them, and renders the operations UI.

```
WhatsApp groups → csp-bridge → POST /api/ingest → csp-dashboard (SQLite) → UI
                                (Bearer <shared_secret>)
```

The bridge does zero parsing. **Claude parses every message and image** here,
on the dashboard side, into a structured operational event — the floor-state
derivation runs off that. A built-in phrase dictionary is kept only as an
offline fallback for when the LLM isn't configured.

### The LLM parser (enrichment)

Real WhatsApp messages are messy — mixed Urdu / Roman-Urdu / English, typos,
and photographed sheets a substring matcher can't touch. So the parser is an
LLM, wired as an **async enrichment step that runs after durable ingest**:

```
POST /api/ingest → store raw event (source of truth) → 200      ← never blocks
                              │
                              ▼  (async worker, every 5s + on ingest)
                        Claude (structured output)
                   text → operational event + confidence
                   image → same + extracted sheet key/values
                              │
                              ▼
                     parsed written back to the event row
```

Because enrichment happens *after* the event is durably stored, an API outage
or rate-limit never risks losing a message — the raw event is safe and simply
re-parses later. It's also **re-runnable**: edit the prompt/schema and
`POST /api/reparse` (Bearer-authed) re-reads history — nothing is re-collected.

- **Text** is classified into the operational schema (`POWER`/`GEN`/`MACHINE`/
  `LABOR`/…) with a **confidence** score. Low-confidence parses surface in the
  **Alerts** review queue.
- **Images** (machine photos, and photographed meter/accounts/lab sheets) are
  read with Claude vision — operational signal plus any readable key/values
  extracted into structured pairs, shown in the Ingest log.
- **Model:** `claude-opus-4-8` by default. Set `ENRICH_MODEL=claude-haiku-4-5`
  to cut cost on the high-volume text path; images stay on Opus.
- **No key?** The parser is disabled and the UI falls back to the built-in
  phrase dictionary, so the dashboard still runs (and the smoke test still
  lights up the Floor). The Ingest tab shows the parser's live status.

Verify the worker offline (mock Claude client, no key needed): `npm run selftest`.

## Quick start (local, no WhatsApp needed)

```bash
cd dashboard
cp .env.example .env          # then set SHARED_SECRET to any long string
npm install                   # builds better-sqlite3 (native)
npm run build                 # bundles the UI into web/dist
npm start                     # server + UI on http://localhost:8000

# in another terminal — fire realistic events at the ingest endpoint:
npm run smoke
```

Open <http://localhost:8000> and the **Floor** tab lights up: power ON,
machines 03 (ISSUE) / 04 / 05, labor 17/13, a couple of alerts, and the live
message feed. Re-run `npm run smoke` and you'll see `duplicate` responses —
that's the `event_id` dedupe the bridge's outbox depends on.

### Dev mode (hot reload)

```bash
npm run dev        # server on :8000, Vite UI on :5173 (proxies /api → :8000)
```
Open <http://localhost:5173>. Edit anything under `web/src` and it hot-reloads.

## Wiring the real bridge to it

In the bridge's `config.yaml` (or its env):

```yaml
dashboard_url: "http://<dashboard-host>:8000"
shared_secret: "<the same string you put in dashboard/.env>"
```

The secrets must match exactly — the dashboard checks the Bearer token in
constant time and returns `401` on mismatch. If bridge and dashboard run on the
same VPS and share the media disk, set `MEDIA_DIR` in `.env` to the bridge's
`media_dir`; image events then render thumbnails via `/media/...`.

## API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/ingest` | `Bearer <secret>` | The bridge's pipe. Idempotent on `event_id`. Heartbeats update liveness only. |
| `GET`  | `/api/events` | none¹ | UI read side. `?since=<ISO\|epoch>&group=<name>&limit=<n>&order=asc\|desc`. Each event carries an `enrichment` object (the LLM parse). |
| `GET`  | `/api/health` | none¹ | `{connected, last_heartbeat_at, last_event_at, event_count, enrichment}` |
| `POST` | `/api/reparse` | `Bearer <secret>` | Re-queue all parsed events for the LLM parser (after prompt/schema changes). |
| `GET`  | `/media/*` | none¹ | Serves files from `MEDIA_DIR` (path-traversal guarded) |

¹ The whole service is meant to live behind Tailscale / a private network, same
as the bridge — the read endpoints are unauthenticated by design for V1. Put it
behind your network boundary, not the public internet.

## What's live vs. manual right now

The bridge only supplies the WhatsApp message stream, so only the parts driven
by it are live:

- **Live** (from `/api/events`, LLM-parsed): Floor power / generator / machine
  state / labor counts, the 24h power strip, the message feed, stone-intake
  photos, Alerts (incl. the low-confidence review queue), and the Ingest tab's
  event log + parser/bridge status.
- **Manual / placeholder** (labeled in the UI): Dispatch, Reports, Accounts,
  and the stock/diesel tiles. These come from sheets and the floor office. The
  LLM parser already *extracts* key/values from photographed sheets (shown in
  the Ingest log) — feeding those extractions into these tabs (meter readings,
  cash figures, stock) is the natural next step. The data shown is sample data.

Settings (product rates, diesel rate, filter threshold, phrase dictionary) are
saved in the browser (`localStorage`). A server-side shared dictionary is the
natural next step so every viewer sees the same mappings.

## Layout

```
dashboard/
  server/
    index.js     # Fastify: /api/ingest, /api/events, /api/health, static + media
    config.js    # env config (refuses to start on a "change-me" secret)
    db.js        # SQLite schema (events keyed on event_id, meta kv)
  web/
    index.html
    src/
      App.jsx    # the dashboard UI, wired to the live API
      main.jsx
      index.css
  scripts/
    smoke.js     # POST sample events to /api/ingest (no WhatsApp needed)
  vite.config.js, tailwind.config.js, postcss.config.js
  .env.example
```

## Notes

- Node **20.19+ / 22.12+** (matches the bridge; better-sqlite3 + ESM).
- `data/` (the SQLite DB) and `web/dist/` are gitignored; `.env` too.
- The dashboard never sends anything to WhatsApp — it only ever reads from the
  bridge. The bridge's prime directive (never send a message) is unaffected by
  anything here.
