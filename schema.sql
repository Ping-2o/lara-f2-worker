-- lara-f2 fetch statistics schema (D1 database lara-f2-stats, binding STATS_DB).
-- The worker also creates these tables lazily on first use; this file is for
-- manual setup: npx wrangler d1 execute lara-f2-stats --remote --file schema.sql

CREATE TABLE IF NOT EXISTS profile_fetches (
  machine TEXT NOT NULL,
  build TEXT NOT NULL,
  kind TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  last_fetch_at TEXT NOT NULL,
  PRIMARY KEY (machine, build, kind)
);

CREATE TABLE IF NOT EXISTS service_counters (
  name TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  last_fetch_at TEXT
);
