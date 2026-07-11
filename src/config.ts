import fs from 'fs';
import path from 'path';
import YAML from 'yaml';
import { BridgeConfig } from './types';

const DEFAULTS = {
  timezone: 'Asia/Karachi',
  max_quiet_minutes: 120,
  pairing_number: '',
  session_dir: './session',
  backups_dir: './backups',
  outbox_db: './data/outbox.db',
  logs_dir: './logs',
  health_port: 3001,
  health_host: '0.0.0.0',
};

/**
 * Loads config.yaml (path overridable via CONFIG_PATH). A few secrets and
 * URLs can also be overridden by environment variables so the YAML file can
 * stay free of real credentials: DASHBOARD_URL, SHARED_SECRET, MEDIA_DIR.
 */
export function loadConfig(configPath?: string): BridgeConfig {
  const file = configPath ?? process.env.CONFIG_PATH ?? './config.yaml';
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }
  const raw = YAML.parse(fs.readFileSync(resolved, 'utf8'));
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Config file is empty or not a YAML mapping: ${resolved}`);
  }

  const cfg: BridgeConfig = {
    dashboard_url: process.env.DASHBOARD_URL ?? raw.dashboard_url,
    shared_secret: process.env.SHARED_SECRET ?? raw.shared_secret,
    media_dir: process.env.MEDIA_DIR ?? raw.media_dir,
    timezone: raw.timezone ?? DEFAULTS.timezone,
    max_quiet_minutes: numberOr(raw.max_quiet_minutes, DEFAULTS.max_quiet_minutes),
    groups: raw.groups ?? {},
    pairing_number: String(process.env.PAIRING_NUMBER ?? raw.pairing_number ?? DEFAULTS.pairing_number),
    session_dir: raw.session_dir ?? DEFAULTS.session_dir,
    backups_dir: raw.backups_dir ?? DEFAULTS.backups_dir,
    outbox_db: raw.outbox_db ?? DEFAULTS.outbox_db,
    logs_dir: raw.logs_dir ?? DEFAULTS.logs_dir,
    health_port: numberOr(raw.health_port, DEFAULTS.health_port),
    health_host: raw.health_host ?? DEFAULTS.health_host,
  };

  const problems: string[] = [];
  if (!cfg.dashboard_url) problems.push('dashboard_url is required');
  if (!cfg.shared_secret) problems.push('shared_secret is required');
  if (cfg.shared_secret === 'change-me') {
    problems.push('shared_secret is still the placeholder "change-me" — set a real secret');
  }
  if (!cfg.media_dir) problems.push('media_dir is required');
  if (typeof cfg.groups !== 'object' || Array.isArray(cfg.groups)) {
    problems.push('groups must be a mapping of JID -> canonical name');
  }
  for (const jid of Object.keys(cfg.groups)) {
    if (!jid.endsWith('@g.us')) {
      problems.push(`groups key "${jid}" does not look like a group JID (…@g.us)`);
    }
  }
  // Normalize the pairing number to digits only ("+92 345-1234567" -> "923451234567").
  cfg.pairing_number = cfg.pairing_number.replace(/[^0-9]/g, '');
  if (problems.length > 0) {
    throw new Error(`Invalid config (${resolved}):\n  - ${problems.join('\n  - ')}`);
  }
  return cfg;
}

function numberOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
