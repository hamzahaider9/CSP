import fs from 'fs';
import path from 'path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
  WASocket,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import { loadConfig } from './config';
import { Outbox } from './outbox';
import { HealthMonitor } from './health';
import { SessionBackup } from './backup';
import { storeMedia } from './media';
import { normalizeMessage, systemEvent, jidToE164 } from './normalize';
import { BRIDGE_VERSION } from './types';

/**
 * CSP WhatsApp Bridge — a READ-ONLY listener.
 *
 * THE PRIME DIRECTIVE: this service NEVER sends a WhatsApp message. Not a
 * reply, not a receipt, not a presence update, not a status. It listens,
 * normalizes, and forwards to the dashboard. Nothing in this codebase calls
 * sock.sendMessage / sendReceipt / readMessages / sendPresenceUpdate — keep
 * it that way. The factory's reporting culture lives in these groups; the
 * bridge must stay invisible to it.
 */

// Reconnect backoff per the spec: 5s -> 10s -> 30s -> 60s, cap 5 min.
const BACKOFF_STEPS_MS = [5_000, 10_000, 30_000, 60_000];
const BACKOFF_CAP_MS = 300_000;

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

  let sock: WASocket | null = null;
  let reconnectAttempt = 0;
  let stopping = false;
  let pairingRequested = false;
  const warnedUnknownGroups = new Set<string>();

  async function connect(): Promise<void> {
    if (stopping) return;

    const { state, saveCreds } = await useMultiFileAuthState(config.session_dir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({
      version: undefined as unknown as [number, number, number],
    }));

    const waLogger = logger.child({ module: 'baileys' });
    waLogger.level = process.env.BAILEYS_LOG_LEVEL ?? 'warn';

    const s = makeWASocket({
      version,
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

        if (statusCode === DisconnectReason.loggedOut) {
          // Do NOT loop on a dead session. Alert loudly and wait for a human
          // to re-pair (delete ./session, restart, enter new pairing code).
          logger.fatal(
            { statusCode },
            'CRITICAL: WhatsApp logged this device out. The bridge is DOWN. ' +
              `To recover: stop the service, move ${config.session_dir} aside, ` +
              'restart, and pair again (Section 2 of the README). ' +
              'Health endpoint stays up; outbox is preserved.',
          );
          return;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          // Normal after pairing: WhatsApp asks for a fresh socket.
          logger.info('restart required (normal after pairing) — reconnecting now');
          void connect();
          return;
        }

        const delay =
          BACKOFF_STEPS_MS[Math.min(reconnectAttempt, BACKOFF_STEPS_MS.length - 1)] ??
          BACKOFF_CAP_MS;
        const wait = Math.min(delay * (reconnectAttempt >= BACKOFF_STEPS_MS.length ? 2 : 1), BACKOFF_CAP_MS);
        reconnectAttempt++;
        logger.warn(
          { statusCode, err: boom?.message, attempt: reconnectAttempt, retry_in_ms: wait },
          'connection closed; reconnecting with backoff',
        );
        setTimeout(() => void connect(), wait);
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
          if (remoteJid.endsWith('@g.us') && !config.groups[remoteJid] && !warnedUnknownGroups.has(remoteJid)) {
            warnedUnknownGroups.add(remoteJid);
            logger.warn(
              { jid: remoteJid },
              'message from a group not in config.yaml — add a mapping if it should be captured',
            );
          }
          if (!msg.message) continue; // stubs/protocol-only — system events come via dedicated handlers

          const result = await normalizeMessage(msg, {
            groups: config.groups,
            timezone: config.timezone,
            storeMedia: (m, mime, name, date) =>
              storeMedia(m, mime, name, date, {
                mediaDir: config.media_dir,
                timezone: config.timezone,
                logger: logger.child({ module: 'media' }),
                sock: s,
              }),
          });

          if (!result.event) {
            if (result.skip === 'unsupported-type') {
              logger.debug({ jid: remoteJid, msg_id: msg.key?.id }, 'skipped unsupported message type');
            }
            continue;
          }

          health.noteMessage(new Date());
          const fresh = outbox.enqueue(result.event);
          logger.info(
            {
              event_id: result.event.event_id,
              group: result.event.source_group,
              type: result.event.message_type,
              fresh,
            },
            'captured event',
          );
        } catch (err) {
          logger.error(
            { err: err instanceof Error ? err.stack : String(err), msg_id: msg.key?.id },
            'failed to process message (skipped, not fatal)',
          );
        }
      }
    });

    // Participant churn — the factory adds/removes people constantly and the
    // dashboard shows this in its audit log.
    s.ev.on('group-participants.update', ({ id, participants, action, author }) => {
      try {
        const groupName = config.groups[id];
        if (!groupName) return;
        if (action !== 'add' && action !== 'remove') return; // promote/demote: not audit-relevant

        const who = participants.map((p) => jidToE164(p) ?? p).join(', ');
        const actor = jidToE164(author) ?? author ?? 'someone';
        const verb = action === 'add' ? 'added' : 'removed';
        const event = systemEvent({
          groupJid: id,
          groupName,
          action: action === 'add' ? 'participant_add' : 'participant_remove',
          text: `${actor} ${verb} ${who}`,
          timezone: config.timezone,
          idParts: [action, ...participants, Math.floor(Date.now() / 1000)],
          actorNumber: jidToE164(author),
        });
        health.noteMessage(new Date());
        outbox.enqueue(event);
        logger.info({ group: groupName, action, who }, 'captured participant change');
      } catch (err) {
        logger.error({ err: err instanceof Error ? err.stack : String(err) }, 'failed to process participant update');
      }
    });

    // Subject changes — people rename groups all the time; routing is by JID
    // so a rename never breaks anything, but the dashboard wants to know.
    s.ev.on('groups.update', (updates) => {
      for (const update of updates) {
        try {
          if (!update.id || update.subject == null) continue;
          const groupName = config.groups[update.id];
          if (!groupName) continue;
          const event = systemEvent({
            groupJid: update.id,
            groupName,
            action: 'subject_change',
            text: `Group subject changed to "${update.subject}" (canonical name stays "${groupName}")`,
            timezone: config.timezone,
            idParts: [update.subject, Math.floor(Date.now() / 1000)],
          });
          health.noteMessage(new Date());
          outbox.enqueue(event);
          logger.info({ group: groupName, new_subject: update.subject }, 'captured subject change');
        } catch (err) {
          logger.error({ err: err instanceof Error ? err.stack : String(err) }, 'failed to process group update');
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

  await connect();
}

main().catch((err) => {
  // Logger may not exist yet (config error) — write to stderr directly.
  console.error(`[csp-bridge] fatal during startup: ${err instanceof Error ? err.stack : err}`);
  process.exit(1);
});
