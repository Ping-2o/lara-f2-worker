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

const STATIC_REFRESH_MS = 300 * 1000;
const STATIC_LOCK_LEASE_MS = 60 * 1000;
const STATIC_REFRESH_TIMEOUT_MS = 4000;
const STATIC_RETRY_BASE_MS = 60 * 1000;
const STATIC_RETRY_MAX_MS = 300 * 1000;
const STATIC_GROUP_LIMIT = 10000;
const STATIC_HOST_DEFAULT = "lara-f2-profiles.pages.dev";
const WORKER_HOST_DEFAULT = "lara-f2.pages.dev";
const HISTORY_START_DATE_DEFAULT = "2026-12-26";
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
  `CREATE TABLE IF NOT EXISTS static_daily (
    day TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS fetch_daily (
    day TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    updated_at TEXT NOT NULL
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
    workerHost: pick("WORKER_HOST", WORKER_HOST_DEFAULT),
    historyStart: pick("HISTORY_START_DATE", HISTORY_START_DATE_DEFAULT),
    account: pick("CF_ACCOUNT_ID", ""),
    token: pick("CF_API_TOKEN", ""),
    url: pick("CF_GRAPHQL_URL", GRAPHQL_URL_DEFAULT),
  };
}

// Cumulative client fetch counts from the static host via Cloudflare GraphQL
// (httpRequestsAdaptiveGroups, account scope). Deployment uploads/504s and
// synthetic verifier / Worker index-proxy requests are filtered out.
function staticDayString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function addDaysUtc(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function buildUnifiedGraphqlQuery(cfg, dateFrom, dateTo, limits) {
  const hostFilter = (host, excludeStaticSynthetic) =>
    `date_geq: ${JSON.stringify(dateFrom)}, date_leq: ${JSON.stringify(dateTo)}, ` +
    `clientRequestHttpHost: ${JSON.stringify(host)}, ` +
    `edgeResponseStatus_in: [200, 304]` +
    (excludeStaticSynthetic
      ? `, userAgent_notin: ["lara-f2-sync/1.0", "lara-f2-worker/1.0 (+https://lara-f2.pages.dev)", ""]`
      : "");
  const wf = hostFilter(cfg.workerHost, false);
  const sf = hostFilter(cfg.host, true);
  const sel = `{ count dimensions { date clientRequestPath } }`;
  const idx = (f, lim) =>
    `httpRequestsAdaptiveGroups(limit: ${lim}, filter: {${f}, clientRequestPath: "/v1/index.json"}) ${sel}`;
  const prof = (f, lim) =>
    `httpRequestsAdaptiveGroups(limit: ${lim}, filter: {${f}, clientRequestPath_like: "/v1/profile/%", clientRequestPath_notlike: "%.sha256"}) ${sel}`;
  const sha = (f, lim) =>
    `httpRequestsAdaptiveGroups(limit: ${lim}, filter: {${f}, clientRequestPath_like: "/v1/profile/%.sha256"}) ${sel}`;
  return (
    `query { viewer { accounts(filter: {accountTag: ${JSON.stringify(cfg.account)}}) { ` +
    `widx: ${idx(wf, limits.idx)} ` +
    `wprof: ${prof(wf, limits.prof)} ` +
    `wsha: ${sha(wf, limits.sha)} ` +
    `sidx: ${idx(sf, limits.idx)} ` +
    `sprof: ${prof(sf, limits.prof)} ` +
    `ssha: ${sha(sf, limits.sha)} ` +
    `} } }`
  );
}

const UNIFIED_ALIASES = ["widx", "wprof", "wsha", "sidx", "sprof", "ssha"];

async function runStaticGraphql(cfg, query) {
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
  const acc = Array.isArray(accounts) && accounts[0] ? accounts[0] : null;
  if (!acc) throw new Error("GraphQL response missing account");
  const out = {};
  for (const alias of UNIFIED_ALIASES) {
    if (!Array.isArray(acc[alias])) throw new Error(`GraphQL response missing alias ${alias}`);
    out[alias] = acc[alias];
  }
  return out;
}

function addGraphqlRowsToSnapshot(data, days) {
  const dayEntry = (day) => {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    let e = days.get(day);
    if (!e) {
      e = { pairs: new Map(), index: 0 };
      days.set(day, e);
    }
    return e;
  };
  for (const alias of ["widx", "sidx"]) {
    for (const row of data[alias] || []) {
      const count = Number(row && row.count) || 0;
      if (count <= 0) continue;
      const e = dayEntry(row && row.dimensions && row.dimensions.date);
      if (e) e.index += count;
    }
  }
  const addProfileRows = (rows, kind) => {
    const re =
      kind === "sha256"
        ? /^\/v1\/profile\/([^/]+)\/([^/]+)\.json\.sha256$/
        : /^\/v1\/profile\/([^/]+)\/([^/]+)\.json$/;
    for (const row of rows || []) {
      const count = Number(row && row.count) || 0;
      if (count <= 0) continue;
      const dims = row && row.dimensions;
      if (!dims) continue;
      const e = dayEntry(dims.date);
      if (!e) continue;
      const rawPath = dims.clientRequestPath;
      if (typeof rawPath !== "string") continue;
      let path = rawPath;
      try {
        path = rawPath.split("/").map((s) => decodeURIComponent(s)).join("/");
      } catch {}
      const m = re.exec(path);
      if (!m) continue;
      const machine = m[1];
      const build = m[2];
      if (!MACHINE_RE.test(machine) || !BUILD_RE.test(build)) continue;
      const key = `${machine}\u0000${build}\u0000${kind}`;
      e.pairs.set(key, (e.pairs.get(key) || 0) + count);
    }
  };
  addProfileRows(data.wprof, "profile");
  addProfileRows(data.sprof, "profile");
  addProfileRows(data.wsha, "sha256");
  addProfileRows(data.ssha, "sha256");
}

function isGraphqlTruncated(data, limits) {
  return (
    data.widx.length >= limits.idx ||
    data.wprof.length >= limits.prof ||
    data.wsha.length >= limits.sha ||
    data.sidx.length >= limits.idx ||
    data.sprof.length >= limits.prof ||
    data.ssha.length >= limits.sha
  );
}

// Queries worker + static hosts for a short date range (normally yesterday+today
// UTC), grouped by date+path. Falls back to per-day queries if a group limit is
// hit; fails loudly (backoff) rather than silently dropping rare profiles.
async function fetchUnifiedGraphqlRange(cfg, dateFrom, dateTo) {
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.host)) throw new Error("invalid STATIC_HOST");
  if (!/^[A-Za-z0-9._-]+$/.test(cfg.workerHost)) throw new Error("invalid WORKER_HOST");
  if (!/^[0-9a-f]{32}$/i.test(cfg.account)) throw new Error("invalid CF_ACCOUNT_ID");
  const limits = { idx: 100, prof: STATIC_GROUP_LIMIT, sha: STATIC_GROUP_LIMIT };
  let data = await runStaticGraphql(cfg, buildUnifiedGraphqlQuery(cfg, dateFrom, dateTo, limits));
  if (isGraphqlTruncated(data, limits)) {
    if (dateFrom === dateTo) {
      throw new Error(`GraphQL group limit ${STATIC_GROUP_LIMIT} reached for ${dateFrom}`);
    }
    const combined = { widx: [], wprof: [], wsha: [], sidx: [], sprof: [], ssha: [] };
    let day = dateFrom;
    let guard = 0;
    while (day <= dateTo && guard < 40) {
      const part = await runStaticGraphql(cfg, buildUnifiedGraphqlQuery(cfg, day, day, limits));
      if (isGraphqlTruncated(part, limits)) {
        throw new Error(`GraphQL group limit ${STATIC_GROUP_LIMIT} reached for ${day}`);
      }
      for (const alias of UNIFIED_ALIASES) combined[alias].push(...part[alias]);
      day = addDaysUtc(day, 1);
      guard++;
    }
    data = combined;
  }
  const days = new Map();
  addGraphqlRowsToSnapshot(data, days);
  return days;
}

function parseDailyPayload(text) {
  try {
    const o = JSON.parse(text);
    if (!o || typeof o !== "object" || !Array.isArray(o.pairs)) return null;
    const pairs = new Map();
    for (const p of o.pairs) {
      if (!Array.isArray(p) || p.length < 4) continue;
      const [m, b, k, c] = p;
      const n = Number(c) || 0;
      if (
        n > 0 &&
        typeof m === "string" &&
        typeof b === "string" &&
        (k === "profile" || k === "sha256")
      ) {
        pairs.set(`${m}\u0000${b}\u0000${k}`, n);
      }
    }
    return { pairs, index: Number(o.index) || 0 };
  } catch {
    return null;
  }
}

function serializeDailyPayload(entry) {
  const pairs = [...entry.pairs.entries()]
    .filter(([, c]) => c > 0)
    .map(([key, count]) => {
      const [m, b, k] = key.split("\u0000");
      return [m, b, k, count];
    })
    .sort((a, b) => `${a[0]}\u0000${a[1]}\u0000${a[2]}`.localeCompare(`${b[0]}\u0000${b[1]}\u0000${b[2]}`));
  return JSON.stringify({ v: 1, index: entry.index || 0, pairs });
}

// Stores per-UTC-day compact JSON snapshots (fetch_daily) for BOTH hosts from
// GraphQL: at most 2 day rows written per refresh (only when changed),
// MAX(old,new) per day key; closed days stay in D1 forever.
// On first run (fetch_daily empty) backfills days from HISTORY_START_DATE
// (worker launch 2026-12-26) so historical totals are replaced consistently
// from GraphQL without merging with the legacy D1 counters (no double count).
async function refreshStaticStats(env, db, cfg) {
  const now = Date.now();
  const today = staticDayString(now);
  const yesterday = staticDayString(now - 24 * 60 * 60 * 1000);
  const dailyRes = await db.prepare(`SELECT day, payload, updated_at FROM fetch_daily ORDER BY day ASC`).all();
  const existingRows = dailyRes.results || [];
  const existingByDay = new Map();
  for (const r of existingRows) existingByDay.set(String(r.day), String(r.payload));

  let snapshotDays;
  if (existingRows.length === 0) {
    const start =
      /^\d{4}-\d{2}-\d{2}$/.test(cfg.historyStart) && cfg.historyStart <= today
        ? cfg.historyStart
        : yesterday;
    snapshotDays = new Map();
    let day = start;
    let guard = 0;
    while (day <= today && guard < 40) {
      const part = await fetchUnifiedGraphqlRange(cfg, day, day);
      for (const [d, entry] of part.entries()) {
        const tgt = snapshotDays.get(d) || { pairs: new Map(), index: 0 };
        for (const [k, c] of entry.pairs.entries()) tgt.pairs.set(k, (tgt.pairs.get(k) || 0) + c);
        tgt.index += entry.index || 0;
        snapshotDays.set(d, tgt);
      }
      day = addDaysUtc(day, 1);
      guard++;
    }
  } else {
    snapshotDays = await fetchUnifiedGraphqlRange(cfg, yesterday, today);
  }

  const nowIso = new Date().toISOString();
  const upsertStmts = [];
  const seen = new Set();
  const considerDay = (day, payload) => {
    if (seen.has(day)) return;
    seen.add(day);
    const oldRow = existingRows.find((r) => String(r.day) === day);
    if (oldRow && String(oldRow.payload) === payload) return;
    upsertStmts.push(
      db
        .prepare(
          `INSERT INTO fetch_daily (day, payload, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(day) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
        )
        .bind(day, payload, nowIso)
    );
  };

  for (const [day, incoming] of snapshotDays.entries()) {
    const prev = existingByDay.has(day) ? parseDailyPayload(existingByDay.get(day)) : null;
    const merged = {
      pairs: new Map(prev ? prev.pairs : []),
      index: prev ? prev.index : 0,
    };
    for (const [key, count] of incoming.pairs.entries()) {
      merged.pairs.set(key, Math.max(merged.pairs.get(key) || 0, count));
    }
    merged.index = Math.max(merged.index, incoming.index || 0);
    const payload = serializeDailyPayload(merged);
    existingByDay.set(day, payload);
    considerDay(day, payload);
  }

  const metaStmts = [
    db
      .prepare(
        `INSERT INTO stats_meta (key, value) VALUES ('static_updated_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .bind(nowIso),
    db.prepare(
      `DELETE FROM stats_meta WHERE key IN ('static_last_error', 'static_next_retry_at', 'static_error_count')`
    ),
  ];
  await db.batch([...upsertStmts, ...metaStmts]);
  return { days: snapshotDays.size, upserts: upsertStmts.length };
}

// Lazy refresh: only on /stats or /stats.json, only when snapshot is older than
// 5 minutes AND now >= static_next_retry_at; a D1 lease row ensures one request
// refreshes while others serve the current snapshot immediately. No cron.
async function maybeRefreshStaticStats(env) {
  const db = env && env.STATS_DB;
  if (!db) return;
  const cfg = staticStatsConfig(env);
  if (!cfg.token || !cfg.account) return; // graceful fallback: serve existing D1 stats
  try {
    await ensureStatsSchema(db);
    const metaRes = await db
      .prepare(
        `SELECT key, value FROM stats_meta WHERE key IN ('static_updated_at', 'static_refresh_lock', 'static_next_retry_at', 'static_error_count')`
      )
      .all();
    const meta = new Map();
    for (const r of metaRes.results || []) meta.set(String(r.key), String(r.value));
    const now = Date.now();
    const updatedMs = Date.parse(meta.get("static_updated_at") || "");
    if (Number.isFinite(updatedMs) && now - updatedMs < STATIC_REFRESH_MS) return;
    const nextRetryMs = Date.parse(meta.get("static_next_retry_at") || "");
    if (Number.isFinite(nextRetryMs) && now < nextRetryMs) return;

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
      const prevErrors = Number(meta.get("static_error_count") || 0) || 0;
      const nextErrors = Math.min(prevErrors + 1, 4);
      const delayMs = Math.min(STATIC_RETRY_MAX_MS, STATIC_RETRY_BASE_MS * 2 ** (nextErrors - 1));
      const nextRetryIso = new Date(Date.now() + delayMs).toISOString();
      try {
        await db.batch([
          db
            .prepare(
              `INSERT INTO stats_meta (key, value) VALUES ('static_last_error', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .bind(msg.slice(0, 300)),
          db
            .prepare(
              `INSERT INTO stats_meta (key, value) VALUES ('static_next_retry_at', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .bind(nextRetryIso),
          db
            .prepare(
              `INSERT INTO stats_meta (key, value) VALUES ('static_error_count', ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value`
            )
            .bind(String(nextErrors)),
        ]);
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
    const [dailyResult, metaResult] = await db.batch([
      db.prepare(`SELECT day, payload, updated_at FROM fetch_daily ORDER BY day ASC`),
      db.prepare(
        `SELECT key, value FROM stats_meta WHERE key IN ('static_updated_at', 'static_last_error', 'static_next_retry_at')`
      ),
    ]);
    const fetchDaily = Array.isArray(dailyResult && dailyResult.results) ? dailyResult.results : [];
    const metaRows = Array.isArray(metaResult && metaResult.results) ? metaResult.results : [];
    const metaMap = new Map();
    for (const r of metaRows) metaMap.set(String(r.key), String(r.value));
    const staticUpdatedAt = metaMap.get("static_updated_at") || null;
    const staticLastError = metaMap.get("static_last_error") || null;
    const staticNextRetryAt = metaMap.get("static_next_retry_at") || null;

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

    if (fetchDaily.length > 0) {
      // Unified per-UTC-day GraphQL snapshots for both hosts (worker + static).
      for (const dayRow of fetchDaily) {
        const parsed = parseDailyPayload(String(dayRow.payload));
        if (!parsed) continue;
        const ts = dayRow.updated_at || staticUpdatedAt;
        for (const [key, count] of parsed.pairs.entries()) {
          if (count <= 0) continue;
          const [machine, build, kind] = key.split("\u0000");
          if (kind === "sha256") totals.sha256_requests += count;
          else totals.profile_requests += count;
          if (ts) lastFetchAt = maxIso(lastFetchAt, ts);
          bump(devices, machine, kind, count, ts);
          bump(builds, build, kind, count, ts);
          bump(profiles, `${machine}\u0000${build}`, kind, count, ts);
        }
        totals.index_requests += parsed.index || 0;
        if (parsed.index > 0 && ts) lastFetchAt = maxIso(lastFetchAt, ts);
      }
    } else {
      // Legacy fallback until the first unified GraphQL refresh populates fetch_daily:
      // old D1 live counters (worker) + static_daily/static_fetches (static).
      const [profilesResult, countersResult, staticProfilesResult, staticCountersResult, staticDailyResult] =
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
          db.prepare(`SELECT day, payload, updated_at FROM static_daily ORDER BY day ASC`),
        ]);
      const rows = Array.isArray(profilesResult && profilesResult.results) ? profilesResult.results : [];
      const counters = Array.isArray(countersResult && countersResult.results) ? countersResult.results : [];
      const staticRows = Array.isArray(staticProfilesResult && staticProfilesResult.results)
        ? staticProfilesResult.results
        : [];
      const staticCounters = Array.isArray(staticCountersResult && staticCountersResult.results)
        ? staticCountersResult.results
        : [];
      const staticDaily = Array.isArray(staticDailyResult && staticDailyResult.results)
        ? staticDailyResult.results
        : [];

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

      let staticIndex = 0;
      if (staticDaily.length > 0) {
        for (const dayRow of staticDaily) {
          const parsed = parseDailyPayload(String(dayRow.payload));
          if (!parsed) continue;
          const ts = dayRow.updated_at || staticUpdatedAt;
          for (const [key, count] of parsed.pairs.entries()) {
            if (count <= 0) continue;
            const [machine, build, kind] = key.split("\u0000");
            if (kind === "sha256") totals.sha256_requests += count;
            else totals.profile_requests += count;
            if (ts) lastFetchAt = maxIso(lastFetchAt, ts);
            bump(devices, machine, kind, count, ts);
            bump(builds, build, kind, count, ts);
            bump(profiles, `${machine}\u0000${build}`, kind, count, ts);
          }
          staticIndex += parsed.index || 0;
          if (parsed.index > 0 && ts) lastFetchAt = maxIso(lastFetchAt, ts);
        }
      } else {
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
        staticIndex = staticCounterMap.get("index") || 0;
      }

      const indexCounter = counterMap.get("index");
      totals.index_requests = (indexCounter ? indexCounter.requests : 0) + staticIndex;
      if (indexCounter) lastFetchAt = maxIso(lastFetchAt, indexCounter.last_fetch_at);
      if (staticIndex > 0 && staticUpdatedAt) lastFetchAt = maxIso(lastFetchAt, staticUpdatedAt);
    }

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
      static_next_retry_at: staticNextRetryAt,
      static_last_error: staticLastError,
      storage: fetchDaily.length > 0 ? "fetch_daily" : "legacy_d1_fallback",
      sources: {
        worker: `Cloudflare GraphQL httpRequestsAdaptiveGroups (${cfg.workerHost}; per-UTC-day buckets, lazy refresh <= every 5 min when /stats is opened)`,
        static: `Cloudflare GraphQL httpRequestsAdaptiveGroups (${cfg.host}; per-UTC-day buckets, lazy refresh <= every 5 min when /stats is opened)`,
      },
      counting: {
        profile_requests:
          "GET/HEAD requests to /v1/profile/{machine}/{build}.json that resolved with 200 or 304: worker host (lara-f2.pages.dev) + static host (lara-f2-profiles.pages.dev) via Cloudflare GraphQL; static deployment artifacts and verifier/worker-proxy UAs excluded",
        sha256_requests:
          "GET/HEAD requests to /v1/profile/{machine}/{build}.json.sha256 that resolved with 200 or 304 (worker + static GraphQL)",
        index_requests:
          "GET/HEAD requests to /v1/index.json that resolved with 200 or 304 (worker + static GraphQL)",
        excluded:
          "/stats, /stats.json, /healthz, /, errors, OPTIONS, rejected methods; static-host deployment PUTs/504s, verifier/worker-proxy UAs",
        note: "Totals = sum of per-UTC-day Cloudflare GraphQL snapshots (fetch_daily) covering BOTH lara-f2.pages.dev (worker) and lara-f2-profiles.pages.dev (static); yesterday+today queried, closed days kept in D1, MAX(old,new) per day key; lazy refresh at most every 5 min when /stats or /stats.json is opened (no cron; errors back off 60-300 s). No per-request D1 writes. Adaptive dataset counts may be estimated when Cloudflare samples high volume. Browser/CDN cache hits are not counted.",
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
      Totals combine per-UTC-day fetch counts from Cloudflare GraphQL Analytics for BOTH
      <code>lara-f2.pages.dev</code> (worker) and <code>lara-f2-profiles.pages.dev</code>
      (static): profile, <code>.sha256</code> and index requests resolving 200/304; static
      deployment artifacts and verifier/worker-proxy user agents excluded. Snapshots are
      refreshed lazily at most once every 5 minutes when <code>/stats</code> or
      <code>/stats.json</code> is opened (no cron; no per-request D1 writes); closed days are
      kept in D1 and merged with MAX per day key so refreshes never double count.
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
    // Stats are collected lazily via Cloudflare GraphQL on /stats; no D1 write here.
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
    // Stats are collected lazily via Cloudflare GraphQL on /stats; no D1 write here.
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
