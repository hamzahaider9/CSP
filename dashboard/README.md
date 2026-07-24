# csp-dashboard

The operations dashboard for Commander Stone Products — the other half of
[`csp-bridge`](../README.md). The bridge is a read-only WhatsApp listener that
POSTs every message it sees to `POST /api/ingest`. **This** is the service that
receives those events, stores them, and renders the operations UI.

```
WhatsApp groups → csp-bridge → POST /api/ingest → csp-dashboard (SQLite) → UI
                                (Bearer <shared_secret>)
```

The bridge does zero parsing. All the phrase-matching, Urdu handling, and
floor-state derivation happen here — client-side, from the live event stream —
so the dictionary can change without redeploying the bridge.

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
| `GET`  | `/api/events` | none¹ | UI read side. `?since=<ISO\|epoch>&group=<name>&limit=<n>&order=asc\|desc` |
| `GET`  | `/api/health` | none¹ | `{connected, last_heartbeat_at, last_event_at, event_count}` |
| `GET`  | `/media/*` | none¹ | Serves files from `MEDIA_DIR` (path-traversal guarded) |

¹ The whole service is meant to live behind Tailscale / a private network, same
as the bridge — the read endpoints are unauthenticated by design for V1. Put it
behind your network boundary, not the public internet.

## What's live vs. manual right now

The bridge only supplies the WhatsApp message stream, so only the parts driven
by it are live:

- **Live** (from `/api/events`): Floor power / generator / machine state /
  labor counts, the 24h power strip, the message feed, stone-intake photos,
  Alerts, and the Ingest tab's event log + bridge-liveness indicator.
- **Manual / placeholder** (labeled in the UI): Dispatch, Reports, Accounts,
  and the stock/diesel tiles. These come from sheets and the floor office, not
  WhatsApp — wire each to its own source (manual entry form, sheet import, or
  OCR of the report images) when you're ready. The data shown is sample data.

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
