#!/usr/bin/env bash
# Contract tests for the static lara profiles site (lara-f2-profiles Pages project).
# Usage: scripts/verify_static.sh [STATIC_BASE] [MACHINE] [BUILD]
set -u

BASE="${1:-https://lara-f2-profiles.pages.dev}"
MACHINE="${2:-iPhone17,5}"
BUILD="${3:-24A435}"
UPSTREAM="https://raw.githubusercontent.com/Ping-2o/ios-offsets-db/main/profiles/lara"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
PASS=0
FAIL=0
CURL_DNS=""

if ! curl -sS -m 8 -o /dev/null "$BASE/v1/index.json" 2>/dev/null; then
  if curl -sS -m 8 --doh-url https://1.1.1.1/dns-query -o /dev/null "$BASE/v1/index.json" 2>/dev/null; then
    CURL_DNS="--doh-url https://1.1.1.1/dns-query"
    echo "note: system resolver failed for $BASE; using DoH (1.1.1.1) for this run"
  fi
fi

ok()   { PASS=$((PASS + 1)); printf 'PASS  %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf 'FAIL  %s\n' "$1"; }
check(){ if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1: got [$2] want [$3]"; fi; }
code(){ # code <method> <url> [curl args...]
  local m="$1" u="$2"; shift 2
  if [ "$m" = "HEAD" ]; then
    curl -sS -m 30 ${CURL_DNS} -I -o /dev/null -D "$TMP/hdr" -w '%{http_code}' "$@" "$u"
  else
    curl -sS -m 30 ${CURL_DNS} -X "$m" -o "$TMP/body" -D "$TMP/hdr" -w '%{http_code}' "$@" "$u"
  fi
}
hdr(){ tr -d '\r' < "$TMP/hdr" | awk -v k="$(printf '%s' "$1" | tr 'A-Z' 'a-z')" 'BEGIN{IGNORECASE=1} tolower($1)==k":"{sub(/^[^:]*:[ ]*/,""); print; exit}'; }

echo "== static target: $BASE  profile: $MACHINE/$BUILD"

# --- index
c="$(code GET "$BASE/v1/index.json")"
check "GET /v1/index.json" "$c" "200"
cp "$TMP/body" "$TMP/index.json"; cp "$TMP/hdr" "$TMP/index.hdr"
check "index content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "application/json; charset=utf-8"
check "index CORS" "$(hdr access-control-allow-origin)" "*"
IDX_CC="$(hdr cache-control)"; case "$IDX_CC" in *max-age=30*) ok "index short cache-control ($IDX_CC)";; *) bad "index cache-control should be max-age=30: [$IDX_CC]";; esac
IDX_ETAG="$(hdr etag)"; case "$IDX_ETAG" in \"*\") ok "index etag ($IDX_ETAG)";; *) bad "index etag missing: [$IDX_ETAG]";; esac
IDX_COUNTS="$(python3 - "$TMP/index.json" "$MACHINE" "$BUILD" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
m, b = sys.argv[2].lower(), sys.argv[3].lower()
sha = ""
for e in doc.get("builds", []):
    if str(e.get("machine", "")).lower() == m and str(e.get("build", "")).lower() == b:
        sha = e.get("sha256") or ""; break
avail = sum(1 for e in doc.get("builds", []) if e.get("available"))
print(f"{len(doc.get('builds', []))} {avail} {sha}")
PY
)"
set -- $IDX_COUNTS
check "index all builds available" "$2" "$1"
case "${3:-}" in [0-9a-f][0-9a-f]*) ok "index has sha256 for $MACHINE/$BUILD (${3})";; *) bad "index sha256 missing for $MACHINE/$BUILD";; esac
IDX_SHA="${3:-}"

# --- profile
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json")"
check "GET /v1/profile/$MACHINE/$BUILD.json" "$c" "200"
cp "$TMP/body" "$TMP/profile.json"; cp "$TMP/hdr" "$TMP/profile.hdr"
check "profile content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "application/json; charset=utf-8"
check "profile CORS" "$(hdr access-control-allow-origin)" "*"
PROF_CC="$(hdr cache-control)"; case "$PROF_CC" in *max-age=3600*) ok "profile cache-control ($PROF_CC)";; *) bad "profile cache-control should be max-age=3600: [$PROF_CC]";; esac
PROF_ETAG="$(hdr etag)"; case "$PROF_ETAG" in \"*\") ok "profile etag ($PROF_ETAG)";; *) bad "profile etag missing: [$PROF_ETAG]";; esac
BODY_SHA="$(shasum -a 256 "$TMP/profile.json" | awk '{print $1}')"
check "profile sha256 == index sha256" "$BODY_SHA" "$IDX_SHA"
curl -sS -m 30 ${CURL_DNS} -o "$TMP/upstream.json" "$UPSTREAM/$(printf '%s-%s' "$MACHINE" "$BUILD" | tr 'A-Z' 'a-z').json"
check "profile bytes == upstream raw bytes" "$BODY_SHA" "$(shasum -a 256 "$TMP/upstream.json" | awk '{print $1}')"

# --- detached checksum
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json.sha256")"
check "GET profile .sha256" "$c" "200"
check ".sha256 matches body sha256" "$(awk '{print $1}' "$TMP/body")" "$BODY_SHA"
check ".sha256 content-type" "$(hdr content-type | tr 'A-Z' 'a-z')" "text/plain; charset=utf-8"

# --- conditional + HEAD + encoded comma + lowercase alias
c="$(code GET "$BASE/v1/profile/$MACHINE/$BUILD.json" -H "If-None-Match: $PROF_ETAG")"
check "If-None-Match profile -> 304" "$c" "304"
c="$(code GET "$BASE/v1/index.json" -H "If-None-Match: $IDX_ETAG")"
check "If-None-Match index -> 304" "$c" "304"
c="$(code HEAD "$BASE/v1/profile/$MACHINE/$BUILD.json")"
check "HEAD profile" "$c" "200"
ENC="$(printf '%s' "$MACHINE" | sed 's/,/%2C/g')"
c="$(code GET "$BASE/v1/profile/$ENC/$BUILD.json")"
check "URL-encoded machine ($ENC)" "$c" "200"
check "URL-encoded body sha256" "$(shasum -a 256 "$TMP/body" | awk '{print $1}')" "$BODY_SHA"
# --- 404 short TTL + sync manifest
c="$(code GET "$BASE/v1/profile/NoSuch,1/24A435.json")"
check "unknown profile -> 404" "$c" "404"
check "404 cache-control no-store" "$(hdr cache-control)" "no-store"
c="$(code GET "$BASE/sync-manifest.json")"
check "GET /sync-manifest.json" "$c" "200"
check "manifest cache-control no-store" "$(hdr cache-control)" "no-store"
python3 - "$TMP/body" <<'PY' && ok "manifest has tree_hash" || bad "manifest missing tree_hash"
import json, sys
d = json.load(open(sys.argv[1]))
sys.exit(0 if isinstance(d.get("tree_hash"), str) and len(d["tree_hash"]) == 64 else 1)
PY

echo "== PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
