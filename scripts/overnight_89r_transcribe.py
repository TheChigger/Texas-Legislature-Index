#!/usr/bin/env python3
"""
Overnight 89th Session Committee Hearing Transcript Compiler
Sequentially indexes all 89th Legislature committee hearings:
  1. Ensures 89R committee videos are synced in SQLite.
  2. Optionally scans already-captioned House WebVTT hearings first (fast, zero GPU).
  3. Transcribes uncaptioned 89R hearings one at a time via Speaches (LOCAL_STT_URL),
     prioritizing spring 2025 Regular Session hearings from shortest to longest.
  4. Fully resumable: automatically skips any video with captions_indexed_at already set.

Usage (on homelab1):
  python3 scripts/overnight_89r_transcribe.py \
    --api-base http://127.0.0.1:3089 \
    --db-path /home/thechiggerbug/home-lab/services/texas-legislature/data/capitol_ledger.db \
    --container texas-legislature
"""

import argparse
import datetime
import json
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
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


def query_unindexed_89r_videos(db_path: str, chamber: str = "ALL") -> list[dict]:
    uri = f"file:{urllib.parse.quote(db_path)}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    try:
        where = ["legislature_num = 89", "captions_indexed_at IS NULL"]
        params: list[str] = []
        if chamber in ("House", "Senate"):
            where.append("chamber = ?")
            params.append(chamber)

        sql = f"""
            SELECT id, chamber, committee_name, hearing_date, start_time, part_label,
                   duration, has_captions
            FROM committee_videos
            WHERE {' AND '.join(where)}
            ORDER BY
              CASE WHEN hearing_date BETWEEN '2025-01-01' AND '2025-06-30' THEN 0 ELSE 1 END ASC,
              CASE WHEN duration IS NOT NULL AND duration != '' THEN duration ELSE '99:99:99' END ASC,
              hearing_date ASC,
              id ASC
        """
        rows = conn.execute(sql, params).fetchall()
        return [dict(r) for r in rows]
    finally:
        conn.close()


def scan_captioned_house_videos(video_ids: list[str], container: str | None) -> None:
    if not video_ids:
        return
    if not container:
        log(f"Skipping {len(video_ids)} already-captioned House videos (no --container specified for WebVTT scan).")
        return

    log(f"Scanning {len(video_ids)} official House WebVTT captioned videos first (zero GPU)...")
    js = (
        "import('./src/server/committeeVideos.ts').then(async ({ scanHouseVideoCaptions }) => {"
        "  const ids = JSON.parse(process.argv[1]);"
        "  let ok = 0, mentions = 0;"
        "  for (const id of ids) {"
        "    try {"
        "      const r = await scanHouseVideoCaptions(id);"
        "      ok++; mentions += r.mentionsFound;"
        "      console.log('VTT', id, 'mentions=' + r.mentionsFound);"
        "    } catch (e) {"
        "      console.error('VTT_ERR', id, e.message || e);"
        "    }"
        "  }"
        "  console.log('VTT_DONE', ok, 'mentions=' + mentions);"
        "});"
    )
    try:
        proc = subprocess.run(
            ["docker", "exec", container, "node", "-e", js, json.dumps(video_ids)],
            capture_output=True,
            text=True,
            timeout=900,
        )
        for line in (proc.stdout or "").splitlines()[-10:]:
            log(f"  {line}")
        if proc.returncode != 0 and proc.stderr:
            log(f"WARN: VTT scan exited {proc.returncode}: {proc.stderr.strip()[:300]}")
    except Exception as exc:
        log(f"WARN: Captioned House WebVTT pre-scan failed ({exc}); continuing to STT queue.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Overnight 89R Committee Hearing Transcript Compiler")
    parser.add_argument("--api-base", default="http://127.0.0.1:3089", help="Server base URL")
    parser.add_argument("--db-path", required=True, help="Path to capitol_ledger.db")
    parser.add_argument("--container", default="", help="Optional Docker container name for WebVTT pre-scan")
    parser.add_argument("--chamber", default="ALL", choices=["ALL", "House", "Senate"], help="Chamber filter")
    parser.add_argument("--poll-seconds", type=int, default=15, help="Poll interval seconds (default: 15)")
    parser.add_argument("--max-hours", type=float, default=0.0, help="Stop launching new jobs after N hours (0 = unlimited)")
    parser.add_argument("--limit", type=int, default=0, help="Max videos to transcribe in this run (0 = unlimited)")
    args = parser.parse_args()

    base = args.api_base.rstrip("/")
    deadline = (time.time() + args.max_hours * 3600.0) if args.max_hours > 0 else None

    # 1. Verify STT backend is configured
    try:
        stt = api_json(f"{base}/api/committee-videos/stt-status")
    except Exception as exc:
        log(f"ERROR: Could not reach {base}/api/committee-videos/stt-status: {exc}")
        return 1

    if not stt.get("configured"):
        log("ERROR: LOCAL_STT_URL is not configured on the target server.")
        return 1
    log(f"STT ready: model={stt.get('model')} activeJobs={len(stt.get('activeJobs') or [])}")

    # 2. Ensure 89R committee videos are synced
    try:
        sync_res = api_json(
            f"{base}/api/tlo/sync-videos",
            method="POST",
            payload={"session": "89R", "force": False},
            timeout=60,
        )
        log(f"89R video sync check: {sync_res}")
    except Exception as exc:
        log(f"WARN: 89R video sync check failed ({exc}); proceeding with already-indexed videos.")

    # 3. Query unindexed 89R videos
    videos = query_unindexed_89r_videos(args.db_path, chamber=args.chamber)
    captioned = [v for v in videos if v["has_captions"] == 1]
    uncaptioned = [v for v in videos if v["has_captions"] != 1]
    log(f"Found {len(videos)} unindexed 89R videos: {len(captioned)} House WebVTT + {len(uncaptioned)} uncaptioned (STT queue)")

    if captioned and args.container:
        scan_captioned_house_videos([v["id"] for v in captioned], args.container)

    if args.limit > 0:
        uncaptioned = uncaptioned[: args.limit]

    completed = 0
    failed = 0
    total_mentions = 0
    run_start = time.time()

    for idx, v in enumerate(uncaptioned, start=1):
        if deadline and time.time() >= deadline:
            log(f"Reached --max-hours ({args.max_hours}h) limit after {completed} completed, {failed} failed. Stopping cleanly.")
            break

        vid = v["id"]
        label = f"{v['hearing_date']} {v['chamber']} {v['committee_name']} ({v['duration'] or 'unknown dur'})"
        log(f"[{idx}/{len(uncaptioned)}] Starting {vid}: {label}")
        t0 = time.time()

        try:
            start_res = api_json(
                f"{base}/api/committee-videos/{urllib.parse.quote(vid)}/transcribe",
                method="POST",
                timeout=30,
            )
            if start_res.get("alreadyIndexed"):
                log(f"  Already indexed, skipping.")
                continue
        except Exception as exc:
            failed += 1
            log(f"  ERROR starting {vid}: {exc}")
            time.sleep(5)
            continue

        # Poll until terminal state
        last_phase = ""
        while True:
            time.sleep(args.poll_seconds)
            try:
                st = api_json(
                    f"{base}/api/committee-videos/{urllib.parse.quote(vid)}/transcribe-status",
                    timeout=30,
                )
            except Exception as exc:
                log(f"  WARN: status poll failed ({exc}); retrying...")
                continue

            job = st.get("job") or {}
            status = job.get("status", "unknown")
            phase = job.get("phase", "")
            if phase != last_phase:
                log(f"  {vid} [{status}] {phase}")
                last_phase = phase

            if status == "completed":
                elapsed = int(time.time() - t0)
                mentions = int(job.get("mentionsFound", 0))
                completed += 1
                total_mentions += mentions
                log(
                    f"  DONE {vid} in {elapsed}s | mentions={mentions} | "
                    f"totals: completed={completed} failed={failed} totalMentions={total_mentions}"
                )
                break
            if status in ("error", "cancelled"):
                elapsed = int(time.time() - t0)
                failed += 1
                log(f"  FAILED {vid} after {elapsed}s: {job.get('error') or status}")
                break

        time.sleep(3)

    total_elapsed_min = (time.time() - run_start) / 60.0
    log(
        f"Overnight 89R transcription pass finished in {total_elapsed_min:.1f} min: "
        f"completed={completed}, failed={failed}, totalMentions={total_mentions}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
