import './preflight'; // must stay the first import — fails fast on unsupported Node
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  WAMessage,
  WAMessageStubType,
  WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { loadConfig } from './config';
import { Outbox } from './outbox';
import { HealthMonitor } from './health';
import { SessionBackup } from './backup';
import { storeMedia } from './media';
import {
  jidToE164,
  messageTimestampToDate,
  normalizeMessage,
  systemEvent,
} from './normalize';
import { BridgeEvent, BRIDGE_VERSION, SystemAction } from './types';

/**
 * CSP WhatsApp Bridge — a READ-ONLY listener.
 *
 * THE PRIME DIRECTIVE: no code in this service ever initiates a WhatsApp
 * send — no messages, no read receipts, no presence updates, no statuses,
 * no reactions. Nothing here calls sock.sendMessage / readMessages /
 * sendPresenceUpdate / chatModify, and media downloads deliberately omit
 * the re-upload request hook (see src/media.ts). Keep it that way.
 *
 * Wire-level honesty: the WhatsApp protocol itself requires a linked device
 * to acknowledge delivery of what it receives, and Baileys emits those
 * protocol acks (and an "unavailable" presence on connect, since we set
 * markOnlineOnConnect: false) internally. These are invisible to group
 * members — identical to any phone's linked device — and cannot be disabled
 * without breaking the session. "Read-only" means: nothing a human in the
 * groups can ever see or receive from this account.
 */

// Reconnect backoff per the spec: 5s -> 10s -> 30s -> 60s, cap 5 min.
const BACKOFF_STEPS_MS = [5_000, 10_000, 30_000, 60_000, 120_000, 300_000];

// How long a media event may wait in the outbox for its download before it
// ships with media: null anyway (also the crash-recovery bound: if we die
// mid-download, the row becomes due after this and is delivered without
// media — the event itself can no longer be lost once enqueued).
const MEDIA_HOLD_MS = 5 * 60_000;

function backoffFor(attempt: number): number {
  return BACKOFF_STEPS_MS[Math.min(attempt, BACKOFF_STEPS_MS.length - 1)];
}

async function main(): Promise<void> {
  const config = loadConfig();

  fs.mkdirSync(config.logs_dir, { recursive: true });
  const logger = pino({
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service: 'csp-bridge', version: BRIDGE_VERSION },
    transport: {
      targets: [
        // stdout (journald picks this up under systemd)
        { target: 'pino/file', options: { destination: 1 }, level: process.env.LOG_LEVEL ?? 'info' },
        // daily-rotated files, 14 kept
        {
          target: 'pino-roll',
          options: {
            file: path.join(config.logs_dir, 'bridge'),
            frequency: 'daily',
            extension: '.log',
            mkdir: true,
            limit: { count: 14 },
          },
          level: process.env.LOG_LEVEL ?? 'info',
        },
      ],
    },
  });

  logger.info(
    { version: BRIDGE_VERSION, groups: Object.keys(config.groups).length },
    'CSP bridge starting (read-only listener — this service never sends)',
  );

  const outbox = new Outbox(
    config.outbox_db,
    config.dashboard_url,
    config.shared_secret,
    logger.child({ module: 'outbox' }),
  );
  outbox.start();

  const health = new HealthMonitor({
    port: config.health_port,
    host: config.health_host,
    timezone: config.timezone,
    maxQuietMinutes: config.max_quiet_minutes,
    sessionDir: config.session_dir,
    dashboardUrl: config.dashboard_url,
    sharedSecret: config.shared_secret,
    logger: logger.child({ module: 'health' }),
    outbox,
  });
  await health.start();

  const backup = new SessionBackup(
    config.session_dir,
    config.backups_dir,
    config.timezone,
    logger.child({ module: 'backup' }),
  );
  backup.start();

  const mediaLogger = logger.child({ module: 'media' });
  let sock: WASocket | null = null;
  let reconnectAttempt = 0;
  let stopping = false;
  let pairingRequested = false;
  let warnedPossiblyCorruptSession = false;
  const warnedUnknownGroups = new Set<string>();

  /** All (re)connects go through here so a rejected connect() can never
   *  silently kill the reconnect chain (it re-schedules itself). */
  function safeConnect(): void {
    if (stopping) return;
    connect().catch((err) => {
      const wait = backoffFor(reconnectAttempt);
      reconnectAttempt++;
      logger.error(
        { err: err instanceof Error ? err.stack : String(err), retry_in_ms: wait },
        'connect() failed; retrying',
      );
      setTimeout(safeConnect, wait);
    });
  }

  /** Persist an event, treating a storage failure as the emergency it is:
   *  WhatsApp has already acked the message, so if SQLite cannot take it the
   *  full event JSON goes into a FATAL log line as the recovery copy. */
  function persist(event: BridgeEvent, hold = false): boolean {
    try {
      return hold ? outbox.enqueueHeld(event, MEDIA_HOLD_MS) : outbox.enqueue(event);
    } catch (err) {
      logger.fatal(
        { err: err instanceof Error ? err.message : String(err), event },
        'FAILED TO PERSIST EVENT — full event embedded in this log line for manual recovery',
      );
      return false;
    }
  }

  /** Group system events arrive as stub messages (no .message body). Using
   *  the stub's own message id keeps event ids deterministic, so a stub
   *  redelivered after a reconnect dedupes instead of duplicating — and
   *  unlike Baileys' groups.update event, stubs only exist when something
   *  actually happened (groupFetchAllParticipating re-emits groups.update
   *  with a subject on every connect, which must NOT become an event). */
  function stubToSystemEvent(msg: WAMessage, groupName: string, remoteJid: string): BridgeEvent | null {
    const stub = msg.messageStubType;
    if (!stub) return null;
    const params = msg.messageStubParameters ?? [];
    const actorJid = msg.key?.participant ?? null;
    const actorNumber = jidToE164(actorJid);
    const actor = actorNumber ?? msg.pushName ?? 'someone';
    const who = params.map((p) => jidToE164(p) ?? p).join(', ');

    let action: SystemAction;
    let text: string;
    switch (stub) {
      case WAMessageStubType.GROUP_CHANGE_SUBJECT:
        action = 'subject_change';
        text = `${actor} changed the subject to "${params[0] ?? ''}" (canonical name stays "${groupName}")`;
        break;
      case WAMessageStubType.GROUP_PARTICIPANT_ADD:
      case WAMessageStubType.GROUP_PARTICIPANT_INVITE:
      case WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
        action = 'participant_add';
        text = `${actor} added ${who}`;
        break;
      case WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
        action = 'participant_remove';
        text = `${actor} removed ${who}`;
        break;
      case WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
        action = 'participant_remove';
        text = `${who || actor} left`;
        break;
      default:
        return null; // icon changes, settings changes, etc. — not audit-relevant
    }

    return systemEvent({
      groupJid: remoteJid,
      groupName,
      action,
      text,
      timezone: config.timezone,
      date: messageTimestampToDate(msg),
      idParts: [msg.key?.id ?? '', stub],
      actorName: msg.pushName ?? null,
      actorNumber,
    });
  }

  async function connect(): Promise<void> {
    if (stopping) return;

    const credsPath = path.join(config.session_dir, 'creds.json');
    const credsExisted = fs.existsSync(credsPath);
    const { state, saveCreds } = await useMultiFileAuthState(config.session_dir);
    if (credsExisted && !state.creds.registered && !warnedPossiblyCorruptSession) {
      warnedPossiblyCorruptSession = true;
      logger.fatal(
        { sessionDir: config.session_dir },
        'creds.json exists but the session is unregistered. If this bridge was ' +
          'previously paired, the session file may be corrupt — STOP and restore ' +
          `the newest archive from ${config.backups_dir} instead of re-pairing. ` +
          'If this is the first pairing, ignore this message.',
      );
    }

    // Best effort: ask WhatsApp which web version to present. On failure use
    // Baileys' baked-in default — never pass an undefined version, which
    // would override that default and break the handshake.
    let waVersion: [number, number, number] | undefined;
    try {
      const fetched = await fetchLatestBaileysVersion();
      waVersion = fetched.version as [number, number, number];
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'could not fetch latest WA web version; using library default',
      );
    }

    const waLogger = logger.child({ module: 'baileys' });
    waLogger.level = process.env.BAILEYS_LOG_LEVEL ?? 'warn';

    const s = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      logger: waLogger,
      // Read-only posture: never announce presence, never sync full history.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false,
      browser: Browsers.ubuntu('CSP Dashboard Bridge'),
      // Only used to re-send OUR OWN messages on demand — we never send, so
      // there is never anything to resend.
      getMessage: async () => undefined,
    });
    sock = s;

    s.ev.on('creds.update', saveCreds);

    s.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (config.pairing_number && !state.creds.registered && !pairingRequested) {
          pairingRequested = true;
          s.requestPairingCode(config.pairing_number)
            .then((code) => {
              const pretty = code.match(/.{1,4}/g)?.join('-') ?? code;
              logger.warn(
                `\n==============================================\n` +
                  `  PAIRING CODE:  ${pretty}\n` +
                  `  On the phone: Linked Devices -> Link with\n` +
                  `  phone number -> enter this code.\n` +
                  `==============================================`,
              );
            })
            .catch((err) => {
              pairingRequested = false;
              logger.error({ err: err?.message }, 'failed to request pairing code');
            });
        } else if (!config.pairing_number) {
          logger.warn('scan this QR from the phone (Linked Devices -> Link a device):');
          qrcode.generate(qr, { small: true });
        }
      }

      if (connection === 'open') {
        reconnectAttempt = 0;
        health.connected = true;
        logger.info('connected to WhatsApp');
        void logVisibleGroups(s);
      }

      if (connection === 'close') {
        health.connected = false;
        const boom = lastDisconnect?.error as Boom | undefined;
        const statusCode = boom?.output?.statusCode;

        if (stopping) return;

        // If pairing never completed on this socket, the pairing code /
        // QR died with it — let the next socket issue a fresh one.
        if (!state.creds.registered) pairingRequested = false;

        if (statusCode === DisconnectReason.loggedOut) {
          // Do NOT loop on a dead session. Alert loudly and wait for a human
          // to re-pair (delete ./session, restart, enter new pairing code).
          logger.fatal(
            { statusCode },
            'CRITICAL: WhatsApp logged this device out. The bridge is DOWN. ' +
              `To recover: stop the service, move ${config.session_dir} aside, ` +
              'restart, and pair again (README: "Re-pairing after a logout"). ' +
              'Health endpoint stays up; outbox is preserved.',
          );
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          // Normal after pairing: WhatsApp asks for a fresh socket.
          logger.info('restart required (normal after pairing) — reconnecting now');
          safeConnect();
          return;
        }

        const wait = backoffFor(reconnectAttempt);
        reconnectAttempt++;
        logger.warn(
          { statusCode, err: boom?.message, attempt: reconnectAttempt, retry_in_ms: wait },
          'connection closed; reconnecting with backoff',
        );
        setTimeout(safeConnect, wait);
      }
    });

    s.ev.on('messages.upsert', async ({ messages, type }) => {
      // 'notify' = live messages; 'append' = messages delivered late (e.g.
      // queued while the bridge was offline). Both are real content the
      // factory sent — process both. Deterministic event ids make any
      // replay overlap harmless.
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages) {
        try {
          const remoteJid = msg.key?.remoteJid ?? '';
          const groupName = config.groups[remoteJid];
          if (remoteJid.endsWith('@g.us') && !groupName && !warnedUnknownGroups.has(remoteJid)) {
            warnedUnknownGroups.add(remoteJid);
            logger.warn(
              { jid: remoteJid },
              'message from a group not in config.yaml — add a mapping if it should be captured',
            );
          }
          if (!groupName) continue;

          // Group system events (participant churn, renames) arrive as stub
          // messages with no .message body.
          if (msg.messageStubType) {
            const sysEvent = stubToSystemEvent(msg, groupName, remoteJid);
            if (sysEvent) {
              health.noteMessage(new Date());
              persist(sysEvent);
              logger.info(
                { event_id: sysEvent.event_id, group: groupName, action: sysEvent.system_action },
                'captured system event',
              );
            }
            continue;
          }
          if (!msg.message) continue;

          const result = normalizeMessage(msg, {
            groups: config.groups,
            timezone: config.timezone,
          });

          if (!result.event) {
            if (result.skip === 'unsupported-type') {
              logger.debug({ jid: remoteJid, msg_id: msg.key?.id }, 'skipped unsupported message type');
            }
            continue;
          }

          health.noteMessage(new Date());
          const event = result.event;

          if (result.mediaRequest) {
            // Persist FIRST (held), download AFTER: a crash or slow network
            // during the download can no longer lose the event — the hold
            // expires and the event ships with media: null.
            const fresh = persist(event, true);
            if (fresh) {
              const { mime, originalName, eventDate } = result.mediaRequest;
              void storeMedia(msg, mime, originalName, eventDate, {
                mediaDir: config.media_dir,
                timezone: config.timezone,
                logger: mediaLogger,
              })
                .then((media) => {
                  if (media) outbox.attachMedia(event.event_id, { ...event, media });
                  else outbox.release(event.event_id);
                })
                .catch((err) => {
                  mediaLogger.error(
                    { err: err instanceof Error ? err.message : String(err), event_id: event.event_id },
                    'media task failed; releasing event without media',
                  );
                  outbox.release(event.event_id);
                });
            }
            logger.info(
              { event_id: event.event_id, group: groupName, type: event.message_type, fresh },
              'captured event (media downloading)',
            );
          } else {
            const fresh = persist(event);
            logger.info(
              { event_id: event.event_id, group: groupName, type: event.message_type, fresh },
              'captured event',
            );
          }
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.stack : String(err), msg_id: msg.key?.id },
            'failed to process message (skipped, not fatal)',
          );
        }
      }
    });
  }

  /** After connecting, log every group we're in with its JID so config.yaml
   *  can be filled in (runbook step 5), and flag mapping drift both ways. */
  async function logVisibleGroups(s: WASocket): Promise<void> {
    try {
      const all = await s.groupFetchAllParticipating();
      const visible = Object.values(all);
      logger.info({ count: visible.length }, 'groups visible to this account:');
      for (const g of visible) {
        const mapped = config.groups[g.id];
        logger.info(
          { jid: g.id, subject: g.subject, mapped: mapped ?? null },
          mapped ? `group mapped -> "${mapped}"` : 'GROUP NOT IN CONFIG — add it to config.yaml to capture it',
        );
      }
      for (const [jid, name] of Object.entries(config.groups)) {
        if (!all[jid]) {
          logger.warn(
            { jid, name },
            'configured group is NOT visible to this account — was the number removed from it?',
          );
        }
      }
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'could not list groups (will still capture mapped ones)',
      );
    }
  }

  async function shutdown(signal: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      sock?.end(undefined);
    } catch {
      /* already closed */
    }
    backup.stop();
    await health.stop().catch(() => undefined);
    outbox.close();
    logger.info('bye');
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason instanceof Error ? reason.stack : String(reason) }, 'unhandled rejection');
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err: err.stack }, 'uncaught exception — exiting; systemd will restart us');
    process.exit(1);
  });

  safeConnect();
}

main().catch((err) => {
  // Logger may not exist yet (config error) — write to stderr directly.
  console.error(`[csp-bridge] fatal during startup: ${err instanceof Error ? err.stack : err}`);
  process.exit(1);
});
