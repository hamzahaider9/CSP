# csp-bridge

A small, always-on **read-only** service that sits inside the ~15 existing
WhatsApp groups of Commander Stone Products and forwards every message and
image it sees — normalized to a fixed JSON contract — to the CSP Operations
Dashboard's ingestion endpoint (`POST /api/ingest`).

It is the **only data pipe** into the dashboard. The bridge does **zero
parsing** — no phrase dictionaries, no Urdu handling, no business logic. It
captures, normalizes, delivers, and never loses an event. Parsing is the
dashboard's job.

> **The prime directive: the bridge NEVER sends a WhatsApp message.**
> Not a reply, not a read receipt, not a presence update, not a status.
> It is a silent listener. Nothing in this codebase calls any send API —
> keep it that way in every future change.
>
> *Wire-level footnote for the curious:* the WhatsApp protocol requires any
> linked device to acknowledge delivery of what it receives, and Baileys
> emits those protocol acks internally (plus an "unavailable" presence on
> connect, because the bridge sets `markOnlineOnConnect: false`). These are
> invisible to group members — identical to what every phone's linked
> device does — and cannot be disabled without breaking the session.
> "Read-only" therefore means: nothing a human in the groups can ever see,
> receive, or attribute to this account. The one optional send Baileys
> offers during media downloads (a re-upload request for expired media) is
> deliberately not wired up — see the note in `src/media.ts`.

## How it works

- **Baileys** (`@whiskeysockets/baileys`, pinned to `6.7.23`, the last
  stable release) speaks the WhatsApp Web multi-device protocol over
  WebSocket — no headless browser. The bridge runs as a *linked device* of
  a dedicated SIM registered as **"CSP Dashboard"**, added to all 15 groups
  as a normal member. Nobody's personal account is involved.
- Every captured item (text, reply, image, document, group system event)
  becomes one JSON event (contract below) and is written to a local SQLite
  **outbox before any delivery attempt**. A background loop POSTs
  undelivered rows to the dashboard every 30 s with per-row backoff. If the
  dashboard is down for a day, nothing is lost. The dashboard deduplicates
  on `event_id`, so retries are always safe.
- Media is downloaded and stored content-addressed under
  `{media_dir}/YYYY/MM/<sha256>.<ext>` (reposts dedupe). The event carries
  `local_path`; the dashboard reads it directly off the shared VPS disk.
  The event is persisted to the outbox **before** the download starts and
  held for up to 5 minutes while the file fetches; if the download fails
  (or the bridge crashes mid-download), the event still ships — with
  `media: null` — so a slow network can never lose a message. Media whose
  CDN link has expired (very old messages arriving via offline replay)
  also ships as `media: null`: requesting a re-upload would require the
  bridge to *send*, which it never does.

## Setup runbook (human steps)

1. **Buy a SIM** (any network with data). Put it in a spare Android phone.
2. **Register WhatsApp** on that phone. Display name: `CSP Dashboard`.
   Profile note: *"Automated log for factory dashboard. Does not reply."*
3. **Ali Raza adds the number** to all 15 CSP groups.
4. **Deploy this bridge** on the VPS (see *Deploying* below). Set
   `pairing_number` in `config.yaml` to the SIM's number (digits only,
   e.g. `923451234567`) and start the service. It prints a **pairing
   code** in the logs (`journalctl -u csp-bridge -f`). On the phone:
   *Settings → Linked Devices → Link with phone number* → enter the code.
   (Leave `pairing_number` empty to get a QR code instead.)
5. On connect, the bridge **logs every group it can see** with its JID
   (`1203630XXXXXXXX@g.us`) and live subject. Copy these into the
   `groups:` map in `config.yaml` (JID → canonical group name) and restart.
   Only mapped groups are captured.
6. **Confirm end-to-end:** send a test message in one group; it should
   appear in the dashboard's Feed tab within seconds.
7. Leave the phone **on the charger, on Wi-Fi, in the office**. Done.

### Re-pairing after a logout

If WhatsApp ever logs the device out (the log shows a CRITICAL
`logged out` line and the bridge stops reconnecting — deliberately):

```bash
sudo systemctl stop csp-bridge
mv session session.dead.$(date +%F)     # keep it for forensics
sudo systemctl start csp-bridge         # prints a fresh pairing code
```

The outbox and media store are untouched by re-pairing; no events are lost.

## The event contract

Every captured item becomes exactly one JSON event:

```json
{
  "event_id": "uuid-v4",
  "source_group": "CSP - MACHINE #03",
  "source_group_jid": "1203630XXXXXXXX@g.us",
  "sender_name": "Nadeem CSP Operator",
  "sender_number": "+92345XXXXXXX",
  "ts": "2026-07-10T17:22:00+05:00",
  "message_type": "text | image | document | system",
  "raw_text": "مشین نمبر 03 کا بلور دھواں مار رہا ہے",
  "caption": null,
  "media": {
    "filename": "a3f9c2….jpg",
    "mime": "image/jpeg",
    "sha256": "…",
    "size_bytes": 184223,
    "local_path": "/data/media/2026/07/a3f9c2….jpg"
  },
  "quoted_text": null,
  "system_action": null,
  "bridge_version": "1.0.0"
}
```

Rules:

- `ts` is always **Asia/Karachi, ISO-8601 with offset**.
- `source_group` is the canonical name from config (people rename groups;
  the JID is the stable routing key, the canonical name never changes).
- `sender_name` is the WhatsApp push name; `sender_number` is E.164 derived
  from the sender JID. If WhatsApp only exposes an anonymized LID for the
  sender, `sender_number` is `null` rather than wrong.
- Image/document captions are duplicated into **both** `caption` and
  `raw_text`, so downstream text parsing always sees them.
- System events (`message_type: "system"`) carry
  `system_action`: `participant_add`, `participant_remove`,
  `subject_change`, `media_omitted` (backfill only), `heartbeat`, or
  `notice` (backfill lines that fit no other class).
- Backfilled events additionally carry `"backfill": true`.
- UTF-8 throughout; **Urdu is never stripped or transliterated**.
- `event_id` is a UUID **derived deterministically** from the WhatsApp
  message identity (group JID + message id + sender), so a message
  redelivered after a reconnect maps to the same `event_id` and the
  outbox + dashboard dedupe make replays harmless, end-to-end. Heartbeats
  use random UUIDs.

Captured: text, extended text (replies, with `quoted_text`), images,
documents, group system events (participant add/remove, subject change).
Ignored: reactions, polls, calls, stickers, audio/video (voice notes are a
V2 item), view-once media, DMs, statuses, unknown groups (logged once so
new groups get noticed and mapped).

## History backfill

WhatsApp's *Export chat* (.txt, without media) covers the time before the
bridge joined:

```bash
node import-export.js --file "CSP - Administration.txt" \
     --group "CSP - Administration"
```

- Handles Android 24 h (`10/07/2026, 17:22 - Sender: text`), Android 12 h
  (`… 5:22 pm - …`) and iOS (`[10/07/2026, 5:22:31 PM] Sender: text`)
  formats, multi-line messages, and mixed English/Urdu/Roman-Urdu content.
- `<Media omitted>` placeholders become `system` events with
  `system_action: "media_omitted"`.
- Dates are read as **DD/MM/YYYY** by default (`--date-format MDY` for
  US-style exports).
- Events go straight into the outbox with `"backfill": true`; the running
  bridge delivers them like anything else. Event ids are deterministic, so
  re-running an import (or importing overlapping exports) never duplicates.
- `--dry-run` prints a parse summary and sample events without writing.

## Reliability & self-monitoring

- **`GET :3001/health`** →
  `{connected, last_message_at, outbox_pending, session_age_days, phone_last_seen}`.
  `phone_last_seen` is best-effort (from the session's account-sync
  timestamp); the weekly human check of the office phone remains the
  authoritative one.
- **Heartbeat:** every 5 min the bridge POSTs a tiny
  `system/heartbeat` event directly to the dashboard (deliberately *not*
  through the outbox — a stale heartbeat delivered late would lie about
  liveness). The dashboard shows "Bridge: live / last seen X min ago".
- **Silence alarm:** these groups produce messages all day. If nothing
  arrives for `max_quiet_minutes` (default 120) between 06:00–23:00 PKT,
  the bridge logs **CRITICAL** (pino `fatal` level, `alarm: "SILENCE"`).
  V2 wires this to email/Telegram (`HealthMonitor.notifyOwner` is the hook).
- **Reconnects:** exponential backoff 5 s → 10 s → 30 s → 60 s, capped at
  5 min. On `loggedOut` it alerts loudly and *stops* reconnecting (see
  re-pairing above) — looping on a dead session invites rate-limiting.
- **Session backup:** nightly (03:00 PKT) tar-gzip of `./session/` into
  `./backups/`, newest 7 kept.
- **Logs:** structured (pino) to stdout *and* daily-rotated files under
  `./logs/`, 14 days kept.

## Config

See [`config.yaml`](config.yaml) — dashboard URL, shared secret, media dir,
timezone, quiet-alarm threshold, paths, and the JID → canonical-name group
map. `DASHBOARD_URL`, `SHARED_SECRET` and `MEDIA_DIR` can be supplied as
environment variables instead so no real secret lives in git. The bridge
refuses to start while `shared_secret` is still `change-me`.

## Deploying

```bash
npm ci
npm run build          # tsc -> dist/
npm test               # unit tests (parser, normalizer, outbox, time)
sudo cp deploy/csp-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now csp-bridge
journalctl -u csp-bridge -f    # watch for the pairing code on first run
```

Node **20.19+ / 22.12+ / 23+** (older runtimes cannot `require()` the
ESM-only Baileys package; the service checks at startup and exits with a
clear message). The VPS is reachable only over Tailscale; nothing is public.
Docker is optional — if you use it, bind-mount `session/`, `data/`,
`backups/` and the media dir, or a container rebuild will cost you the
pairing and the outbox.

Baileys is **pinned exactly** (`6.7.23`). WhatsApp protocol updates
occasionally break unofficial clients; the intended fix flow is: bump the
pin on a test checkout, `npm ci && npm run build && npm test`, then
`git pull && systemctl restart csp-bridge` on the VPS.

## Known risks (accepted stances)

- *Unofficial protocol → possible disconnects/bans.* Mitigated by strict
  read-only behavior (senders get banned; listeners rarely), a single
  linked session, no bulk actions, backoff reconnects, session backups.
  Residual risk accepted: the SIM is disposable, no person's account is
  ever at stake.
- *Multi-device sessions eventually need the phone online.* The SIM lives
  in a cheap Android in the factory office, on a charger, on Wi-Fi, with a
  weekly "phone seen online" human check.
- *WhatsApp updates break Baileys occasionally.* Version pinned; watch the
  repo; the service is designed so an update is `git pull && restart`.

## Repo layout

```
csp-bridge/
  src/
    index.ts          # connect, listen, wire everything (read-only!)
    config.ts         # config.yaml loader + validation
    types.ts          # the event contract
    time.ts           # Asia/Karachi ISO-8601 helpers
    normalize.ts      # WAMessage -> event contract
    media.ts          # download, sha256, content-addressed store
    outbox.ts         # SQLite queue + delivery loop
    health.ts         # /health, heartbeat, silence alarm
    backup.ts         # nightly session tar.gz
  test/               # vitest unit tests
  import-export.js    # .txt backfill CLI (plain JS, no build step)
  config.yaml
  deploy/csp-bridge.service
```

## V1 vs V2

**V1 (this):** connect, listen, normalize, media store, outbox delivery,
health endpoint, heartbeat, silence alarm (log-level), backfill CLI,
runbook.

**V2 (hooks left in place):** owner notifications for CRITICAL alarms
(email/Telegram — `HealthMonitor.notifyOwner`); multipart media upload for
split bridge/dashboard deployment (TODO hook in `src/media.ts`); voice-note
capture (store the .ogg, no transcription); a tiny read-only outbox status
page.
