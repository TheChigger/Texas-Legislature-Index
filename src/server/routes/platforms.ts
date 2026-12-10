import { Router } from 'express';
import { buildSafeFtsQuery, db } from '../db.ts';
import {
  getPlatformsVocabOverview,
  ingestPlatformFromPdfUrl,
  ingestPlatformFromPlainText,
  isPlatformSyncInProgress,
  listPartyPlatforms,
  mapPlankRow,
  MARPOR_RILE_CODEBOOK,
  syncOfficial2026Platforms,
  TEXAS_DOMAIN_NAMES,
} from '../partyPlatforms.ts';
import type { PlatformParty, PlatformsOverviewResponse } from '../../types.ts';

export const platformsRouter = Router();

// ============================================================================
// PARTY PLATFORMS & POLITICAL TEXT SCALING (Wordscores, MARPOR RILE, Wordfish)
// ============================================================================

platformsRouter.get('/platforms', (_req, res) => {
  const platforms = listPartyPlatforms();
  const { vocabStats, topDemTerms, topRepTerms } = getPlatformsVocabOverview();
  const payload: PlatformsOverviewResponse = {
    platforms,
    vocabStats,
    topDemTerms,
    topRepTerms,
    syncInProgress: isPlatformSyncInProgress(),
    availableDomains: TEXAS_DOMAIN_NAMES,
    rileCategories: MARPOR_RILE_CODEBOOK.map((c) => ({
      code: c.code,
      label: c.label,
      direction: c.direction,
    })),
  };
  res.json(payload);
});

platformsRouter.post('/platforms/sync', async (_req, res) => {
  try {
    const result = await syncOfficial2026Platforms();
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(409).json({
      error: err instanceof Error ? err.message : 'Failed to sync 2026 party platform PDFs.',
    });
  }
});

platformsRouter.post('/platforms/import', async (req, res) => {
  const partyRaw = String(req.body?.party ?? '').trim();
  const yearNum = Number(req.body?.year);
  const title = String(req.body?.title ?? '').trim().slice(0, 180);
  const sourceUrl = String(req.body?.sourceUrl ?? '').trim();
  const rawText = String(req.body?.rawText ?? '').trim();

  const allowedParties: PlatformParty[] = ['Democratic', 'Republican', 'Other'];
  if (!allowedParties.includes(partyRaw as PlatformParty)) {
    return res.status(400).json({ error: 'party must be Democratic, Republican, or Other.' });
  }
  if (!Number.isInteger(yearNum) || yearNum < 1950 || yearNum > 2050) {
    return res.status(400).json({ error: 'year must be a valid 4-digit year (1950–2050).' });
  }
  if (!title || title.length < 4) {
    return res.status(400).json({ error: 'title is required (at least 4 characters).' });
  }
  if (!sourceUrl && rawText.length < 200) {
    return res
      .status(400)
      .json({ error: 'Provide either an https:// PDF URL or at least 200 characters of platform text.' });
  }

  const slugParty = partyRaw.toLowerCase().slice(0, 3);
  const id = `platform-${slugParty}-${yearNum}-${Date.now().toString(36).slice(-4)}`;

  try {
    let saved: { id: string; plankCount: number; wordCount: number; rileScore: number };
    if (sourceUrl && !rawText) {
      saved = await ingestPlatformFromPdfUrl({
        id,
        party: partyRaw as PlatformParty,
        year: yearNum,
        title,
        sourceUrl,
      });
    } else {
      let safeLink = '';
      if (sourceUrl) {
        try {
          const u = new URL(sourceUrl);
          if (u.protocol === 'https:' || u.protocol === 'http:') safeLink = u.toString();
        } catch {
          return res.status(400).json({ error: 'sourceUrl must be a valid http(s) URL.' });
        }
      }
      saved = ingestPlatformFromPlainText({
        id,
        party: partyRaw as PlatformParty,
        year: yearNum,
        title,
        sourceUrl: safeLink,
        rawText,
      });
    }

    res.status(201).json({ ok: true, platform: saved });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Failed to import party platform.',
    });
  }
});

platformsRouter.delete('/platforms/:id', (req, res) => {
  const existing = db.prepare(`SELECT id FROM party_platforms WHERE id = ?`).get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Platform not found' });
  db.prepare(`DELETE FROM planks_fts WHERE platform_id = ?`).run(req.params.id);
  db.prepare(`DELETE FROM platform_planks WHERE platform_id = ?`).run(req.params.id);
  db.prepare(`DELETE FROM party_platforms WHERE id = ?`).run(req.params.id);
  res.json({ deleted: true });
});

platformsRouter.get('/platforms/planks', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const party = String(req.query.party ?? '').trim();
  const platformId = String(req.query.platformId ?? '').trim();
  const domain = String(req.query.domain ?? '').trim();
  const rileCode = String(req.query.rileCode ?? '').trim();
  const rileDirection = String(req.query.rileDirection ?? '').trim();
  const parsedLimit = Number(req.query.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 200) : 60;

  const conds: string[] = [];
  const params: Array<string | number> = [];

  if (party) {
    conds.push('p.party = ?');
    params.push(party);
  }
  if (platformId) {
    conds.push('p.platform_id = ?');
    params.push(platformId);
  }
  if (domain) {
    conds.push('p.texas_domain = ?');
    params.push(domain);
  }
  if (rileCode) {
    conds.push('p.rile_code = ?');
    params.push(rileCode);
  }
  if (rileDirection) {
    conds.push('p.rile_direction = ?');
    params.push(rileDirection);
  }

  type RawPlank = Parameters<typeof mapPlankRow>[0];
  let rows: RawPlank[] = [];
  let totalMatches = 0;

  if (q) {
    const safeFts = buildSafeFtsQuery(q);
    let usedFts = false;
    if (safeFts) {
      try {
        const whereSql = conds.length ? `AND ${conds.join(' AND ')}` : '';
        totalMatches = (
          db
            .prepare(
              `SELECT COUNT(*) AS c
               FROM planks_fts
               JOIN platform_planks p ON p.id = planks_fts.plank_id
               WHERE planks_fts MATCH ? ${whereSql}`
            )
            .get(safeFts, ...params) as { c: number }
        ).c;

        rows = db
          .prepare(
            `SELECT p.*
             FROM planks_fts
             JOIN platform_planks p ON p.id = planks_fts.plank_id
             WHERE planks_fts MATCH ? ${whereSql}
             ORDER BY bm25(planks_fts) ASC
             LIMIT ?`
          )
          .all(safeFts, ...params, limit) as RawPlank[];
        usedFts = true;
      } catch {
        usedFts = false;
      }
    }

    if (!usedFts) {
      const pat = `%${q}%`;
      const likeConds = [...conds, '(p.heading LIKE ? OR p.body LIKE ? OR p.chapter LIKE ?)'];
      const likeWhere = `WHERE ${likeConds.join(' AND ')}`;
      totalMatches = (
        db
          .prepare(`SELECT COUNT(*) AS c FROM platform_planks p ${likeWhere}`)
          .get(...params, pat, pat, pat) as { c: number }
      ).c;
      rows = db
        .prepare(
          `SELECT p.* FROM platform_planks p ${likeWhere} ORDER BY p.year DESC, p.sort_order ASC LIMIT ?`
        )
        .all(...params, pat, pat, pat, limit) as RawPlank[];
    }
  } else {
    const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    totalMatches = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM platform_planks p ${whereSql}`)
        .get(...params) as { c: number }
    ).c;
    rows = db
      .prepare(
        `SELECT p.* FROM platform_planks p ${whereSql} ORDER BY p.year DESC, p.party ASC, p.sort_order ASC LIMIT ?`
      )
      .all(...params, limit) as RawPlank[];
  }

  res.json({
    totalMatches,
    planks: rows.map(mapPlankRow),
  });
});
