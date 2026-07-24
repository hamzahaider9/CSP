/**
 * Dashboard configuration, all via environment (with sane local defaults).
 *
 * SHARED_SECRET MUST match the bridge's `shared_secret` — the bridge sends it
 * as `Authorization: Bearer <secret>` on every POST /api/ingest. Like the
 * bridge, we refuse to start while it is unset or still "change-me".
 */
export function loadConfig() {
  const cfg = {
    port: Number(process.env.PORT || 8000),
    host: process.env.HOST || '0.0.0.0',
    secret: process.env.SHARED_SECRET || '',
    // Shared VPS disk where the bridge writes content-addressed media.
    // Leave empty in local dev if you have no media to serve.
    mediaDir: process.env.MEDIA_DIR || '',
    dbPath: process.env.DB_PATH || './data/dashboard.db',
    // A heartbeat older than this marks the bridge "offline" in /api/health.
    // The bridge heartbeats every 5 min, so 15 tolerates two misses.
    heartbeatTimeoutMin: Number(process.env.HEARTBEAT_TIMEOUT_MIN || 15),
  };

  if (!cfg.secret || cfg.secret === 'change-me') {
    throw new Error(
      'SHARED_SECRET must be set and not "change-me". It must match the bridge\'s ' +
        'shared_secret in config.yaml. Set it in dashboard/.env or the environment.',
    );
  }
  return cfg;
}
