// lara-f2 — read-only edge for signed lara offset profiles (Ping-2o/ios-offsets-db).
// Deployed as a Cloudflare Pages advanced-mode Worker (_worker.js) at https://lara-f2.pages.dev
//
// Contract (GET/HEAD only):
//   /v1/index.json                              -> manifest: machine/build/version/sha256/size
//   /v1/profile/{machine}/{build}.json          -> verbatim profile envelope from
//                                                  raw.githubusercontent.com/Ping-2o/ios-offsets-db/<branch>/profiles/lara/<machine>-<build>.json
//   /v1/profile/{machine}/{build}.json.sha256   -> detached sha256 checksum (sha256sum -c format)
//   /healthz                                    -> liveness (no upstream dependency)
//   /stats                                      -> human-readable fetch statistics page (HTML)
//   /stats.json                                 -> fetch statistics (JSON)
//   /                                           -> service descriptor
//
// Statistics: every GET/HEAD request to a profile endpoint that resolves (200 or 304,
// including .sha256 and conditional revalidations) is counted in the D1 binding STATS_DB;
// /v1/index.json requests are counted separately. /stats, /stats.json, /healthz, / and
// errors are never counted. Stats writes are best-effort and never fail an API request.
// Machine/build are matched case-insensitively; the machine segment may be URL-encoded
// (e.g. iPhone17%2C5). Every non-GET/HEAD/OPTIONS request is rejected with 405: no writes.
//
// The upstream envelope is served byte-for-byte. Integrity is pinned with the body's
// sha256: strong ETag ("<sha256>"), X-Content-SHA256 / X-Profile-SHA256 headers, the
// .sha256 endpoint, and the per-build sha256 in /v1/index.json.

const SERVICE = "lara-f2";
const REPO = "Ping-2o/ios-offsets-db";
const DEFAULT_BRANCH = "main";
const PUBLIC_ORIGIN = "https://lara-f2.pages.dev";

const PROFILE_FRESH_MS = 5 * 60 * 1000; // serve from isolate memory without upstream hit
const PROFILE_STALE_MS = 24 * 60 * 60 * 1000; // serve stale on upstream failure
const INDEX_FRESH_MS = 30 * 1000;
const INDEX_STALE_MS = 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;

const PROFILE_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=86400";
const INDEX_CACHE_CONTROL = "public, max-age=30, stale-while-revalidate=30";
const DESCRIPTOR_CACHE_CONTROL = "public, max-age=300";
const ERROR_CACHE_CONTROL = "no-store";
const STATS_CACHE_CONTROL = "no-store";
const STATS_WRITE_TIMEOUT_MS = 2000;

const STATIC_REFRESH_MS = 300 * 1000;
const STATIC_LOCK_LEASE_MS = 60 * 1000;
const STATIC_REFRESH_TIMEOUT_MS = 8000;
const STATIC_HOST_DEFAULT = "lara-f2-profiles.pages.dev";
const STATIC_START_DATE_DEFAULT = "2026-12-27";
const GRAPHQL_URL_DEFAULT = "https://api.cloudflare.com/client/v4/graphql";

const STATS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS profile_fetches (
    machine TEXT NOT NULL,
    build TEXT NOT NULL,
    kind TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    last_fetch_at TEXT NOT NULL,
    PRIMARY KEY (machine, build, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS service_counters (
    name TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    last_fetch_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS static_fetches (
    machine TEXT NOT NULL,
    build TEXT NOT NULL,
    kind TEXT NOT NULL,
    requests INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (machine, build, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS static_counters (
    name TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS stats_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const MACHINE_RE = /^[A-Za-z][A-Za-z0-9]*(?:,[0-9]+)?$/;
const BUILD_RE = /^[0-9][0-9A-Za-z]{1,15}$/;
const PROFILE_FILE_RE = /^([0-9][0-9A-Za-z]{1,15})\.json(\.sha256)?$/;

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "If-None-Match, If-Modified-Since, Content-Type",
  "access-control-expose-headers":
    "ETag, X-Content-SHA256, X-Profile-SHA256, X-Profile-Machine, X-Profile-Build, Cache-Control, Content-Length, Content-Type, X-Lara-Stale",
};

// Per-isolate memory cache. Key: "profile:<machine>-<build>" or "index".
// Entry: { bytes: Uint8Array, sha256: string, size: number, fetchedAt: number, ... }
const MEM = new Map();

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function branchOf(env) {
  const b = env && typeof env.OFFSETS_BRANCH === "string" ? env.OFFSETS_BRANCH.trim() : "";
  return b || DEFAULT_BRANCH;
}

function upstreamProfilesBase(env) {
  return `https://raw.githubusercontent.com/${REPO}/${branchOf(env)}/profiles`;
}

const DEFAULT_STATIC_PROFILES_BASE = "https://lara-f2-profiles.pages.dev/v1";

function staticProfilesBase(env) {
  const b =
    env && typeof env.STATIC_PROFILES_BASE === "string"
      ? env.STATIC_PROFILES_BASE.trim().replace(/\/+$/, "")
      : "";
  return b || DEFAULT_STATIC_PROFILES_BASE;
}

function baseHeaders() {
  return {
    ...CORS_HEADERS,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

function sha256Hex(bytes) {
  return crypto.subtle.digest("SHA-256", bytes).then((digest) =>
    Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  const norm = (s) => s.trim().replace(/^W\//, "");
  const want = norm(etag);
  return ifNoneMatch.split(",").some((t) => {
    const tok = t.trim();
    return tok === "*" || norm(tok) === want;
  });
}

async function fetchUpstream(url) {
  try {
    return await fetch(url, {
      method: "GET",
      headers: {
        accept: "application/json, text/plain;q=0.9, */*;q=0.1",
        "user-agent": `${SERVICE}-worker/1.0 (+${PUBLIC_ORIGIN})`,
      },
      cf: {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": 120, "404": 15, "500-599": 0 },
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApiError(
      502,
      "upstream_unreachable",
      `Upstream fetch failed: ${err && err.message ? err.message : String(err)}`
    );
  }
}

// Loads and validates one profile envelope. Returns the cache entry:
// { bytes, sha256, size, fetchedAt, machine, build, upstreamUrl, stale? }
async function loadProfile(env, machine, build, opts = {}) {
  const force = opts.force === true;
  const allowStale = opts.allowStale !== false;
  const mKey = machine.toLowerCase();
  const bKey = build.toLowerCase();
  const id = `${mKey}-${bKey}`;
  const cacheKey = `profile:${id}`;
  const now = Date.now();
  const cached = MEM.get(cacheKey);

  if (!force && cached && now - cached.fetchedAt < PROFILE_FRESH_MS) return cached;

  const upstreamUrl = `${upstreamProfilesBase(env)}/lara/${id}.json`;
  try {
    const res = await fetchUpstream(upstreamUrl);
    if (res.status === 404) {
      MEM.delete(cacheKey);
      throw new ApiError(404, "profile_not_found", `No profile published for machine=${machine} build=${build}`);
    }
    if (!res.ok) {
      throw new ApiError(502, "upstream_error", `Upstream returned HTTP ${res.status} for ${id}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    let obj;
    try {
      obj = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new ApiError(502, "upstream_invalid", `Upstream profile ${id} is not valid JSON`);
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      throw new ApiError(502, "upstream_invalid", `Upstream profile ${id} is not a JSON object`);
    }
    if (
      String(obj.machine || "").toLowerCase() !== mKey ||
      String(obj.build || "").toLowerCase() !== bKey
    ) {
      throw new ApiError(
        502,
        "upstream_mismatch",
        `Upstream profile ${id} identity mismatch (machine=${obj.machine} build=${obj.build})`
      );
    }
    const sha256 = await sha256Hex(bytes);
    const entry = {
      bytes,
      sha256,
      size: bytes.byteLength,
      fetchedAt: now,
      machine: String(obj.machine),
      build: String(obj.build),
      version: obj.version === undefined ? null : obj.version,
      upstreamUrl,
    };
    MEM.set(cacheKey, entry);
    return entry;
  } catch (err) {
    const apiErr =
      err instanceof ApiError
        ? err
        : new ApiError(502, "upstream_error", `Upstream profile ${id} failed: ${err && err.message ? err.message : String(err)}`);
    if (apiErr.status === 404) throw apiErr;
    if (allowStale && cached && now - cached.fetchedAt < PROFILE_STALE_MS) {
      return { ...cached, stale: true };
    }
    throw apiErr;
  }
}

// Serves the prebuilt enriched index from the static profiles host (lara-f2-profiles).
// Rebuilding it here from 1507 upstream profiles per cache miss exceeded the Workers
// Free CPU limit and 50-subrequest cap (503 exceededCpu on ~35% of index requests).
async function loadIndex(env) {
  const cacheKey = "index";
  const now = Date.now();
  const cached = MEM.get(cacheKey);
  if (cached && now - cached.fetchedAt < INDEX_FRESH_MS) return cached;

  const staticUrl = `${staticProfilesBase(env)}/index.json`;
  try {
    const res = await fetchUpstream(staticUrl);
    if (!res.ok) {
      throw new ApiError(502, "upstream_error", `Static index returned HTTP ${res.status}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Avoid parsing the ~1.5 MB manifest on the Free 10 ms CPU budget; the static
    // index is produced and fully verified by the sync workflow. Lightweight check only.
    const head = new TextDecoder().decode(bytes.subarray(0, 1024));
    if (bytes.byteLength < 100 || !head.includes('"builds"') || !head.includes('"lara-f2"')) {
      throw new ApiError(502, "upstream_invalid", "Static index is not a lara-f2 manifest");
    }
    const sha256 = await sha256Hex(bytes);
    const entry = { bytes, sha256, size: bytes.byteLength, fetchedAt: now };
    MEM.set(cacheKey, entry);
    return entry;
  } catch (err) {
    const apiErr =
      err instanceof ApiError
        ? err
        : new ApiError(502, "upstream_error", `Static index failed: ${err && err.message ? err.message : String(err)}`);
    if (cached && now - cached.fetchedAt < INDEX_STALE_MS) {
      return { ...cached, stale: true };
    }
    throw apiErr;
  }
}

function errorResponse(err, method) {
  const apiErr =
    err instanceof ApiError
      ? err
      : new ApiError(500, "internal_error", "Internal error");
  const body = JSON.stringify({
    error: apiErr.code,
    message: apiErr.message,
    service: SERVICE,
  }) + "\n";
  const headers = baseHeaders();
  headers["content-type"] = "application/json; charset=utf-8";
  headers["cache-control"] = ERROR_CACHE_CONTROL;
  headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
  return new Response(method === "HEAD" ? null : body, { status: apiErr.status, headers });
}

function conditionalOrBody(request, { bytes, sha256, size, cacheControl, contentType, extraHeaders = {} }) {
  const method = request.method.toUpperCase();
  const etag = `"${sha256}"`;
  const headers = baseHeaders();
  headers["content-type"] = contentType;
  headers["cache-control"] = cacheControl;
  headers["etag"] = etag;
  headers["content-length"] = String(size);
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers[k] = String(v);
  }
  if (etagMatches(request.headers.get("if-none-match"), etag)) {
    const h304 = baseHeaders();
    for (const k of ["etag", "cache-control", "x-content-sha256", "x-profile-sha256", "x-profile-machine", "x-profile-build"]) {
      if (headers[k] !== undefined) h304[k] = headers[k];
    }
    return new Response(null, { status: 304, headers: h304 });
  }
  return new Response(method === "HEAD" ? null : bytes, { status: 200, headers });
}

function jsonDocument(obj, status, cacheControl, method) {
  const body = JSON.stringify(obj, null, 2) + "\n";
  const headers = baseHeaders();
  headers["content-type"] = "application/json; charset=utf-8";
  headers["cache-control"] = cacheControl;
  headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
  return new Response(method === "HEAD" ? null : body, { status, headers });
}

function descriptor(env) {
  const staticBase = staticProfilesBase(env);
  return {
    service: SERVICE,
    description:
      "Read-only edge for signed lara offset profiles generated by Ping-2o/ios-offsets-db (envelope served verbatim; sha256 pinned). Profiles and index are also statically hosted at lara-f2-profiles.pages.dev (no Worker invocations).",
    read_only: true,
    cors: "*",
    static_base: staticBase,
    source: {
      repo: REPO,
      index_url: `https://raw.githubusercontent.com/${REPO}/${DEFAULT_BRANCH}/profiles/index.json`,
      profiles_dir: `https://raw.githubusercontent.com/${REPO}/${DEFAULT_BRANCH}/profiles/lara/`,
      static_base: staticBase,
    },
    endpoints: {
      index: "/v1/index.json",
      profile: "/v1/profile/{machine}/{build}.json",
      profile_sha256: "/v1/profile/{machine}/{build}.json.sha256",
      health: "/healthz",
      stats: "/stats",
      stats_json: "/stats.json",
      static_index: `${staticBase}/index.json`,
      static_profile: `${staticBase}/profile/{machine}/{build}.json`,
      static_profile_sha256: `${staticBase}/profile/{machine}/{build}.json.sha256`,
    },
    example: "/v1/profile/iPhone17,5/24A435.json",
    integrity: {
      etag: 'strong ETag = "<sha256 of body>"',
      headers: ["ETag", "X-Content-SHA256", "X-Profile-SHA256"],
      index_field: "builds[].sha256",
    },
  };
}

// ---------------------------------------------------------------------------
// Fetch statistics (D1 binding STATS_DB)
// ---------------------------------------------------------------------------

// Per-isolate "schema applied" flag only. Never cache a promise across requests:
// Workers rejects awaiting a promise created by a previous request
// (handle_cross_request_promise_resolution), which would poison the isolate.
let schemaReady = false;

async function ensureStatsSchema(db) {
  if (schemaReady) return;
  await db.batch(STATS_SCHEMA.map((sql) => db.prepare(sql)));
  schemaReady = true;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Best-effort: stats persistence must never fail or delay an API response for long.
async function safeStatsWrite(env, work) {
  const db = env && env.STATS_DB;
  if (!db) return;
  try {
    await withTimeout(
      (async () => {
        await ensureStatsSchema(db);
        await work(db);
      })(),
      STATS_WRITE_TIMEOUT_MS
    );
  } catch (err) {
    console.error(`stats: write failed: ${err && err.message ? err.message : String(err)}`);
  }
}

async function recordProfileFetch(env, machine, build, kind) {
  const now = new Date().toISOString();
  const counter = kind === "sha256" ? "profile_sha256" : "profile";
  await safeStatsWrite(env, (db) =>
    db.batch([
      db
        .prepare(
          `INSERT INTO profile_fetches (machine, build, kind, requests, last_fetch_at)
           VALUES (?, ?, ?, 1, ?)
           ON CONFLICT(machine, build, kind) DO UPDATE SET
             requests = requests + 1,
             last_fetch_at = excluded.last_fetch_at`
        )
        .bind(machine, build, kind, now),
      db
        .prepare(
          `INSERT INTO service_counters (name, requests, last_fetch_at)
           VALUES (?, 1, ?)
           ON CONFLICT(name) DO UPDATE SET
             requests = requests + 1,
             last_fetch_at = excluded.last_fetch_at`
        )
        .bind(counter, now),
    ])
  );
}

async function recordIndexFetch(env) {
  const now = new Date().toISOString();
  await safeStatsWrite(env, (db) =>
    db
      .prepare(
        `INSERT INTO service_counters (name, requests, last_fetch_at)
         VALUES ('index', 1, ?)
         ON CONFLICT(name) DO UPDATE SET
           requests = requests + 1,
           last_fetch_at = excluded.last_fetch_at`
      )
      .bind(now)
      .run()
  );
}

function maxIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return a >= b ? a : b;
}

function staticStatsConfig(env) {
  const pick = (name, fallback) => {
    const v = env && typeof env[name] === "string" ? env[name].trim() : "";
    return v || fallback;
  };
  return {
    host: pick("STATIC_HOST", STATIC_HOST_DEFAULT),
    start: pick("STATIC_START_DATE", STATIC_START_DATE_DEFAULT),
    account: pick("CF_ACCOUNT_ID", ""),
    token: pick("CF_API_TOKEN", ""),
    url: pick("CF_GRAPHQL_URL", GRAPHQL_URL_DEFAULT),
  };
}

// Cumulative client fetch counts from the static host via Cloudflare GraphQL
// (httpRequestsAdaptiveGroups, account scope). Deployment uploads/504s and
// synthetic verifier / Worker index-proxy requests are filtered out.
async function fetchStaticGraphQL(cfg) {
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.host)) throw new Error("invalid STATIC_HOST");
  if (!/^[0-9a-f]{32}$/i.test(cfg.account)) throw new Error("invalid CF_ACCOUNT_ID");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cfg.start)) throw new Error("invalid STATIC_START_DATE");
  const today = new Date().toISOString().slice(0, 10);
  const query =
    `query { viewer { accounts(filter: {accountTag: ${JSON.stringify(cfg.account)}}) { ` +
    `httpRequestsAdaptiveGroups(limit: 10000, filter: {` +
    `date_geq: ${JSON.stringify(cfg.start)}, date_leq: ${JSON.stringify(today)}, ` +
    `clientRequestHttpHost: ${JSON.stringify(cfg.host)}, ` +
    `edgeResponseStatus_in: [200, 304], ` +
    `userAgent_notin: ["lara-f2-sync/1.0", "lara-f2-worker/1.0 (+https://lara-f2.pages.dev)", ""]` +
    `}) { count dimensions { clientRequestPath } } } } }`;
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      "user-agent": `${SERVICE}-stats/1.0 (+${PUBLIC_ORIGIN})`,
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(STATIC_REFRESH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
  let doc;
  try {
    doc = await res.json();
  } catch {
    throw new Error("GraphQL response is not JSON");
  }
  if (Array.isArray(doc.errors) && doc.errors.length) {
    const m = doc.errors[0] && doc.errors[0].message ? doc.errors[0].message : "unknown";
    throw new Error(`GraphQL error: ${m}`);
  }
  const accounts = doc && doc.data && doc.data.viewer && doc.data.viewer.accounts;
  const rows =
    Array.isArray(accounts) && accounts[0] && Array.isArray(accounts[0].httpRequestsAdaptiveGroups)
      ? accounts[0].httpRequestsAdaptiveGroups
      : null;
  if (!rows) throw new Error("GraphQL response missing httpRequestsAdaptiveGroups");

  const pairCounts = new Map();
  let indexCount = 0;
  for (const row of rows) {
    const count = Number(row && row.count) || 0;
    if (count <= 0) continue;
    const rawPath = row && row.dimensions && row.dimensions.clientRequestPath;
    if (typeof rawPath !== "string") continue;
    let path = rawPath;
    try {
      path = rawPath.split("/").map((s) => decodeURIComponent(s)).join("/");
    } catch {}
    if (path === "/v1/index.json") {
      indexCount += count;
      continue;
    }
    const m = /^\/v1\/profile\/([^/]+)\/([^/]+)\.json(\.sha256)?$/.exec(path);
    if (!m) continue;
    const machine = m[1];
    const build = m[2];
    const kind = m[3] ? "sha256" : "profile";
    if (!MACHINE_RE.test(machine) || !BUILD_RE.test(build)) continue;
    const key = `${machine}\u0000${build}\u0000${kind}`;
    pairCounts.set(key, (pairCounts.get(key) || 0) + count);
  }
  return { pairCounts, indexCount, rowCount: rows.length };
}

// Merge a fresh cumulative GraphQL snapshot into static_fetches/static_counters.
// Uses MAX(old, new) per key so cumulative snapshots are monotonic and repeated
// refreshes can never double count (no delta arithmetic needed).
async function refreshStaticStats(env, db, cfg) {
  const snapshot = await fetchStaticGraphQL(cfg);
  const existingRes = await db.prepare(`SELECT machine, build, kind, requests FROM static_fetches`).all();
  const existing = new Map();
  for (const r of existingRes.results || []) {
    existing.set(`${r.machine}\u0000${r.build}\u0000${r.kind}`, Number(r.requests) || 0);
  }
  const idxRes = await db.prepare(`SELECT requests FROM static_counters WHERE name = 'index'`).first();
  const oldIndex = idxRes ? Number(idxRes.requests) || 0 : 0;

  const upserts = [];
  for (const [key, count] of snapshot.pairCounts.entries()) {
    const prev = existing.get(key) || 0;
    const next = Math.max(prev, count);
    if (next > prev) {
      const [machine, build, kind] = key.split("\u0000");
      upserts.push({ machine, build, kind, requests: next });
    }
  }
  const CHUNK = 100;
  for (let i = 0; i < upserts.length; i += CHUNK) {
    const chunk = upserts.slice(i, i + CHUNK);
    await db.batch(
      chunk.map((u) =>
        db
          .prepare(
            `INSERT INTO static_fetches (machine, build, kind, requests)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(machine, build, kind) DO UPDATE SET
               requests = MAX(static_fetches.requests, excluded.requests)`
          )
          .bind(u.machine, u.build, u.kind, u.requests)
      )
    );
  }
  const nextIndex = Math.max(oldIndex, snapshot.indexCount);
  const nowIso = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT INTO static_counters (name, requests) VALUES ('index', ?)
         ON CONFLICT(name) DO UPDATE SET requests = MAX(static_counters.requests, excluded.requests)`
      )
      .bind(nextIndex),
    db
      .prepare(
        `INSERT INTO stats_meta (key, value) VALUES ('static_updated_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .bind(nowIso),
    db.prepare(`DELETE FROM stats_meta WHERE key = 'static_last_error'`),
  ]);
  return { upserts: upserts.length, rows: snapshot.rowCount, indexCount: nextIndex };
}

// Lazy refresh: only on /stats or /stats.json, only when snapshot is older than
// 5 minutes; a D1 lease row ensures one request refreshes while others serve the
// current snapshot immediately. No cron/scheduled trigger. Failures release the
// lock and leave the snapshot + updated_at untouched.
async function maybeRefreshStaticStats(env) {
  const db = env && env.STATS_DB;
  if (!db) return;
  const cfg = staticStatsConfig(env);
  if (!cfg.token || !cfg.account) return; // graceful fallback: serve existing D1 stats
  try {
    await ensureStatsSchema(db);
    const metaRes = await db
      .prepare(`SELECT key, value FROM stats_meta WHERE key IN ('static_updated_at', 'static_refresh_lock')`)
      .all();
    const meta = new Map();
    for (const r of metaRes.results || []) meta.set(String(r.key), String(r.value));
    const now = Date.now();
    const updatedMs = Date.parse(meta.get("static_updated_at") || "");
    if (Number.isFinite(updatedMs) && now - updatedMs < STATIC_REFRESH_MS) return;

    const leaseUntil = String(now + STATIC_LOCK_LEASE_MS);
    const acq = await db
      .prepare(
        `INSERT INTO stats_meta (key, value) VALUES ('static_refresh_lock', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE CAST(stats_meta.value AS INTEGER) <= ?`
      )
      .bind(leaseUntil, now)
      .run();
    const changes = Number((acq && acq.meta && acq.meta.changes) || (acq && acq.changes) || 0);
    if (changes <= 0) return; // another request holds the refresh lease

    try {
      await refreshStaticStats(env, db, cfg);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      console.error(`stats: static refresh failed: ${msg}`);
      try {
        await db
          .prepare(
            `INSERT INTO stats_meta (key, value) VALUES ('static_last_error', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
          )
          .bind(msg.slice(0, 300))
          .run();
      } catch {}
    } finally {
      try {
        await db
          .prepare(`UPDATE stats_meta SET value = '0' WHERE key = 'static_refresh_lock' AND value = ?`)
          .bind(leaseUntil)
          .run();
      } catch {}
    }
  } catch (err) {
    console.error(`stats: static refresh setup failed: ${err && err.message ? err.message : String(err)}`);
  }
}

async function loadStats(env) {
  const db = env && env.STATS_DB;
  if (!db) {
    throw new ApiError(503, "stats_unavailable", "Statistics storage (STATS_DB) is not configured");
  }
  try {
    await ensureStatsSchema(db);
    const [profilesResult, countersResult, staticProfilesResult, staticCountersResult, metaResult] =
      await db.batch([
        db.prepare(
          `SELECT machine, build, kind, requests, last_fetch_at
           FROM profile_fetches
           ORDER BY machine ASC, build ASC, kind ASC`
        ),
        db.prepare(`SELECT name, requests, last_fetch_at FROM service_counters`),
        db.prepare(
          `SELECT machine, build, kind, requests
           FROM static_fetches
           ORDER BY machine ASC, build ASC, kind ASC`
        ),
        db.prepare(`SELECT name, requests FROM static_counters`),
        db.prepare(`SELECT key, value FROM stats_meta WHERE key IN ('static_updated_at', 'static_last_error')`),
      ]);
    const rows = Array.isArray(profilesResult && profilesResult.results) ? profilesResult.results : [];
    const counters = Array.isArray(countersResult && countersResult.results) ? countersResult.results : [];
    const staticRows = Array.isArray(staticProfilesResult && staticProfilesResult.results)
      ? staticProfilesResult.results
      : [];
    const staticCounters = Array.isArray(staticCountersResult && staticCountersResult.results)
      ? staticCountersResult.results
      : [];
    const metaRows = Array.isArray(metaResult && metaResult.results) ? metaResult.results : [];
    const metaMap = new Map();
    for (const r of metaRows) metaMap.set(String(r.key), String(r.value));
    const staticUpdatedAt = metaMap.get("static_updated_at") || null;
    const staticLastError = metaMap.get("static_last_error") || null;

    const counterMap = new Map();
    for (const c of counters) {
      counterMap.set(String(c.name), {
        requests: Number(c.requests) || 0,
        last_fetch_at: c.last_fetch_at || null,
      });
    }
    const staticCounterMap = new Map();
    for (const c of staticCounters) {
      staticCounterMap.set(String(c.name), Number(c.requests) || 0);
    }

    const devices = new Map();
    const builds = new Map();
    const profiles = new Map();
    const totals = { profile_requests: 0, sha256_requests: 0, index_requests: 0, total_requests: 0 };
    let lastFetchAt = null;

    const bump = (map, key, kind, count, ts) => {
      let entry = map.get(key);
      if (!entry) {
        entry = {
          profile_requests: 0,
          sha256_requests: 0,
          total_requests: 0,
          last_fetch_at: null,
        };
        map.set(key, entry);
      }
      if (kind === "sha256") entry.sha256_requests += count;
      else entry.profile_requests += count;
      entry.total_requests += count;
      entry.last_fetch_at = maxIso(entry.last_fetch_at, ts);
    };

    for (const row of rows) {
      const machine = String(row.machine);
      const build = String(row.build);
      const kind = row.kind === "sha256" ? "sha256" : "profile";
      const count = Number(row.requests) || 0;
      const ts = row.last_fetch_at || null;
      if (count <= 0) continue;
      if (kind === "sha256") totals.sha256_requests += count;
      else totals.profile_requests += count;
      lastFetchAt = maxIso(lastFetchAt, ts);
      bump(devices, machine, kind, count, ts);
      bump(builds, build, kind, count, ts);
      bump(profiles, `${machine}\u0000${build}`, kind, count, ts);
    }

    // Static-host counts merged directly into the same totals/devices/builds.
    for (const row of staticRows) {
      const machine = String(row.machine);
      const build = String(row.build);
      const kind = row.kind === "sha256" ? "sha256" : "profile";
      const count = Number(row.requests) || 0;
      const ts = staticUpdatedAt;
      if (count <= 0) continue;
      if (kind === "sha256") totals.sha256_requests += count;
      else totals.profile_requests += count;
      if (ts) lastFetchAt = maxIso(lastFetchAt, ts);
      bump(devices, machine, kind, count, ts);
      bump(builds, build, kind, count, ts);
      bump(profiles, `${machine}\u0000${build}`, kind, count, ts);
    }

    const indexCounter = counterMap.get("index");
    const staticIndex = staticCounterMap.get("index") || 0;
    totals.index_requests = (indexCounter ? indexCounter.requests : 0) + staticIndex;
    if (indexCounter) lastFetchAt = maxIso(lastFetchAt, indexCounter.last_fetch_at);
    if (staticIndex > 0 && staticUpdatedAt) lastFetchAt = maxIso(lastFetchAt, staticUpdatedAt);
    totals.total_requests =
      totals.profile_requests + totals.sha256_requests + totals.index_requests;

    const sortEntries = (entries) =>
      entries.sort(
        (a, b) =>
          b.total_requests - a.total_requests ||
          String(a.name || a.machine || "").localeCompare(String(b.name || b.machine || "")) ||
          String(a.build || "").localeCompare(String(b.build || ""))
      );

    const deviceList = [...devices.entries()].map(([machine, v]) => ({ machine, ...v }));
    sortEntries(deviceList);

    const buildList = [...builds.entries()].map(([build, v]) => ({ build, ...v }));
    buildList.sort(
      (a, b) => b.total_requests - a.total_requests || a.build.localeCompare(b.build)
    );

    const profileList = [...profiles.entries()].map(([key, v]) => {
      const [machine, build] = key.split("\u0000");
      return { machine, build, ...v };
    });
    profileList.sort(
      (a, b) =>
        b.total_requests - a.total_requests ||
        a.machine.localeCompare(b.machine) ||
        a.build.localeCompare(b.build)
    );

    const cfg = staticStatsConfig(env);
    return {
      schema: 1,
      service: SERVICE,
      generated_at: new Date().toISOString(),
      updated_at: staticUpdatedAt,
      static_updated_at: staticUpdatedAt,
      static_last_error: staticLastError,
      sources: {
        worker: "D1 live counters (lara-f2.pages.dev)",
        static: `Cloudflare GraphQL httpRequestsAdaptiveGroups (${cfg.host}; lazy cumulative snapshot, refresh <= every 5 min when /stats is opened)`,
      },
      counting: {
        profile_requests:
          "GET/HEAD requests to /v1/profile/{machine}/{build}.json that resolved with 200 or 304: Worker D1 live counters + static-host counts from Cloudflare GraphQL (lara-f2-profiles.pages.dev; verifier/worker-proxy user agents and deployment artifacts excluded)",
        sha256_requests:
          "GET/HEAD requests to /v1/profile/{machine}/{build}.json.sha256 that resolved with 200 or 304 (Worker D1 + static GraphQL)",
        index_requests:
          "GET/HEAD requests to /v1/index.json that resolved with 200 or 304 (Worker D1 + static GraphQL)",
        excluded:
          "/stats, /stats.json, /healthz, /, errors, OPTIONS, rejected methods; static-host deployment PUTs/504s, verifier/worker-proxy UAs",
        note: "Totals = worker-counted requests (D1, live) + cumulative static-host requests (Cloudflare GraphQL snapshot refreshed lazily at most every 5 min when /stats or /stats.json is opened; no cron). Static snapshot is monotonic per profile/index key (MAX(old, new)) so refreshes never double count. Browser/CDN cache hits are not counted.",
      },
      totals,
      last_fetch_at: lastFetchAt,
      devices: deviceList,
      builds: buildList,
      profiles: profileList,
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    console.error(`stats: query failed: ${err && err.message ? err.message : String(err)}`);
    throw new ApiError(
      503,
      "stats_unavailable",
      `Statistics query failed: ${err && err.message ? err.message : String(err)}`
    );
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtCount(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtTime(iso) {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`;
}

function renderStatsHtml(stats) {
  const t = stats.totals;
  const row = (cells, numericFrom = 1) =>
    `<tr>${cells
      .map(
        (c, i) =>
          `<td${i >= numericFrom ? ' class="num"' : ""}>${c}</td>`
      )
      .join("")}</tr>`;

  const deviceRows = stats.devices.length
    ? stats.devices
        .map((d) =>
          row([
            escapeHtml(d.machine),
            fmtCount(d.profile_requests),
            fmtCount(d.sha256_requests),
            fmtCount(d.total_requests),
            fmtTime(d.last_fetch_at),
          ])
        )
        .join("\n")
    : `<tr><td colspan="5" class="empty">No fetches recorded yet.</td></tr>`;

  const buildRows = stats.builds.length
    ? stats.builds
        .map((b) =>
          row([
            escapeHtml(b.build),
            fmtCount(b.profile_requests),
            fmtCount(b.sha256_requests),
            fmtCount(b.total_requests),
            fmtTime(b.last_fetch_at),
          ])
        )
        .join("\n")
    : `<tr><td colspan="5" class="empty">No fetches recorded yet.</td></tr>`;

  const profileRows = stats.profiles.length
    ? stats.profiles
        .map((p) =>
          row([
            escapeHtml(p.machine),
            escapeHtml(p.build),
            fmtCount(p.profile_requests),
            fmtCount(p.sha256_requests),
            fmtCount(p.total_requests),
            fmtTime(p.last_fetch_at),
          ])
        )
        .join("\n")
    : `<tr><td colspan="6" class="empty">No fetches recorded yet.</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>lara-f2 · fetch stats</title>
  <style>
    @font-face {
      font-family: 'Monocraft';
      src: url('https://cdn.jsdelivr.net/gh/IdreesInc/Monocraft@main/dist/Monocraft-ttf/Monocraft.ttf') format('truetype');
      font-weight: normal;
      font-style: normal;
      font-display: swap;
    }

    :root { color-scheme: dark; }

    html, body {
      margin: 0;
      padding: 0;
    }

    body {
      background: #0b0d10;
      color: #e8eaed;
      font-family: 'Monocraft', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 15px;
      line-height: 1.5;
      letter-spacing: 0.02em;
    }

    main {
      max-width: 980px;
      margin: 0 auto;
      padding: 36px 20px 48px;
    }

    h1 {
      font-weight: normal;
      font-size: clamp(1.6rem, 4vw, 2.3rem);
      margin: 0 0 6px;
      letter-spacing: 0.02em;
    }

    h2 {
      font-weight: normal;
      font-size: 1.05rem;
      margin: 32px 0 10px;
      letter-spacing: 0.02em;
    }

    .sub, .note {
      color: #9aa3ad;
      font-size: 0.85rem;
    }

    .sub { margin: 0 0 22px; }
    .sub a, .note a { color: #7cc4ff; text-decoration: none; }
    .sub a:hover, .note a:hover { text-decoration: underline; }

    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
    }

    .card {
      background: #11151a;
      border: 1px solid #262b33;
      border-radius: 10px;
      padding: 14px 16px;
    }

    .card .label {
      color: #9aa3ad;
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }

    .card .value {
      font-size: 1.75rem;
      margin-top: 4px;
      letter-spacing: 0.02em;
    }

    .last {
      margin: 14px 0 0;
      color: #9aa3ad;
      font-size: 0.85rem;
    }

    .last strong { color: #e8eaed; font-weight: normal; }

    .table-wrap {
      overflow-x: auto;
      border: 1px solid #262b33;
      border-radius: 10px;
      background: #11151a;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.88rem;
    }

    th, td {
      padding: 9px 12px;
      text-align: left;
      border-bottom: 1px solid #1c2128;
      white-space: nowrap;
    }

    th {
      color: #9aa3ad;
      font-weight: normal;
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    tr:last-child td { border-bottom: none; }

    .num { text-align: right; }

    .empty { color: #9aa3ad; text-align: center; padding: 18px; }

    .note {
      margin-top: 30px;
      padding-top: 16px;
      border-top: 1px solid #1c2128;
      line-height: 1.7;
    }

    footer {
      margin-top: 22px;
      color: #6b737d;
      font-size: 0.78rem;
    }
  </style>
</head>
<body>
  <main>
    <h1>lara-f2 fetch stats</h1>
    <p class="sub">
      Read-only lara profile edge · generated ${escapeHtml(stats.generated_at)} ·
      <a href="/stats.json">/stats.json</a> · <a href="/stats">refresh</a>
    </p>

    <div class="cards">
      <div class="card">
        <div class="label">Total requests</div>
        <div class="value">${fmtCount(t.total_requests)}</div>
      </div>
      <div class="card">
        <div class="label">Profile fetches</div>
        <div class="value">${fmtCount(t.profile_requests)}</div>
      </div>
      <div class="card">
        <div class="label">.sha256 fetches</div>
        <div class="value">${fmtCount(t.sha256_requests)}</div>
      </div>
      <div class="card">
        <div class="label">Index fetches</div>
        <div class="value">${fmtCount(t.index_requests)}</div>
      </div>
    </div>

    <p class="last">
      Last fetch: <strong>${escapeHtml(fmtTime(stats.last_fetch_at))}</strong> ·
      static-host GraphQL snapshot: <strong>${escapeHtml(fmtTime(stats.static_updated_at))}</strong>${stats.static_last_error ? " (last refresh failed; serving previous snapshot)" : ""}
    </p>

    <h2>Per device</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Device</th><th class="num">Profile</th><th class="num">.sha256</th><th class="num">Total</th><th>Last fetch</th></tr>
        </thead>
        <tbody>
${deviceRows}
        </tbody>
      </table>
    </div>

    <h2>Per build</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Build</th><th class="num">Profile</th><th class="num">.sha256</th><th class="num">Total</th><th>Last fetch</th></tr>
        </thead>
        <tbody>
${buildRows}
        </tbody>
      </table>
    </div>

    <h2>Per device &amp; build</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Device</th><th>Build</th><th class="num">Profile</th><th class="num">.sha256</th><th class="num">Total</th><th>Last fetch</th></tr>
        </thead>
        <tbody>
${profileRows}
        </tbody>
      </table>
    </div>

    <p class="note">
      Totals combine live Worker D1 counters with cumulative static-host fetch counts from
      Cloudflare GraphQL Analytics for <code>lara-f2-profiles.pages.dev</code> (GET/HEAD
      profile, <code>.sha256</code> and index requests resolving 200/304; deployment artifacts
      and verifier/worker-proxy user agents excluded). The static snapshot is refreshed lazily
      at most once every 5 minutes when <code>/stats</code> or <code>/stats.json</code> is
      opened (no cron); the snapshot is monotonic per key so refreshes never double count.
      Browser/CDN cache hits are not counted.
    </p>

    <footer>lara-f2 · source: Ping-2o/ios-offsets-db</footer>
  </main>
</body>
</html>
`;
}

function statsJsonResponse(stats, method) {
  const body = JSON.stringify(stats, null, 2) + "\n";
  const headers = baseHeaders();
  headers["content-type"] = "application/json; charset=utf-8";
  headers["cache-control"] = STATS_CACHE_CONTROL;
  headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

function statsHtmlResponse(stats, method) {
  const body = renderStatsHtml(stats);
  const headers = baseHeaders();
  headers["content-type"] = "text/html; charset=utf-8";
  headers["cache-control"] = STATS_CACHE_CONTROL;
  headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

async function route(request, env, url) {
  const method = request.method.toUpperCase();
  const rawSegs = url.pathname.split("/").filter((s) => s.length > 0);
  let segs;
  try {
    segs = rawSegs.map((s) => decodeURIComponent(s));
  } catch {
    throw new ApiError(400, "bad_request", "Malformed percent-encoding in path");
  }

  // Root: service descriptor.
  if (segs.length === 0) {
    return jsonDocument(descriptor(env), 200, DESCRIPTOR_CACHE_CONTROL, method);
  }

  // Liveness: no upstream dependency.
  if (segs.length === 1 && segs[0] === "healthz") {
    return jsonDocument(
      { ok: true, service: SERVICE, time: new Date().toISOString() },
      200,
      "no-store",
      method
    );
  }

  // Statistics: never counted themselves. Lazy static-host GraphQL refresh here
  // only (at most once per 5 min, single-flight via D1 lease).
  if (segs.length === 1 && (segs[0] === "stats" || segs[0] === "stats.json")) {
    await maybeRefreshStaticStats(env);
    const stats = await loadStats(env);
    return segs[0] === "stats" ? statsHtmlResponse(stats, method) : statsJsonResponse(stats, method);
  }

  if (segs[0] !== "v1") {
    throw new ApiError(404, "not_found", `Unknown path ${url.pathname}`);
  }

  // /v1/index.json
  if (segs.length === 2 && segs[1] === "index.json") {
    const idx = await loadIndex(env);
    const res = conditionalOrBody(request, {
      bytes: idx.bytes,
      sha256: idx.sha256,
      size: idx.size,
      cacheControl: INDEX_CACHE_CONTROL,
      contentType: "application/json; charset=utf-8",
      extraHeaders: {
        "x-content-sha256": idx.sha256,
        "x-lara-stale": idx.stale ? "1" : undefined,
      },
    });
    if (res.status === 200 || res.status === 304) {
      await recordIndexFetch(env);
    }
    return res;
  }

  // /v1/profile/{machine}/{build}.json[.sha256]
  if (segs.length === 4 && segs[1] === "profile") {
    const machine = segs[2];
    const file = segs[3];
    if (!MACHINE_RE.test(machine)) {
      throw new ApiError(400, "invalid_machine", `Invalid machine identifier: ${machine}`);
    }
    const m = PROFILE_FILE_RE.exec(file);
    if (!m) {
      throw new ApiError(400, "invalid_build", `Expected {build}.json or {build}.json.sha256, got: ${file}`);
    }
    const build = m[1];
    if (!BUILD_RE.test(build)) {
      throw new ApiError(400, "invalid_build", `Invalid build identifier: ${build}`);
    }
    const p = await loadProfile(env, machine, build);
    const extra = {
      "x-content-sha256": p.sha256,
      "x-profile-sha256": p.sha256,
      "x-profile-machine": p.machine,
      "x-profile-build": p.build,
      "x-lara-stale": p.stale ? "1" : undefined,
    };
    const kind = m[2] ? "sha256" : "profile";
    let res;
    if (m[2]) {
      const id = `${machine.toLowerCase()}-${build.toLowerCase()}`;
      const line = `${p.sha256}  ${id}.json\n`;
      const bytes = new TextEncoder().encode(line);
      res = conditionalOrBody(request, {
        bytes,
        sha256: await sha256Hex(bytes),
        size: bytes.byteLength,
        cacheControl: PROFILE_CACHE_CONTROL,
        contentType: "text/plain; charset=utf-8",
        extraHeaders: extra,
      });
    } else {
      res = conditionalOrBody(request, {
        bytes: p.bytes,
        sha256: p.sha256,
        size: p.size,
        cacheControl: PROFILE_CACHE_CONTROL,
        contentType: "application/json; charset=utf-8",
        extraHeaders: extra,
      });
    }
    // Count every successful profile/checksum request reaching the worker (200 or 304,
    // GET or HEAD) under the canonical machine/build casing.
    if (res.status === 200 || res.status === 304) {
      await recordProfileFetch(env, p.machine, p.build, kind);
    }
    return res;
  }

  throw new ApiError(404, "not_found", `Unknown path ${url.pathname}`);
}

export default {
  async fetch(request, env) {
    const method = request.method.toUpperCase();
    if (method === "OPTIONS") {
      const headers = baseHeaders();
      headers["access-control-max-age"] = "86400";
      headers["allow"] = "GET, HEAD, OPTIONS";
      headers["content-length"] = "0";
      return new Response(null, { status: 204, headers });
    }
    if (method !== "GET" && method !== "HEAD") {
      const headers = baseHeaders();
      headers["allow"] = "GET, HEAD, OPTIONS";
      headers["content-type"] = "application/json; charset=utf-8";
      headers["cache-control"] = "no-store";
      const body = JSON.stringify({
        error: "method_not_allowed",
        message: `${SERVICE} is read-only; only GET, HEAD and OPTIONS are allowed`,
        service: SERVICE,
      }) + "\n";
      headers["content-length"] = String(new TextEncoder().encode(body).byteLength);
      return new Response(body, { status: 405, headers });
    }
    const url = new URL(request.url);
    try {
      return await route(request, env, url);
    } catch (err) {
      return errorResponse(err, method);
    }
  },
};
