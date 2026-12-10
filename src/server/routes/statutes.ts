import { Router } from 'express';
import { buildSafeFtsQuery, db } from '../db.ts';
import { computeLineDiff } from '../diff.ts';
import {
  backfillAllBillStatuteCodes,
  fetchStatuteSnapshotByDate,
  syncTexasCodeFromTloFtp,
} from '../statutes.ts';

export const statutesRouter = Router();

statutesRouter.post('/statutes/backfill-codes', (_req, res) => {
  const updated = backfillAllBillStatuteCodes();
  res.json({ ok: true, updated });
});

// 12. Texas Legal Code & Historical Statutes (TLO /pub/statutes + StatutesByDate since 2004)
statutesRouter.get('/statutes/codes', (_req, res) => {
  const codes = db
    .prepare(
      `SELECT c.code, c.zip_code AS zipCode, c.code_id AS codeId, c.name,
              c.chapter_count AS chapterCount,
              (SELECT COUNT(*) FROM statute_sections s WHERE s.code = c.code) AS sectionCount,
              c.synced_at AS syncedAt
       FROM statutes_codes c
       ORDER BY sectionCount DESC, c.name ASC`
    )
    .all();
  res.json({ codes });
});

statutesRouter.post('/statutes/sync', async (req, res) => {
  const { code, chapterLimit } = req.body ?? {};
  if (!code) {
    return res.status(400).json({ error: 'Texas statute code (e.g., PE, ED, TX, CN) is required' });
  }
  try {
    const result = await syncTexasCodeFromTloFtp(
      String(code),
      chapterLimit ? Number(chapterLimit) : undefined
    );
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Texas statutes FTP sync failed',
    });
  }
});

statutesRouter.get('/statutes', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const code = String(req.query.code ?? '').trim().toUpperCase();
  const session = String(req.query.session ?? '').trim().toLowerCase();
  const ftsQuery = buildSafeFtsQuery(q);

  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (code) {
    conditions.push('s.code = ?');
    params.push(code);
  }
  if (session) {
    conditions.push('LOWER(s.sessions_amended_json) LIKE ?');
    params.push(`%${session}%`);
  }

  let rows: Array<{
    id: string;
    code: string;
    codeName: string;
    chapter: string;
    chapterTitle: string;
    sectionNumber: string;
    sectionTitle: string;
    actsHistory: string;
    sessionsAmendedJson: string;
    lastAmendedSession: string;
    source: string;
    snippet?: string;
  }> = [];

  if (ftsQuery) {
    const whereClause = conditions.length ? `AND ${conditions.join(' AND ')}` : '';
    try {
      rows = db
        .prepare(
          `SELECT s.id, s.code, s.code_name AS codeName, s.chapter, s.chapter_title AS chapterTitle,
                  s.section_number AS sectionNumber, s.section_title AS sectionTitle,
                  s.acts_history AS actsHistory, s.sessions_amended_json AS sessionsAmendedJson,
                  s.last_amended_session AS lastAmendedSession, s.source,
                  snippet(statutes_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 18) AS snippet
           FROM statutes_fts
           JOIN statute_sections s ON s.rowid = statutes_fts.rowid
           WHERE statutes_fts MATCH ?
           ${whereClause}
           ORDER BY rank
           LIMIT 100`
        )
        .all(ftsQuery, ...params) as typeof rows;
    } catch {
      rows = [];
    }
  } else {
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    rows = db
      .prepare(
        `SELECT s.id, s.code, s.code_name AS codeName, s.chapter, s.chapter_title AS chapterTitle,
                s.section_number AS sectionNumber, s.section_title AS sectionTitle,
                s.acts_history AS actsHistory, s.sessions_amended_json AS sessionsAmendedJson,
                s.last_amended_session AS lastAmendedSession, s.source
         FROM statute_sections s
         ${whereClause}
         ORDER BY s.code ASC, CAST(s.chapter AS INTEGER) ASC, s.section_number ASC
         LIMIT 120`
      )
      .all(...params) as typeof rows;
  }

  res.json({
    sections: rows.map((r) => ({
      id: r.id,
      code: r.code,
      codeName: r.codeName,
      chapter: r.chapter,
      chapterTitle: r.chapterTitle,
      sectionNumber: r.sectionNumber,
      sectionTitle: r.sectionTitle,
      actsHistory: r.actsHistory,
      sessionsAmended: JSON.parse(r.sessionsAmendedJson || '[]'),
      lastAmendedSession: r.lastAmendedSession,
      source: r.source,
      snippet: r.snippet,
    })),
  });
});

statutesRouter.get('/statutes/:id', (req, res) => {
  const row = db
    .prepare(
      `SELECT id, code, code_name AS codeName, chapter, chapter_title AS chapterTitle,
              section_number AS sectionNumber, section_title AS sectionTitle,
              full_text AS fullText, acts_history AS actsHistory,
              sessions_amended_json AS sessionsAmendedJson,
              last_amended_session AS lastAmendedSession, source
       FROM statute_sections WHERE id = ?`
    )
    .get(req.params.id) as
    | {
        id: string;
        code: string;
        codeName: string;
        chapter: string;
        chapterTitle: string;
        sectionNumber: string;
        sectionTitle: string;
        fullText: string;
        actsHistory: string;
        sessionsAmendedJson: string;
        lastAmendedSession: string;
        source: string;
      }
    | undefined;

  if (!row) return res.status(404).json({ error: 'Statute section not found' });

  const snapshots = db
    .prepare(
      `SELECT id, section_id AS sectionId, code, section_number AS sectionNumber,
              snapshot_date AS snapshotDate, header_text AS headerText,
              full_text AS fullText, acts_history AS actsHistory,
              source, fetched_at AS fetchedAt
       FROM statute_snapshots
       WHERE section_id = ?
       ORDER BY snapshot_date ASC`
    )
    .all(row.id);

  // Find indexed bills touching this code/chapter/section
  const relatedBills = db
    .prepare(
      `SELECT id, session, bill_number AS billNumber, title, stage
       FROM bills
       WHERE full_text LIKE ? OR statute_codes LIKE ? OR full_text LIKE ?
       ORDER BY influence_score DESC
       LIMIT 12`
    )
    .all(
      `%${row.sectionNumber}%`,
      `%${row.codeName}%`,
      `%Chapter ${row.chapter}, ${row.codeName}%`
    );

  res.json({
    id: row.id,
    code: row.code,
    codeName: row.codeName,
    chapter: row.chapter,
    chapterTitle: row.chapterTitle,
    sectionNumber: row.sectionNumber,
    sectionTitle: row.sectionTitle,
    fullText: row.fullText,
    actsHistory: row.actsHistory,
    sessionsAmended: JSON.parse(row.sessionsAmendedJson || '[]'),
    lastAmendedSession: row.lastAmendedSession,
    source: row.source,
    snapshots,
    relatedBills,
  });
});

statutesRouter.post('/statutes/:id/snapshot', async (req, res) => {
  const sec = db
    .prepare(`SELECT id, code, section_number AS sectionNumber FROM statute_sections WHERE id = ?`)
    .get(req.params.id) as { id: string; code: string; sectionNumber: string } | undefined;

  if (!sec) return res.status(404).json({ error: 'Statute section not found' });

  const snapshotDate = String(req.body?.snapshotDate ?? '').trim();
  if (!snapshotDate) {
    return res.status(400).json({ error: 'snapshotDate (YYYY-MM-DD, >= 2004-01-01) is required' });
  }

  try {
    const snap = await fetchStatuteSnapshotByDate(sec.code, sec.sectionNumber, snapshotDate);
    res.status(201).json({ snapshot: snap });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Could not fetch historical snapshot',
    });
  }
});

statutesRouter.get('/statutes/:id/diff', (req, res) => {
  const fromId = String(req.query.from ?? '').trim();
  const toId = String(req.query.to ?? '').trim();

  const sec = db
    .prepare(`SELECT id, section_number AS sectionNumber, full_text AS fullText FROM statute_sections WHERE id = ?`)
    .get(req.params.id) as { id: string; sectionNumber: string; fullText: string } | undefined;

  if (!sec) return res.status(404).json({ error: 'Statute section not found' });

  const resolveText = (snapId: string): { label: string; text: string } | null => {
    if (snapId === 'current') {
      return { label: 'Current Codified Text', text: sec.fullText };
    }
    const snap = db
      .prepare(`SELECT snapshot_date, full_text FROM statute_snapshots WHERE id = ? AND section_id = ?`)
      .get(snapId, sec.id) as { snapshot_date: string; full_text: string } | undefined;
    if (!snap) return null;
    return { label: `As of ${snap.snapshot_date}`, text: snap.full_text };
  };

  const fromVer = resolveText(fromId);
  const toVer = resolveText(toId);
  if (!fromVer || !toVer) {
    return res.status(404).json({ error: 'Historical snapshot not found' });
  }

  const diff = computeLineDiff(fromVer.text, toVer.text);
  res.json({
    fromLabel: fromVer.label,
    toLabel: toVer.label,
    ...diff,
  });
});

