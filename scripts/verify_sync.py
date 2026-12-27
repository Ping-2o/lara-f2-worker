#!/usr/bin/env python3
"""End-to-end verification of the static lara profile host against upstream.

Checks (live URLs):
  * upstream ios-offsets-db profiles/index.json build set == static index builds
  * every static index entry is available (no errors) and has canonical path/sha256/size
  * every static profile URL returns 200 with bytes whose sha256 matches the index
  * every profile envelope's canonical payload sha256 + Ed25519 signature verifies
    with ios-offsets-db's signing/public_key.pem (via openssl pkeyutl)
  * sample static profiles are byte-identical to raw.githubusercontent.com
  * sample headers: Content-Type, CORS, Cache-Control, ETag, If-None-Match 304,
    HEAD 200, URL-encoded comma 200, .sha256 endpoint matches
  * static index build count >= --min-builds (default 1507)

Writes a Markdown summary to $GITHUB_STEP_SUMMARY when set. Exits non-zero on any
failure so the sync workflow fails loudly (GitHub notifications fire).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_REPO = "Ping-2o/ios-offsets-db"
DEFAULT_BRANCH = "main"
DEFAULT_STATIC_BASE = "https://lara-f2-profiles.pages.dev"


def fetch(url: str, method: str = "GET", headers: dict | None = None, attempts: int = 4, timeout: int = 30):
    last = None
    hdrs = {"User-Agent": "lara-f2-sync/1.0"}
    if headers:
        hdrs.update(headers)
    for i in range(attempts):
        try:
            req = urllib.request.Request(url, method=method, headers=hdrs)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                body = resp.read() if method != "HEAD" else b""
                return resp.status, dict(resp.headers.items()), body
        except urllib.error.HTTPError as e:
            body = e.read() if method != "HEAD" else b""
            return e.code, dict(e.headers.items()) if e.headers else {}, body
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(1.0 * (i + 1))
    raise RuntimeError(f"fetch failed {url}: {last}")


def canonical_bytes(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def verify_ed25519(msg: bytes, sig: bytes, pubkey: Path, workdir: Path) -> bool:
    msg_f = workdir / "msg.bin"
    sig_f = workdir / "sig.bin"
    msg_f.write_bytes(msg)
    sig_f.write_bytes(sig)
    p = subprocess.run(
        [
            "openssl", "pkeyutl", "-verify", "-pubin", "-inkey", str(pubkey),
            "-rawin", "-in", str(msg_f), "-sigfile", str(sig_f),
        ],
        capture_output=True,
    )
    return p.returncode == 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--static-base", default=DEFAULT_STATIC_BASE, help="static Pages origin")
    ap.add_argument("--repo", default=DEFAULT_REPO)
    ap.add_argument("--branch", default=DEFAULT_BRANCH)
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--min-builds", type=int, default=1507)
    ap.add_argument("--public-key", default=None, help="local public_key.pem (default: fetch upstream)")
    args = ap.parse_args()

    static_origin = args.static_base.rstrip("/")
    upstream_raw = f"https://raw.githubusercontent.com/{args.repo}/{args.branch}"
    errors: list[str] = []

    def fail(msg: str) -> None:
        errors.append(msg)
        print(f"FAIL  {msg}", flush=True)

    # 1) upstream index + static index
    st, _, up_idx_bytes = fetch(f"{upstream_raw}/profiles/index.json")
    if st != 200:
        fail(f"upstream index HTTP {st}")
        up_idx = {"builds": []}
    else:
        up_idx = json.loads(up_idx_bytes)
    st, si_hdr, si_bytes = fetch(f"{static_origin}/v1/index.json")
    if st != 200:
        fail(f"static index HTTP {st}")
        si_idx = {"builds": [], "profiles": []}
    else:
        si_idx = json.loads(si_bytes)

    up_builds = up_idx.get("builds") or []
    si_builds = si_idx.get("builds") or []
    si_profiles = si_idx.get("profiles") or []
    print(
        f"upstream builds={len(up_builds)} static builds={len(si_builds)} "
        f"static profiles={len(si_profiles)} upstream generated_at={up_idx.get('generated_at')}",
        flush=True,
    )
    if len(si_builds) < args.min_builds:
        fail(f"static index builds {len(si_builds)} < min {args.min_builds}")
    if len(si_builds) != len(up_builds):
        fail(f"static index builds {len(si_builds)} != upstream {len(up_builds)}")
    avail = [b for b in si_builds if b.get("available")]
    if len(avail) != len(si_builds):
        fail(f"static index has {len(si_builds) - len(avail)} unavailable builds")

    up_keys = {(str(b.get("device") or b.get("machine") or "").lower(), str(b.get("build") or "").lower()) for b in up_builds}
    si_keys = {(str(b.get("machine") or "").lower(), str(b.get("build") or "").lower()) for b in si_builds}
    if up_keys != si_keys:
        fail(f"build set mismatch: missing={len(up_keys - si_keys)} extra={len(si_keys - up_keys)}")
    if len(si_profiles) != len(si_builds):
        fail(f"static profiles[] length {len(si_profiles)} != builds {len(si_builds)}")

    # 2) public key
    tmp = tempfile.TemporaryDirectory(prefix="verify_sync_")
    tmp_path = Path(tmp.name)
    pubkey = tmp_path / "public_key.pem"
    if args.public_key:
        pubkey.write_bytes(Path(args.public_key).read_bytes())
    else:
        st, _, pk = fetch(f"{upstream_raw}/signing/public_key.pem")
        if st != 200:
            fail(f"public key HTTP {st}")
        pubkey.write_bytes(pk)

    # 3) all profiles: bytes sha256 + canonical payload sha256 + Ed25519 signature
    def check_profile(entry: dict):
        machine, build = entry["machine"], entry["build"]
        url = f"{static_origin}{entry['path']}"
        st, hdr, body = fetch(url)
        if st != 200:
            return (entry, f"HTTP {st}")
        sha = hashlib.sha256(body).hexdigest()
        if sha != entry.get("sha256"):
            return (entry, f"sha256 mismatch {sha} != {entry.get('sha256')}")
        if len(body) != entry.get("size"):
            return (entry, f"size mismatch {len(body)} != {entry.get('size')}")
        try:
            env = json.loads(body)
        except Exception as exc:  # noqa: BLE001
            return (entry, f"invalid JSON: {exc}")
        if str(env.get("machine", "")).lower() != machine.lower() or str(env.get("build", "")).lower() != build.lower():
            return (entry, "envelope identity mismatch")
        payload = env.get("profile")
        if not isinstance(payload, dict):
            return (entry, "missing profile payload")
        canon = canonical_bytes(payload)
        if hashlib.sha256(canon).hexdigest() != env.get("sha256"):
            return (entry, "canonical payload sha256 mismatch")
        try:
            sig = bytes.fromhex(env.get("signature_ed25519", ""))
        except ValueError:
            return (entry, "bad signature hex")
        if len(sig) != 64:
            return (entry, f"bad signature length {len(sig)}")
        work = tmp_path / f"w-{machine}-{build}".replace(",", "_")
        work.mkdir(exist_ok=True)
        if not verify_ed25519(canon, sig, pubkey, work):
            return (entry, "Ed25519 signature invalid")
        return (entry, None)

    t0 = time.time()
    verified = 0
    done = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = [ex.submit(check_profile, e) for e in si_profiles]
        for fut in concurrent.futures.as_completed(futs):
            entry, err = fut.result()
            done += 1
            if err:
                fail(f"{entry.get('machine')}/{entry.get('build')}: {err}")
            else:
                verified += 1
            if done % 250 == 0:
                print(f"  verified {done}/{len(si_profiles)} profiles ({time.time() - t0:.1f}s)", flush=True)
    print(f"signature+sha verification: {verified}/{len(si_profiles)} ok in {time.time() - t0:.1f}s", flush=True)

    # 4) sample upstream raw bytes match + headers/conditional/encoded/sha256
    sample = si_profiles[:5]
    for e in sample:
        st, _, up_bytes = fetch(f"{upstream_raw}/profiles/lara/{e['machine'].lower()}-{e['build'].lower()}.json")
        st2, _, si_bytes_p = fetch(f"{static_origin}{e['path']}")
        if st != 200 or st2 != 200 or hashlib.sha256(up_bytes).hexdigest() != hashlib.sha256(si_bytes_p).hexdigest():
            fail(f"sample raw mismatch {e['machine']}/{e['build']} (up={st} static={st2})")
    print(f"sample raw-byte compare: {len(sample)} profiles ok", flush=True)

    if si_profiles:
        sample_e = si_profiles[0]
        p_url = f"{static_origin}{sample_e['path']}"
        st, hdr, body = fetch(p_url)
        hlow = {k.lower(): v for k, v in hdr.items()}
        if st != 200:
            fail(f"sample profile HTTP {st}")
        if "application/json" not in hlow.get("content-type", "").lower():
            fail(f"profile content-type {hlow.get('content-type')}")
        if hlow.get("access-control-allow-origin") != "*":
            fail(f"profile CORS {hlow.get('access-control-allow-origin')}")
        if "max-age=" not in hlow.get("cache-control", ""):
            fail(f"profile cache-control {hlow.get('cache-control')}")
        etag = hlow.get("etag")
        if not etag:
            fail("profile ETag missing")
        else:
            st304, _, _ = fetch(p_url, headers={"If-None-Match": etag})
            if st304 != 304:
                fail(f"If-None-Match profile -> {st304} (want 304)")
        st_head, _, _ = fetch(p_url, method="HEAD")
        if st_head != 200:
            fail(f"HEAD profile -> {st_head}")
        enc = p_url.replace(",", "%2C")
        st_enc, _, body_enc = fetch(enc)
        if st_enc != 200 or hashlib.sha256(body_enc).hexdigest() != sample_e["sha256"]:
            fail(f"encoded-comma URL failed ({st_enc})")
        st_sha, _, sha_body = fetch(p_url + ".sha256")
        if st_sha != 200 or sha_body.decode().split()[0] != sample_e["sha256"]:
            fail(f".sha256 endpoint failed ({st_sha})")
    else:
        fail("no profiles in static index; skipping header checks")
    idx_etag = {k.lower(): v for k, v in si_hdr.items()}.get("etag", "")
    st_i304, _, _ = fetch(f"{static_origin}/v1/index.json", headers={"If-None-Match": idx_etag})
    if st_i304 != 304:
        fail(f"If-None-Match index -> {st_i304} (want 304)")
    st_404, hdr_404, _ = fetch(f"{static_origin}/v1/profile/NoSuch,1/24A435.json")
    cc_404 = {k.lower(): v for k, v in hdr_404.items()}.get("cache-control", "")
    if st_404 != 404 or "no-store" not in cc_404:
        fail(f"404 check failed: status={st_404} cache-control={cc_404}")
    print("headers/ETag-304/HEAD/encoded-comma/.sha256/404 checks done", flush=True)

    ok = not errors
    summary = [
        "## Static profile sync verification",
        "",
        f"- static base: `{static_origin}`",
        f"- upstream: `{args.repo}@{args.branch}` (index generated_at `{up_idx.get('generated_at')}`)",
        f"- builds: upstream **{len(up_builds)}** / static **{len(si_builds)}** (available **{len(avail)}**) / profiles[] **{len(si_profiles)}**",
        f"- Ed25519 + sha256 verified: **{verified}/{len(si_profiles)}**",
        f"- headers/ETag-304/HEAD/encoded-comma/.sha256: **{'ok' if ok else 'FAILED'}**",
        f"- result: **{'PASS' if ok else 'FAIL'}** ({len(errors)} errors)",
    ]
    if errors:
        summary += ["", "### Errors", ""] + [f"- {e}" for e in errors[:50]]
    print("\n".join(summary), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as fh:
            fh.write("\n".join(summary) + "\n")
    tmp.cleanup()
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
