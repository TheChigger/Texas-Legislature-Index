#!/usr/bin/env python3
"""
Overnight Resumable TLO Redline HTML Backfill Runner
Triggers and monitors POST /api/tlo/redline-backfill/start across all indexed sessions
so official TLO <u> (additions) and <s> (deletions) redline HTML tags render on every bill.

Usage:
  python3 scripts/overnight_redline_backfill.py --api-base http://127.0.0.1:3089 --concurrency 6
"""

import argparse
import datetime
import json
import sys
import time
import urllib.error
import urllib.request


def ts() -> str:
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def log(msg: str) -> None:
    print(f"[{ts()}] {msg}", flush=True)


def api_json(url: str, method: str = "GET", payload: dict | None = None, timeout: int = 30) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Overnight TLO Redline HTML Backfill Runner")
    parser.add_argument("--api-base", default="http://127.0.0.1:3089", help="Server base URL")
    parser.add_argument("--session", default="ALL", help="Session code or ALL (default: ALL)")
    parser.add_argument("--concurrency", type=int, default=6, help="Parallel HTTPS workers (default: 6)")
    parser.add_argument("--latest-only", action="store_true", help="Only backfill latest version per bill")
    parser.add_argument("--poll-seconds", type=int, default=60, help="Status polling interval (default: 60)")
    parser.add_argument("--max-retries", type=int, default=5, help="Auto-resume retries on error (default: 5)")
    args = parser.parse_args()

    base = args.api_base.rstrip("/")
    include_all_versions = not args.latest_only

    log(f"Starting overnight redline HTML backfill against {base} (session={args.session}, concurrency={args.concurrency}, allVersions={include_all_versions})")

    retries = 0
    while True:
        try:
            status_data = api_json(f"{base}/api/tlo/redline-backfill/status")
        except Exception as exc:
            retries += 1
            log(f"WARN: Could not reach {base} ({exc}). Retry {retries}/{args.max_retries} in 30s...")
            if retries > args.max_retries:
                log("ERROR: Exhausted retries contacting server.")
                return 1
            time.sleep(30)
            continue

        cov = status_data.get("coverage") or {}
        job = status_data.get("job")
        with_html = cov.get("withHtml", 0)
        total_bills = cov.get("totalBills", 0)
        missing_html = cov.get("missingHtml", 0)
        pct = (with_html / total_bills * 100.0) if total_bills else 100.0
        log(f"Current coverage: {with_html:,} / {total_bills:,} ({pct:.1f}%), missing: {missing_html:,}")

        if missing_html == 0 and (not job or job.get("status") != "running"):
            log("All indexed bills already have redline HTML. Nothing to do!")
            return 0

        if not job or job.get("status") != "running":
            log(f"Launching redline backfill job for session={args.session}...")
            try:
                started = api_json(
                    f"{base}/api/tlo/redline-backfill/start",
                    method="POST",
                    payload={
                        "session": args.session,
                        "includeAllVersions": include_all_versions,
                        "concurrency": args.concurrency,
                    },
                )
                job = started.get("job") or {}
                log(f"Job started: id={job.get('id')} status={job.get('status')} phase={job.get('phase')}")
            except Exception as exc:
                retries += 1
                log(f"WARN: Failed to start backfill ({exc}). Retry {retries}/{args.max_retries} in 60s...")
                if retries > args.max_retries:
                    return 1
                time.sleep(60)
                continue
        else:
            log(f"Attached to already-running job: id={job.get('id')} phase={job.get('phase')}")

        # Monitor until this run finishes
        while True:
            time.sleep(args.poll_seconds)
            try:
                st = api_json(f"{base}/api/tlo/redline-backfill/status")
            except Exception as exc:
                log(f"WARN: Poll failed ({exc}); retrying next cycle...")
                continue

            job = st.get("job") or {}
            cov = st.get("coverage") or {}
            status = job.get("status", "unknown")
            proc = job.get("processedBills", 0)
            tot = job.get("totalBills", 0)
            upd = job.get("updatedBills", 0)
            vers = job.get("versionsUpdated", 0)
            nf = job.get("notFoundBills", 0)
            fail = job.get("failedBills", 0)
            j_pct = (proc / tot * 100.0) if tot else 0.0
            c_with = cov.get("withHtml", 0)
            c_tot = cov.get("totalBills", 0)

            log(
                f"Status={status} | {proc:,}/{tot:,} ({j_pct:.1f}%) | "
                f"updated={upd:,} versions={vers:,} noHtml={nf:,} failed={fail:,} | "
                f"archive={c_with:,}/{c_tot:,}"
            )

            if status == "completed":
                log("Redline HTML backfill completed cleanly!")
                return 0
            if status == "cancelled":
                log("Redline HTML backfill was cancelled externally. Exiting.")
                return 0
            if status in ("error", "interrupted"):
                retries += 1
                log(f"WARN: Job ended with status={status} (error={job.get('error')}).")
                if retries > args.max_retries:
                    log("ERROR: Exhausted auto-resume retries.")
                    return 1
                log(f"Auto-resuming in 60s (retry {retries}/{args.max_retries})...")
                time.sleep(60)
                break


if __name__ == "__main__":
    sys.exit(main())
