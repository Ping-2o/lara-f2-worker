#!/usr/bin/env bash
# Contract tests for the lara-f2 profile edge.
# Usage: scripts/verify.sh [BASE_URL] [MACHINE] [BUILD]
set -u

BASE="${1:-https://lara-f2.pages.dev}"
MACHINE="${2:-iPhone17,5}"
BUILD="${3:-24A435}"
UPSTREAM="https://raw.githubusercontent.com/Ping-2o/ios-offsets-db/main/profiles/lara"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
CURL_DNS=""

# Some local resolvers cache NXDOMAIN right after a new *.pages.dev project is
# created. Fall back to DoH for this run if the system resolver cannot see BASE.
if ! curl -sS -m 8 -o /dev/null "$BASE/healthz" 2>/dev/null; then
  if curl -sS -m 8 --doh-url https://1.1.1.1/dns-query -o /dev/null "$BASE/healthz" 2>/dev/null; then
    CURL_DNS="--doh-url https://1.1.1.1/dns-query"
    echo "note: system resolver failed for $BASE; using DoH (1.1.1.1) for this run"
  fi
fi

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }
check(){ # check <desc> <actual> <expected>
  if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got [$2] want [$3]"; fi
}
code(){ # code <method> <url> [curl args...] -> prints http status
  local m="$1" u="$2"; shift 2
  if [ "$m" = "HEAD" ]; then
    : > "$TMP/body"
    curl -sS -m 30 ${CURL_DNS} -I -o /dev/null -D "$TMP/hdr" -w '%{http_code}' "$@" "$u"
  else
    curl -sS -m 30 ${CURL_DNS} -X "$m" -o "$TMP/body" -D "$TMP/hdr" -w '%{http_code}' "$@" "$u"
  fi
}
hdr(){ # hdr <name> -> lowercased header value from $TMP/hdr
  tr -d '\r' < "$TMP/hdr" | awk -v k="$(printf '%s' "$1" | tr 'A-Z' 'a-z')" 'BEGIN{IGNORECASE=1} tolower($1)==k":"{sub(/^[^:]*:[ ]*/,""); print; exit}'
}

echo "== target: $BASE  profile: $MACHINE/$BUILD"

# --- health + descriptor
check "GET /healthz" "$(code GET "$BASE/healthz")" "200"
check "GET /" "$(code GET "$BASE/")" "200"

# --- index
c="$(code GET "$BASE/v1/index.json")"
check "GET /v1/index.json" "$c" "200"
cp "$TMP/body" "$TMP/index.json"; cp "$TMP/hdr" "$TMP/index.hdr"
check "index content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "application/json; charset=utf-8"
check "index CORS" "$(hdr access-control-allow-origin)" "*"
IDX_CC="$(hdr cache-control)"; case "$IDX_CC" in *max-age=*) ok "index cache-control ($IDX_CC)";; *) bad "index cache-control missing: [$IDX_CC]";; esac
IDX_ETAG="$(hdr etag)"; case "$IDX_ETAG" in \"*\") ok "index etag ($IDX_ETAG)";; *) bad "index etag missing: [$IDX_ETAG]";; esac
IDX_SHA="$(python3 - "$TMP/index.json" "$MACHINE" "$BUILD" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
m, b = sys.argv[2].lower(), sys.argv[3].lower()
for e in doc.get("builds", []):
    if str(e.get("machine", "")).lower() == m and str(e.get("build", "")).lower() == b:
        print(e.get("sha256") or ""); break
PY
)"
case "$IDX_SHA" in [0-9a-f][0-9a-f]*) ok "index has sha256 for $MACHINE/$BUILD ($IDX_SHA)";; *) bad "index sha256 missing for $MACHINE/$BUILD";; esac

# --- profile
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json")"
check "GET /v1/profile/$MACHINE/$BUILD.json" "$c" "200"
cp "$TMP/body" "$TMP/profile.json"; cp "$TMP/hdr" "$TMP/profile.hdr"
check "profile content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "application/json; charset=utf-8"
check "profile CORS" "$(hdr access-control-allow-origin)" "*"
BODY_SHA="$(sha256sum "$TMP/profile.json" | awk '{print $1}')"
check "profile sha256 == index sha256" "$BODY_SHA" "$IDX_SHA"
check "profile X-Content-SHA256 == body sha256" "$(hdr x-content-sha256)" "$BODY_SHA"
check "profile ETag == body sha256" "$(hdr etag)" "\"$BODY_SHA\""
PROF_CC="$(hdr cache-control)"; case "$PROF_CC" in *max-age=*) ok "profile cache-control ($PROF_CC)";; *) bad "profile cache-control missing: [$PROF_CC]";; esac
curl -sS -m 30 ${CURL_DNS} -o "$TMP/upstream.json" "$UPSTREAM/$(printf '%s-%s' "$MACHINE" "$BUILD" | tr 'A-Z' 'a-z').json"
UP_SHA="$(sha256sum "$TMP/upstream.json" | awk '{print $1}')"
check "profile bytes == upstream raw bytes" "$BODY_SHA" "$UP_SHA"

# --- detached checksum
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json.sha256")"
check "GET profile .sha256" "$c" "200"
CHECK_SUM="$(awk '{print $1}' "$TMP/body")"
check ".sha256 endpoint matches body sha256" "$CHECK_SUM" "$BODY_SHA"
check ".sha256 content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "text/plain; charset=utf-8"

# --- normalization: lowercase + URL-encoded comma
LOWER="$(printf '%s' "$MACHINE" | tr 'A-Z' 'a-z')"
BLOWER="$(printf '%s' "$BUILD" | tr 'A-Z' 'a-z')"
c="$(code GET "$BASE/v1/profile/$LOWER/$BLOWER.json")"
check "lowercase machine/build" "$c" "200"
check "lowercase body sha256" "$(sha256sum "$TMP/body" | awk '{print $1}')" "$BODY_SHA"
ENC="$(printf '%s' "$MACHINE" | sed 's/,/%2C/g')"
c="$(code GET "$BASE/v1/profile/$ENC/$BUILD.json")"
check "URL-encoded machine ($ENC)" "$c" "200"
check "URL-encoded body sha256" "$(sha256sum "$TMP/body" | awk '{print $1}')" "$BODY_SHA"

# --- HEAD + conditional
c="$(code HEAD "$BASE/v1/profile/$MACHINE/$BUILD.json")"
check "HEAD profile" "$c" "200"
check "HEAD profile content-length == size" "$(hdr content-length)" "$(wc -c < "$TMP/profile.json" | tr -d ' ')"
check "HEAD profile empty body" "$(wc -c < "$TMP/body" | tr -d ' ')" "0"
check "HEAD profile etag == body sha256" "$(hdr etag)" "\"$BODY_SHA\""
c="$(code HEAD "$BASE/v1/index.json")"
check "HEAD index" "$c" "200"
check "HEAD index content-length > 0" "$([ "$(hdr content-length)" -gt 0 ] 2>/dev/null && echo yes || echo no)" "yes"
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json" -H "If-None-Match: \"$BODY_SHA\"")"
check "If-None-Match profile -> 304" "$c" "304"
c="$(code GET "$BASE/v1/index.json" -H "If-None-Match: $IDX_ETAG")"
check "If-None-Match index -> 304" "$c" "304"

# --- errors
c="$(code GET "$BASE/v1/profile/$MACHINE/24Z999.json")"
check "unknown build -> 404" "$c" "404"
cp "$TMP/hdr" "$TMP/404.hdr"
check "404 CORS" "$(hdr access-control-allow-origin)" "*"
check "404 no-store" "$(hdr cache-control)" "no-store"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("error")=="profile_not_found" else 1)' "$TMP/body" && ok "404 JSON error=profile_not_found" || bad "404 JSON error body: $(cat "$TMP/body")"
check "unknown machine -> 404" "$(code GET "$BASE/v1/profile/iPhone99,1/$BUILD.json")" "404"
check "unknown path -> 404" "$(code GET "$BASE/v1/nope.json")" "404"
check "malformed machine -> 400" "$(code GET "$BASE/v1/profile/bad..machine/$BUILD.json")" "400"

# --- read-only + preflight
for m in POST PUT PATCH DELETE; do
  c="$(code "$m" "$BASE/v1/profile/$MACHINE/$BUILD.json" -H 'content-type: application/json' --data '{"x":1}')"
  check "$m rejected -> 405" "$c" "405"
  [ "$(hdr allow)" = "GET, HEAD, OPTIONS" ] || bad "$m Allow header: [$(hdr allow)]"
done
c="$(code OPTIONS "$BASE/v1/profile/$MACHINE/$BUILD.json" -H 'Origin: https://example.com' -H 'Access-Control-Request-Method: GET')"
check "OPTIONS preflight -> 204" "$c" "204"
check "preflight CORS origin" "$(hdr access-control-allow-origin)" "*"
check "preflight allow-methods" "$(hdr access-control-allow-methods)" "GET, HEAD, OPTIONS"

# --- stats endpoints (GraphQL-backed, no per-request D1 writes)
stat_num(){ # stat_num <json file> <dotted field>
  python3 - "$1" "$2" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."):
    d = d[k]
print(d)
PY
}
eq(){ check "$1" "$2" "$3"; }

c="$(code GET "$BASE/stats.json")"
check "GET /stats.json" "$c" "200"
check "stats.json content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "application/json; charset=utf-8"
check "stats.json CORS" "$(hdr access-control-allow-origin)" "*"
check "stats.json no-store" "$(hdr cache-control)" "no-store"
cp "$TMP/body" "$TMP/s0.json"
python3 - "$TMP/s0.json" <<'PY' && ok "stats.json has totals + sources + storage" || bad "stats.json missing fields"
import json, sys
d = json.load(open(sys.argv[1]))
t = d.get("totals") or {}
sys.exit(0 if all(isinstance(t.get(k), int) for k in ("profile_requests","sha256_requests","index_requests","total_requests")) and isinstance(d.get("sources"), dict) and d.get("storage") in ("fetch_daily","legacy_d1_fallback") else 1)
PY
P0="$(stat_num "$TMP/s0.json" totals.profile_requests)"
S0="$(stat_num "$TMP/s0.json" totals.sha256_requests)"
I0="$(stat_num "$TMP/s0.json" totals.index_requests)"
T0="$(stat_num "$TMP/s0.json" totals.total_requests)"
eq "stats total == profile+sha256+index" "$T0" "$((P0 + S0 + I0))"

# profile fetch is counted lazily via GraphQL, NOT written to D1 per request
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json")"
check "stats probe profile 200" "$c" "200"
code GET "$BASE/stats.json" >/dev/null; cp "$TMP/body" "$TMP/s1.json"
P1="$(stat_num "$TMP/s1.json" totals.profile_requests)"
eq "profile fetch leaves stats snapshot unchanged (lazy)" "$P1" "$P0"

# healthz, /stats and /stats.json themselves must not change counters
code GET "$BASE/healthz" >/dev/null
code GET "$BASE/stats" >/dev/null
code GET "$BASE/stats.json" >/dev/null
cp "$TMP/body" "$TMP/s2.json"
eq "healthz/stats not counted (profile)" "$(stat_num "$TMP/s2.json" totals.profile_requests)" "$P1"
eq "healthz/stats not counted (total)" "$(stat_num "$TMP/s2.json" totals.total_requests)" "$(stat_num "$TMP/s1.json" totals.total_requests)"

# 304 / .sha256 / index do not write D1 per request either
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json" -H "If-None-Match: \"$BODY_SHA\"")"
check "stats probe 304" "$c" "304"
code GET "$BASE/stats.json" >/dev/null; cp "$TMP/body" "$TMP/s3.json"
eq "304 leaves stats snapshot unchanged (lazy)" "$(stat_num "$TMP/s3.json" totals.profile_requests)" "$P1"

c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json.sha256")"
check "stats probe .sha256 200" "$c" "200"
code GET "$BASE/stats.json" >/dev/null; cp "$TMP/body" "$TMP/s4.json"
eq ".sha256 leaves stats snapshot unchanged (lazy)" "$(stat_num "$TMP/s4.json" totals.sha256_requests)" "$S0"

c="$(code GET "$BASE/v1/index.json")"
check "stats probe index 200" "$c" "200"
code GET "$BASE/stats.json" >/dev/null; cp "$TMP/body" "$TMP/s5.json"
eq "index leaves stats snapshot unchanged (lazy)" "$(stat_num "$TMP/s5.json" totals.index_requests)" "$I0"

# HTML stats page
c="$(code GET "$BASE/stats")"
check "GET /stats" "$c" "200"
check "stats HTML content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "text/html; charset=utf-8"
check "stats HTML no-store" "$(hdr cache-control)" "no-store"
check "stats HTML CORS" "$(hdr access-control-allow-origin)" "*"
if grep -q "Monocraft" "$TMP/body" && grep -q "lara-f2 fetch stats" "$TMP/body"; then ok "stats HTML uses Monocraft + title"; else bad "stats HTML missing Monocraft/title"; fi

echo "== PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
