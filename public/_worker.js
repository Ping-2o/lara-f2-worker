// lara-f2 — read-only edge for signed lara offset profiles (Ping-2o/ios-offsets-db).
// Deployed as a Cloudflare Pages advanced-mode Worker (_worker.js) at https://lara-f2.pages.dev
//
// Contract (GET/HEAD only):
//   /v1/index.json                              -> manifest: machine/build/version/sha256/size
//   /v1/profile/{machine}/{build}.json          -> verbatim profile envelope from
//                                                  raw.githubusercontent.com/Ping-2o/ios-offsets-db/<branch>/profiles/lara/<machine>-<build>.json
//   /v1/profile/{machine}/{build}.json.sha256   -> detached sha256 checksum (sha256sum -c format)
//   /healthz                                    -> liveness (no upstream dependency)
//   /                                           -> service descriptor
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
const INDEX_FRESH_MS = 60 * 1000;
const INDEX_STALE_MS = 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;

const PROFILE_CACHE_CONTROL = "public, max-age=300, stale-while-revalidate=86400";
const INDEX_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=600";
const DESCRIPTOR_CACHE_CONTROL = "public, max-age=300";
const ERROR_CACHE_CONTROL = "no-store";

const MACHINE_RE = /^[A-Za-z][A-Za-z0-9]*(?:,[0-9]+)?$/;
const BUILD_RE = /^[0-9][0-9A-Za-z]{1,15}$/;
const PROFILE_FILE_RE = /^([0-9][0-9A-Za-z]{1,15})\.json(\.sha256)?$/;
const INDEX_DEVICE_RE = /^[A-Za-z][A-Za-z0-9]*(?:,[0-9]+)?$/;
const INDEX_BUILD_RE = /^[0-9][0-9A-Za-z]{1,15}$/;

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

// Builds /v1/index.json from the upstream manifest, enriching each build with the
// sha256/size of the profile bytes this worker actually serves.
async function loadIndex(env) {
  const cacheKey = "index";
  const now = Date.now();
  const cached = MEM.get(cacheKey);
  if (cached && now - cached.fetchedAt < INDEX_FRESH_MS) return cached;

  const upstreamUrl = `${upstreamProfilesBase(env)}/index.json`;
  try {
    const res = await fetchUpstream(upstreamUrl);
    if (!res.ok) {
      throw new ApiError(502, "upstream_error", `Upstream index returned HTTP ${res.status}`);
    }
    let raw;
    try {
      raw = await res.json();
    } catch {
      throw new ApiError(502, "upstream_invalid", "Upstream index is not valid JSON");
    }
    if (raw === null || typeof raw !== "object" || !Array.isArray(raw.builds)) {
      throw new ApiError(502, "upstream_invalid", "Upstream index has no builds[] array");
    }

    const builds = await Promise.all(
      raw.builds.map(async (b) => {
        const device = b && typeof b === "object" ? String(b.device || b.machine || "") : "";
        const build = b && typeof b === "object" ? String(b.build || "") : "";
        const entry = {
          id: device && build ? `${device.toLowerCase()}-${build.toLowerCase()}` : null,
          machine: device || null,
          device: device || null,
          build: build || null,
          version: b && b.version !== undefined ? b.version : null,
          kernel_sha256: b && b.kernel_sha256 !== undefined ? b.kernel_sha256 : null,
          completeness: b && b.lara_completeness !== undefined ? b.lara_completeness : null,
          offset_count: b && b.offset_count !== undefined ? b.offset_count : null,
          lara_profile: b && b.lara_profile !== undefined ? b.lara_profile : null,
          available: false,
          path: null,
          sha256: null,
          size: null,
        };
        if (!INDEX_DEVICE_RE.test(device) || !INDEX_BUILD_RE.test(build) || !b.lara_profile) {
          entry.error = "invalid_index_entry";
          return entry;
        }
        const path = `/v1/profile/${device}/${build}.json`;
        entry.path = path;
        try {
          // force: true keeps index sha256 == the bytes the profile endpoint serves.
          const p = await loadProfile(env, device, build, { force: true, allowStale: true });
          entry.available = true;
          entry.sha256 = p.sha256;
          entry.size = p.size;
        } catch (err) {
          entry.error = err instanceof ApiError ? err.code : "unavailable";
        }
        return entry;
      })
    );

    const doc = {
      schema: 1,
      service: SERVICE,
      read_only: true,
      source: {
        repo: REPO,
        branch: branchOf(env),
        index_url: upstreamUrl,
        generated_at: raw.generated_at !== undefined ? raw.generated_at : null,
      },
      generated_at: raw.generated_at !== undefined ? raw.generated_at : null,
      builds,
      lara_dispatch_entries: Array.isArray(raw.lara_dispatch_entries) ? raw.lara_dispatch_entries : [],
      profiles: builds
        .filter((e) => e.available)
        .map((e) => ({
          machine: e.machine,
          build: e.build,
          version: e.version,
          id: e.id,
          path: e.path,
          sha256: e.sha256,
          size: e.size,
        })),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(doc, null, 2) + "\n");
    const sha256 = await sha256Hex(bytes);
    const entry = { bytes, sha256, size: bytes.byteLength, fetchedAt: now };
    MEM.set(cacheKey, entry);
    return entry;
  } catch (err) {
    const apiErr =
      err instanceof ApiError
        ? err
        : new ApiError(502, "upstream_error", `Upstream index failed: ${err && err.message ? err.message : String(err)}`);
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

function descriptor() {
  return {
    service: SERVICE,
    description:
      "Read-only edge for signed lara offset profiles generated by Ping-2o/ios-offsets-db (envelope served verbatim; sha256 pinned).",
    read_only: true,
    cors: "*",
    source: {
      repo: REPO,
      index_url: `https://raw.githubusercontent.com/${REPO}/${DEFAULT_BRANCH}/profiles/index.json`,
      profiles_dir: `https://raw.githubusercontent.com/${REPO}/${DEFAULT_BRANCH}/profiles/lara/`,
    },
    endpoints: {
      index: "/v1/index.json",
      profile: "/v1/profile/{machine}/{build}.json",
      profile_sha256: "/v1/profile/{machine}/{build}.json.sha256",
      health: "/healthz",
    },
    example: "/v1/profile/iPhone17,5/24A435.json",
    integrity: {
      etag: 'strong ETag = "<sha256 of body>"',
      headers: ["ETag", "X-Content-SHA256", "X-Profile-SHA256"],
      index_field: "builds[].sha256",
    },
  };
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
    return jsonDocument(descriptor(), 200, DESCRIPTOR_CACHE_CONTROL, method);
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

  if (segs[0] !== "v1") {
    throw new ApiError(404, "not_found", `Unknown path ${url.pathname}`);
  }

  // /v1/index.json
  if (segs.length === 2 && segs[1] === "index.json") {
    const idx = await loadIndex(env);
    return conditionalOrBody(request, {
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
    if (m[2]) {
      const id = `${machine.toLowerCase()}-${build.toLowerCase()}`;
      const line = `${p.sha256}  ${id}.json\n`;
      const bytes = new TextEncoder().encode(line);
      return conditionalOrBody(request, {
        bytes,
        sha256: await sha256Hex(bytes),
        size: bytes.byteLength,
        cacheControl: PROFILE_CACHE_CONTROL,
        contentType: "text/plain; charset=utf-8",
        extraHeaders: extra,
      });
    }
    return conditionalOrBody(request, {
      bytes: p.bytes,
      sha256: p.sha256,
      size: p.size,
      cacheControl: PROFILE_CACHE_CONTROL,
      contentType: "application/json; charset=utf-8",
      extraHeaders: extra,
    });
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
