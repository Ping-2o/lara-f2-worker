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

-- Cumulative static-host (lara-f2-profiles.pages.dev) counts from Cloudflare
-- GraphQL, merged into /stats at read time (worker counts + static counts).
CREATE TABLE IF NOT EXISTS static_fetches (
  machine TEXT NOT NULL,
  build TEXT NOT NULL,
  kind TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine, build, kind)
);

CREATE TABLE IF NOT EXISTS static_counters (
  name TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stats_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Per-UTC-day compact static-host snapshots: {"v":1,"index":N,"pairs":[[machine,build,kind,count],...]}.
-- Closed days are kept forever; only yesterday/today are refreshed, at most 2 rows written per refresh.
CREATE TABLE IF NOT EXISTS static_daily (
  day TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Combined per-UTC-day snapshots for BOTH hosts (worker lara-f2.pages.dev +
-- static lara-f2-profiles.pages.dev) from Cloudflare GraphQL; read by /stats.
-- Same compact JSON payload shape as static_daily; closed days kept forever.
CREATE TABLE IF NOT EXISTS fetch_daily (
  day TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
