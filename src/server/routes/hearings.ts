import { Router } from 'express';
import { db, parseExactFtsQuery } from '../db.ts';
import { canonicalizeBillNumber, getCommitteeVideoCoverage } from '../committeeVideos.ts';
import type { Chamber } from '../../types.ts';

export const hearingsRouter = Router();

interface TranscriptCue {
  startSec: number;
  text: string;
}

function formatTimestamp(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function extractQueryTerms(q: string): string[] {
  const terms: string[] = [];
  const quoted = Array.from(q.matchAll(/"([^"]+)"/g)).map((m) => m[1].trim()).filter(Boolean);
  terms.push(...quoted);
  const remainder = q.replace(/"[^"]+"/g, ' ');
  for (const tok of remainder.split(/\s+/)) {
    const clean = tok.replace(/[*()]/g, '').trim();
    if (!clean || clean.length < 2) continue;
    if (/^(?:AND|OR|NOT)$/i.test(clean)) continue;
    terms.push(clean);
  }
  return Array.from(new Set(terms.map((t) => t.toLowerCase())));
}

function findMatchingCues(cuesJson: string, query: string, maxHits = 4): Array<{
  startSec: number;
  timestampLabel: string;
  text: string;
}> {
  if (!query.trim()) return [];
  let cues: TranscriptCue[] = [];
  try {
    cues = JSON.parse(cuesJson || '[]') as TranscriptCue[];
  } catch {
    return [];
  }
  if (!Array.isArray(cues) || cues.length === 0) return [];

  const terms = extractQueryTerms(query);
  if (terms.length === 0) return [];

  const hits: Array<{ startSec: number; timestampLabel: string; text: string }> = [];
  let lastHitSec = -999;

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    const lower = (c.text || '').toLowerCase();
    const matched = terms.some((t) => lower.includes(t));
    if (!matched) continue;
    // Spread hits at least 20 seconds apart so we show distinct moments
    if (c.startSec - lastHitSec < 20) continue;
    lastHitSec = c.startSec;

    // Include slight surrounding context from adjacent cue if cue is short
    const prev = i > 0 ? cues[i - 1].text : '';
    const next = i + 1 < cues.length ? cues[i + 1].text : '';
    const combined =
      c.text.length < 70 ? [prev, c.text, next].filter(Boolean).join(' ').slice(0, 260) : c.text.slice(0, 260);

    hits.push({
      startSec: Math.floor(c.startSec),
      timestampLabel: formatTimestamp(c.startSec),
      text: combined,
    });
    if (hits.length >= maxHits) break;
  }

  return hits;
}

function loadMentionedBillsForVideo(
  videoId: string,
  session: string
): Array<{
  billNumber: string;
  billId: string | null;
  firstTimestampSec: number;
  timestampLabel: string;
  mentionCount: number;
}> {
  const rows = db
    .prepare(
      `SELECT bill_number AS billNumber, first_timestamp_sec AS firstTimestampSec, mention_count AS mentionCount
       FROM committee_video_mentions
       WHERE video_id = ?
       ORDER BY first_timestamp_sec ASC`
    )
    .all(videoId) as Array<{
    billNumber: string;
    firstTimestampSec: number;
    mentionCount: number;
  }>;

  const findBillStmt = db.prepare(`SELECT id FROM bills WHERE id = ? LIMIT 1`);
  return rows.map((r) => {
    const compact = r.billNumber.replace(/\s+/g, '');
    const candidateId = session ? `${session}-${compact}` : '';
    const found = candidateId ? (findBillStmt.get(candidateId) as { id: string } | undefined) : undefined;
    return {
      billNumber: r.billNumber,
      billId: found?.id ?? null,
      firstTimestampSec: r.firstTimestampSec,
      timestampLabel: formatTimestamp(r.firstTimestampSec),
      mentionCount: r.mentionCount,
    };
  });
}

// 1. Full-Text Search & Browse across Saved Hearing Transcripts
hearingsRouter.get('/hearings/search', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const chamber = String(req.query.chamber ?? '').trim();
  const session = String(req.query.session ?? '').trim().toUpperCase();
  const committee = String(req.query.committee ?? '').trim();
  const bill = String(req.query.bill ?? '').trim();
  const parsedLimit = Number(req.query.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 100) : 40;

  const where: string[] = [];
  const params: Array<string | number> = [];

  if (chamber === 'House' || chamber === 'Senate') {
    where.push('v.chamber = ?');
    params.push(chamber);
  }
  if (session) {
    const legMatch = session.match(/^(\d+)/);
    if (legMatch) {
      where.push('(v.session = ? OR v.legislature_num = ?)');
      params.push(session, parseInt(legMatch[1], 10));
    } else {
      where.push('v.session = ?');
      params.push(session);
    }
  }
  if (committee) {
    where.push('LOWER(v.committee_name) LIKE ?');
    params.push(`%${committee.toLowerCase()}%`);
  }
  if (bill) {
    const canon = canonicalizeBillNumber(bill);
    where.push(
      `EXISTS (SELECT 1 FROM committee_video_mentions m WHERE m.video_id = v.id AND m.bill_number = ?)`
    );
    params.push(canon);
  }

  interface RawHearingRow {
    video_id: string;
    chamber: Chamber;
    committee_name: string;
    hearing_date: string;
    session: string;
    start_time: string;
    part_label: string;
    duration: string;
    room: string;
    is_audio_only: number;
    captions_source: string | null;
    video_url: string;
    cue_count: number;
    full_text: string;
    cues_json: string;
    model: string;
    created_at: string;
    snippet?: string;
  }

  let rows: RawHearingRow[] = [];

  if (q) {
    const parsed = parseExactFtsQuery(q);
    if (parsed.ftsQuery) {
      try {
        const sql = `
          SELECT t.video_id, v.chamber, v.committee_name, v.hearing_date, v.session,
                 v.start_time, v.part_label, v.duration, v.room, v.is_audio_only,
                 v.captions_source, v.video_url, t.cue_count, t.full_text, t.cues_json,
                 t.model, t.created_at,
                 snippet(hearing_transcripts_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 24) AS snippet
          FROM hearing_transcripts_fts f
          JOIN committee_video_transcripts t ON t.video_id = f.video_id
          JOIN committee_videos v ON v.id = t.video_id
          WHERE hearing_transcripts_fts MATCH ?
          ${where.length ? 'AND ' + where.join(' AND ') : ''}
          ORDER BY bm25(hearing_transcripts_fts) ASC, v.hearing_date DESC
          LIMIT ?
        `;
        const candidates = db.prepare(sql).all(parsed.ftsQuery, ...params, parsed.needsPostFilter ? limit * 3 : limit) as RawHearingRow[];
        rows = parsed.needsPostFilter
          ? candidates
              .filter((r) => parsed.matchesText(`${r.committee_name} ${r.full_text}`))
              .slice(0, limit)
          : candidates;
      } catch {
        // Fallback to LIKE
        const likeWhere = [...where, '(t.full_text LIKE ? OR v.committee_name LIKE ?)'];
        rows = db
          .prepare(
            `SELECT t.video_id, v.chamber, v.committee_name, v.hearing_date, v.session,
                    v.start_time, v.part_label, v.duration, v.room, v.is_audio_only,
                    v.captions_source, v.video_url, t.cue_count, t.full_text, t.cues_json,
                    t.model, t.created_at
             FROM committee_video_transcripts t
             JOIN committee_videos v ON v.id = t.video_id
             WHERE ${likeWhere.join(' AND ')}
             ORDER BY v.hearing_date DESC
             LIMIT ?`
          )
          .all(...params, `%${q}%`, `%${q}%`, limit) as RawHearingRow[];
      }
    }
  } else {
    rows = db
      .prepare(
        `SELECT t.video_id, v.chamber, v.committee_name, v.hearing_date, v.session,
                v.start_time, v.part_label, v.duration, v.room, v.is_audio_only,
                v.captions_source, v.video_url, t.cue_count, t.full_text, t.cues_json,
                t.model, t.created_at
         FROM committee_video_transcripts t
         JOIN committee_videos v ON v.id = t.video_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY v.hearing_date DESC, v.id DESC
         LIMIT ?`
      )
      .all(...params, limit) as RawHearingRow[];
  }

  const coverage = getCommitteeVideoCoverage();
  const results = rows.map((r) => ({
    videoId: r.video_id,
    chamber: r.chamber,
    committeeName: r.committee_name,
    hearingDate: r.hearing_date,
    session: r.session,
    startTime: r.start_time,
    partLabel: r.part_label,
    duration: r.duration,
    room: r.room,
    isAudioOnly: r.is_audio_only === 1,
    captionsSource: r.captions_source,
    videoUrl: r.video_url,
    cueCount: r.cue_count,
    wordCount: r.full_text ? r.full_text.split(/\s+/).length : 0,
    model: r.model,
    createdAt: r.created_at,
    snippet: r.snippet || (r.full_text ? `${r.full_text.slice(0, 220)}…` : ''),
    matchedCues: q ? findMatchingCues(r.cues_json, q, 4) : [],
    mentionedBills: loadMentionedBillsForVideo(r.video_id, r.session),
  }));

  res.json({
    results,
    coverage,
  });
});

// 2. Full Timestamped Transcript Reader for a Single Hearing
hearingsRouter.get('/hearings/:videoId/transcript', (req, res) => {
  const videoId = String(req.params.videoId || '').trim();
  const row = db
    .prepare(
      `SELECT t.video_id, v.chamber, v.committee_name, v.hearing_date, v.session,
              v.start_time, v.part_label, v.duration, v.room, v.is_audio_only,
              v.captions_source, v.video_url, t.cue_count, t.full_text, t.cues_json,
              t.model, t.created_at
       FROM committee_video_transcripts t
       JOIN committee_videos v ON v.id = t.video_id
       WHERE t.video_id = ?`
    )
    .get(videoId) as
    | {
        video_id: string;
        chamber: Chamber;
        committee_name: string;
        hearing_date: string;
        session: string;
        start_time: string;
        part_label: string;
        duration: string;
        room: string;
        is_audio_only: number;
        captions_source: string | null;
        video_url: string;
        cue_count: number;
        full_text: string;
        cues_json: string;
        model: string;
        created_at: string;
      }
    | undefined;

  if (!row) {
    return res.status(404).json({ error: 'Transcript not found for this committee video.' });
  }

  let cues: TranscriptCue[] = [];
  try {
    cues = JSON.parse(row.cues_json || '[]') as TranscriptCue[];
  } catch {
    cues = [];
  }

  res.json({
    videoId: row.video_id,
    chamber: row.chamber,
    committeeName: row.committee_name,
    hearingDate: row.hearing_date,
    session: row.session,
    startTime: row.start_time,
    partLabel: row.part_label,
    duration: row.duration,
    room: row.room,
    isAudioOnly: row.is_audio_only === 1,
    captionsSource: row.captions_source,
    videoUrl: row.video_url,
    cueCount: row.cue_count,
    model: row.model,
    createdAt: row.created_at,
    mentionedBills: loadMentionedBillsForVideo(row.video_id, row.session),
    cues: cues.map((c) => ({
      startSec: Math.floor(c.startSec),
      timestampLabel: formatTimestamp(c.startSec),
      text: c.text,
    })),
  });
});
