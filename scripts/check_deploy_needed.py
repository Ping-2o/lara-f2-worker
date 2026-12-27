#!/usr/bin/env python3
"""Compare a freshly built static sync manifest with the live static host.

Prints whether a deploy is needed and, when $GITHUB_OUTPUT is set, writes
`changed=true|false` for the workflow. A missing/unreachable remote manifest
means the first deploy (or a broken host) -> changed=true.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request
from pathlib import Path


def fetch_remote(url: str):
    sep = "&" if "?" in url else "?"
    req = urllib.request.Request(
        f"{url}{sep}t={int(time.time())}",
        headers={"Cache-Control": "no-cache", "User-Agent": "lara-f2-sync/1.0"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--manifest", default="dist-static/sync-manifest.json")
    ap.add_argument("--remote-url", default="https://lara-f2-profiles.pages.dev/sync-manifest.json")
    args = ap.parse_args()

    local = json.loads(Path(args.manifest).read_text(encoding="utf-8"))
    changed = True
    reason = ""
    remote = None
    try:
        remote = fetch_remote(args.remote_url)
    except Exception as exc:  # noqa: BLE001
        reason = f"remote manifest unavailable ({exc}); deploying"
    else:
        if (
            remote.get("tree_hash") == local.get("tree_hash")
            and remote.get("builds") == local.get("builds")
            and remote.get("available") == local.get("available")
            and remote.get("profiles") == local.get("profiles")
        ):
            changed = False
            reason = f"up to date (tree_hash={local.get('tree_hash')})"
        else:
            reason = (
                f"remote tree_hash={remote.get('tree_hash')} builds={remote.get('builds')} "
                f"available={remote.get('available')} != local tree_hash={local.get('tree_hash')} "
                f"builds={local.get('builds')} available={local.get('available')}"
            )

    print(f"deploy_needed={str(changed).lower()} {reason}")
    gh_out = os.environ.get("GITHUB_OUTPUT")
    if gh_out:
        with open(gh_out, "a", encoding="utf-8") as fh:
            fh.write(f"changed={'true' if changed else 'false'}\n")
            fh.write(f"reason={reason}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
