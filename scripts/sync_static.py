#!/usr/bin/env python3
"""Build the static lara profile site for the lara-f2-profiles Pages project.

Reads the signed lara profiles from Ping-2o/ios-offsets-db (sparse clone of
profiles/ only, or --source-dir for a local checkout) and writes a fully static
tree:

  <out>/v1/index.json
  <out>/v1/profile/<machine>/<build>.json
  <out>/v1/profile/<machine>/<build>.json.sha256
  <out>/_headers
  <out>/robots.txt

The static site has NO _worker.js / Functions, so Pages serves it from the CDN
without counting Worker invocations. The index has the same enriched schema the
Worker's /v1/index.json used to emit, but includes every build with a published
profile (no 50-subrequest / CPU-time limits).
"""

import argparse
import datetime
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_REPO = "Ping-2o/ios-offsets-db"
DEFAULT_BRANCH = "main"

MACHINE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9]*(?:,[0-9]+)?$")
BUILD_RE = re.compile(r"^[0-9][0-9A-Za-z]{1,15}$")

HEADERS = """\
/v1/*
  Access-Control-Allow-Origin: *
  Access-Control-Allow-Methods: GET, HEAD, OPTIONS
  Access-Control-Allow-Headers: If-None-Match, If-Modified-Since, Content-Type
  Access-Control-Expose-Headers: ETag, Cache-Control, Content-Length, Content-Type, X-Content-SHA256, X-Profile-SHA256, X-Profile-Machine, X-Profile-Build
  X-Content-Type-Options: nosniff
  X-Lara-Static: lara-f2-profiles
  Referrer-Policy: no-referrer

/v1/index.json
  Content-Type: application/json; charset=utf-8
  Cache-Control: public, max-age=30, stale-while-revalidate=30

/v1/profile/*
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400

/v1/profile/*.json
  Content-Type: application/json; charset=utf-8

/v1/profile/*.sha256
  Content-Type: text/plain; charset=utf-8

/sync-manifest.json
  Cache-Control: no-store
"""


def sparse_clone(repo: str, branch: str, dest: Path) -> None:
    url = f"https://github.com/{repo}.git"
    subprocess.run(
        ["git", "clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", branch, url, str(dest)],
        check=True,
    )
    subprocess.run(["git", "-C", str(dest), "sparse-checkout", "set", "profiles"], check=True)


def build_index(source_root: Path, out_dir: Path, repo: str, branch: str):
    profiles_root = source_root / "profiles"
    index_path = profiles_root / "index.json"
    raw = json.loads(index_path.read_text(encoding="utf-8"))
    raw_builds = raw.get("builds")
    if not isinstance(raw_builds, list):
        raise SystemExit("upstream index has no builds[] array")

    builds = []
    profile_entries = []
    written = 0
    errors = {}

    for b in raw_builds:
        if not isinstance(b, dict):
            continue
        device = str(b.get("device") or b.get("machine") or "")
        build = str(b.get("build") or "")
        lara_profile = b.get("lara_profile")
        entry = {
            "id": f"{device.lower()}-{build.lower()}" if device and build else None,
            "machine": device or None,
            "device": device or None,
            "build": build or None,
            "version": b.get("version"),
            "kernel_sha256": b.get("kernel_sha256"),
            "completeness": b.get("lara_completeness"),
            "offset_count": b.get("offset_count"),
            "lara_profile": lara_profile if lara_profile is not None else None,
            "available": False,
            "path": None,
            "sha256": None,
            "size": None,
        }
        if not MACHINE_RE.match(device) or not BUILD_RE.match(build) or not lara_profile:
            entry["error"] = "invalid_index_entry"
            errors["invalid_index_entry"] = errors.get("invalid_index_entry", 0) + 1
            builds.append(entry)
            continue

        path = f"/v1/profile/{device}/{build}.json"
        entry["path"] = path
        rel = str(lara_profile).lstrip("/")
        if not rel.startswith("profiles/"):
            rel = f"profiles/{rel}"
        src = source_root / rel
        if not src.is_file():
            entry["error"] = "profile_not_found"
            errors["profile_not_found"] = errors.get("profile_not_found", 0) + 1
            builds.append(entry)
            continue
        try:
            raw_bytes = src.read_bytes()
            obj = json.loads(raw_bytes.decode("utf-8"))
            if not isinstance(obj, dict):
                raise ValueError("not a JSON object")
            if (
                str(obj.get("machine", "")).lower() != device.lower()
                or str(obj.get("build", "")).lower() != build.lower()
            ):
                raise ValueError("identity mismatch")
        except Exception as exc:  # noqa: BLE001
            code = "upstream_invalid" if "identity" not in str(exc) else "upstream_mismatch"
            entry["error"] = code
            errors[code] = errors.get(code, 0) + 1
            builds.append(entry)
            continue

        digest = hashlib.sha256(raw_bytes).hexdigest()
        entry["available"] = True
        entry["sha256"] = digest
        entry["size"] = len(raw_bytes)
        builds.append(entry)

        profile_dir = out_dir / "v1" / "profile" / device
        profile_dir.mkdir(parents=True, exist_ok=True)
        (profile_dir / f"{build}.json").write_bytes(raw_bytes)
        checksum_line = f"{digest}  {device.lower()}-{build.lower()}.json\n"
        checksum_bytes = checksum_line.encode("utf-8")
        (profile_dir / f"{build}.json.sha256").write_bytes(checksum_bytes)
        written += 1

        profile_entries.append(
            {
                "machine": device,
                "build": build,
                "version": entry["version"],
                "id": entry["id"],
                "path": path,
                "sha256": digest,
                "size": len(raw_bytes),
            }
        )

    generated_at = raw.get("generated_at")
    doc = {
        "schema": 1,
        "service": "lara-f2",
        "read_only": True,
        "source": {
            "repo": repo,
            "branch": branch,
            "index_url": f"https://raw.githubusercontent.com/{repo}/{branch}/profiles/index.json",
            "generated_at": generated_at,
        },
        "generated_at": generated_at,
        "builds": builds,
        "lara_dispatch_entries": raw.get("lara_dispatch_entries")
        if isinstance(raw.get("lara_dispatch_entries"), list)
        else [],
        "profiles": profile_entries,
    }
    index_out = out_dir / "v1" / "index.json"
    index_out.parent.mkdir(parents=True, exist_ok=True)
    index_out.write_bytes((json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode("utf-8"))
    return len(builds), len(profile_entries), errors, written


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", default=DEFAULT_REPO)
    ap.add_argument("--branch", default=DEFAULT_BRANCH)
    ap.add_argument("--out", default="dist-static", help="output directory (removed and recreated)")
    ap.add_argument("--source-dir", default=None, help="existing ios-offsets-db checkout root (with profiles/)")
    args = ap.parse_args()

    out_dir = Path(args.out).resolve()
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)

    tmp = None
    try:
        if args.source_dir:
            source_root = Path(args.source_dir).resolve()
        else:
            tmp = tempfile.TemporaryDirectory(prefix="ios-offsets-profiles-")
            source_root = Path(tmp.name) / "repo"
            print(f"syncing {args.repo}@{args.branch} (sparse profiles/)...", flush=True)
            sparse_clone(args.repo, args.branch, source_root)

        total_builds, available, errors, written = build_index(source_root, out_dir, args.repo, args.branch)
    finally:
        if tmp is not None:
            tmp.cleanup()

    (out_dir / "_headers").write_text(HEADERS, encoding="utf-8")
    (out_dir / "robots.txt").write_text("User-agent: *\nAllow: /\n", encoding="utf-8")

    # Deterministic tree hash (paths + file sha256) used by the sync workflow to
    # skip deploys when nothing changed. Excludes sync-manifest.json itself.
    entries = []
    for p in sorted(out_dir.rglob("*")):
        if not p.is_file():
            continue
        rel = p.relative_to(out_dir).as_posix()
        if rel == "sync-manifest.json":
            continue
        entries.append((rel, hashlib.sha256(p.read_bytes()).hexdigest()))
    tree_hash = hashlib.sha256(
        "".join(f"{rel}\0{sha}\n" for rel, sha in entries).encode("utf-8")
    ).hexdigest()

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    total_files = sum(1 for p in out_dir.rglob("*") if p.is_file())
    manifest = {
        "schema": 1,
        "service": "lara-f2-profiles",
        "source": {"repo": args.repo, "branch": args.branch},
        "built_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "builds": total_builds,
        "available": available,
        "profiles": written,
        "files": total_files,
        "tree_hash": tree_hash,
    }
    (out_dir / "sync-manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    print(
        f"built {out_dir}: builds={total_builds} available={available} errors={errors} "
        f"profiles_written={written} files={total_files} bytes={total_bytes} tree_hash={tree_hash}"
    )
    if available == 0:
        print("ERROR: no available profiles built", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
