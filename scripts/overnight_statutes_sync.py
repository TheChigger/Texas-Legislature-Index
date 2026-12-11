#!/usr/bin/env python3
"""
Overnight Texas Statutes Sync Runner
Syncs all unsynced Texas Statute codes (sectionCount == 0) one at a time via
POST /api/statutes/sync, then runs POST /api/statutes/backfill-codes.
"""

import argparse
import datetime
import json
import sys
import time
import urllib.request


def ts() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(msg: str) -> None:
    print(f"[{ts()}] {msg}", flush=True)


def api_json(url: str, method: str = "GET", payload: dict | None = None, timeout: int = 300) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync remaining Texas Statute codes")
    parser.add_argument("--api-base", default="http://127.0.0.1:3089")
    args = parser.parse_args()
    base = args.api_base.rstrip("/")

    codes_data = api_json(f"{base}/api/statutes/codes", timeout=30)
    codes = codes_data.get("codes") or []
    missing = [c for c in codes if int(c.get("sectionCount") or 0) == 0]
    log(f"Found {len(missing)} / {len(codes)} unsynced Texas Statute codes on {base}")

    synced = 0
    failed = 0
    for idx, c in enumerate(missing, start=1):
        code = c["code"]
        name = c.get("name", code)
        log(f"[{idx}/{len(missing)}] Syncing {code} ({name})...")
        t0 = time.time()
        try:
            res = api_json(
                f"{base}/api/statutes/sync",
                method="POST",
                payload={"code": code},
                timeout=600,
            )
            synced += 1
            log(
                f"  DONE {code} in {int(time.time() - t0)}s: "
                f"sections={res.get('sectionsIngested', res.get('sectionCount', '?'))} "
                f"chapters={res.get('chaptersIngested', res.get('chapterCount', '?'))}"
            )
        except Exception as exc:
            failed += 1
            log(f"  ERROR syncing {code}: {exc}")
        time.sleep(2)

    log(f"Statutes sync finished: synced={synced}, failed={failed}. Running bill statute-code backfill...")
    try:
        bf = api_json(f"{base}/api/statutes/backfill-codes", method="POST", payload={}, timeout=300)
        log(f"Backfill complete: {bf}")
    except Exception as exc:
        log(f"WARN: Backfill failed: {exc}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
