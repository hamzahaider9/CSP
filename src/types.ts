/**
 * The event contract between the bridge and the CSP Operations Dashboard.
 * Every captured WhatsApp item — text, image, document, or group system
 * event — becomes exactly one of these, POSTed to {dashboard_url}/api/ingest.
 *
 * The dashboard deduplicates on `event_id`, so the bridge may retry freely.
 */

export const BRIDGE_VERSION = '1.0.0';

export type MessageType = 'text' | 'image' | 'document' | 'system';

export type SystemAction =
  | 'participant_add'
  | 'participant_remove'
  | 'subject_change'
  | 'media_omitted'
  | 'heartbeat'
  | 'notice';

export interface MediaInfo {
  /** Basename of the stored file: `<sha256>.<ext>` */
  filename: string;
  mime: string;
  sha256: string;
  size_bytes: number;
  /** Absolute path on the shared VPS filesystem. */
  local_path: string;
}

export interface BridgeEvent {
  event_id: string;
  /** Canonical group name from config — NOT the live subject, which people rename. */
  source_group: string;
  /** The stable WhatsApp group JID, e.g. `1203630XXXXXXXX@g.us`. */
  source_group_jid: string;
  sender_name: string | null;
  /** E.164, e.g. `+92345XXXXXXX`. Null when WhatsApp hides the number (LID-only sender). */
  sender_number: string | null;
  /** ISO-8601 with offset, always in the configured timezone (Asia/Karachi). */
  ts: string;
  message_type: MessageType;
  /**
   * The message text. For media messages the caption is duplicated here so
   * downstream text parsing always sees it. UTF-8; Urdu is never stripped
   * or transliterated.
   */
  raw_text: string;
  caption: string | null;
  media: MediaInfo | null;
  quoted_text: string | null;
  system_action: SystemAction | null;
  bridge_version: string;
  /** Present (true) only on events produced by the export-file backfill CLI. */
  backfill?: boolean;
}

export interface BridgeConfig {
  dashboard_url: string;
  shared_secret: string;
  media_dir: string;
  timezone: string;
  max_quiet_minutes: number;
  /** JID -> canonical group name. */
  groups: Record<string, string>;
  /**
   * Phone number (digits only, country code first, e.g. 923451234567) used
   * to request a pairing code on first run. If empty, a QR code is printed.
   */
  pairing_number: string;
  session_dir: string;
  backups_dir: string;
  outbox_db: string;
  logs_dir: string;
  health_port: number;
  health_host: string;
}
