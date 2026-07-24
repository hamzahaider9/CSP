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

    // ---- LLM enrichment (the parser) ----
    // Claude reads every message (and image) and produces the structured
    // operational event the dashboard derives floor state from. The raw event
    // is stored first and always; enrichment is async and re-runnable, so the
    // bridge never waits on an API call. No key => enrichment is disabled and
    // the UI falls back to the built-in phrase parser.
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
    // Default to the most capable model. For the high-volume text path you can
    // set ENRICH_MODEL=claude-haiku-4-5 to cut cost; images stay best on Opus.
    enrichModel: process.env.ENRICH_MODEL || 'claude-opus-4-8',
    enrichImageModel: process.env.ENRICH_IMAGE_MODEL || 'claude-opus-4-8',
    enrichConcurrency: Number(process.env.ENRICH_CONCURRENCY || 3),
    enrichMaxAttempts: Number(process.env.ENRICH_MAX_ATTEMPTS || 4),
    // Parses below this confidence are flagged for human review in Alerts.
    enrichReviewThreshold: Number(process.env.ENRICH_REVIEW_THRESHOLD || 0.55),
  };

  cfg.enrichEnabled = !!cfg.anthropicApiKey && process.env.ENRICH !== 'off';

  if (!cfg.secret || cfg.secret === 'change-me') {
    throw new Error(
      'SHARED_SECRET must be set and not "change-me". It must match the bridge\'s ' +
        'shared_secret in config.yaml. Set it in dashboard/.env or the environment.',
    );
  }
  return cfg;
}
