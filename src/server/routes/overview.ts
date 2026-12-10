import { Router } from 'express';
import { buildSafeFtsQuery, db, getDbMutationVersion, isProceduralCommittee } from '../db.ts';
import type { Chamber, KeywordTrendSeries } from '../../types.ts';
import { BILL_LIST_COLUMNS, extractBillTokens, mapBillRow, type RawBillRow } from './shared.ts';

export const overviewRouter = Router();

overviewRouter.get('/health', (_req, res) => {
  try {
    db.prepare('SELECT 1 AS ok').get();
    res.json({ ok: true, status: 'healthy', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({
      ok: false,
      status: 'unhealthy',
      error: err instanceof Error ? err.message : 'Database check failed',
    });
  }
});

const OVERVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
const overviewCache = new Map<string, { version: number; expiresAt: number; payload: Record<string, unknown> }>();

// 1. Overview, Influential Legislation & Multi-Session Keyword Trends
overviewRouter.get('/overview', (req, res) => {
  const sessionFilter = String(req.query.session ?? '').trim();
  const cacheKey = sessionFilter || '__ALL__';
  const currentVersion = getDbMutationVersion();
  const nowMs = Date.now();
  const cached = overviewCache.get(cacheKey);
  if (cached && cached.version === currentVersion && cached.expiresAt > nowMs) {
    return res.json(cached.payload);
  }

  const totals = {
    bills: (db.prepare(`SELECT COUNT(*) AS c FROM bills`).get() as { c: number }).c,
    amendments: (db.prepare(`SELECT COUNT(*) AS c FROM amendments`).get() as { c: number }).c,
    politicians: (db.prepare(`SELECT COUNT(*) AS c FROM politicians`).get() as { c: number }).c,
    contributionsTotal: (db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM contributions`).get() as { s: number }).s,
    unreadAlerts: (db.prepare(`SELECT COUNT(*) AS c FROM alert_events WHERE is_read = 0`).get() as { c: number }).c,
    linksCount: (db.prepare(`SELECT COUNT(*) AS c FROM bill_links`).get() as { c: number }).c,
    rulesCount: (db.prepare(`SELECT COUNT(*) AS c FROM agency_rules`).get() as { c: number }).c,
    fiscalNotesParsed: (
      db.prepare(`SELECT COUNT(*) AS c FROM bills WHERE fiscal_status IS NOT NULL AND fiscal_status != ''`).get() as {
        c: number;
      }
    ).c,
    platformsCount: (db.prepare(`SELECT COUNT(*) AS c FROM party_platforms`).get() as { c: number }).c,
    planksCount: (db.prepare(`SELECT COUNT(*) AS c FROM platform_planks`).get() as { c: number }).c,
  };

  const sessions = db
    .prepare(`SELECT code, label, years, bill_count AS billCount, synced_at AS syncedAt FROM sessions ORDER BY code DESC`)
    .all() as Array<{ code: string; label: string; years: string; billCount: number; syncedAt: string | null }>;

  const influentialRows = db
    .prepare(
      `SELECT ${BILL_LIST_COLUMNS}
       FROM bills b
       ${sessionFilter ? 'WHERE b.session = ?' : ''}
       ORDER BY b.influence_score DESC, b.amendment_count DESC
       LIMIT 6`
    )
    .all(...(sessionFilter ? [sessionFilter] : [])) as RawBillRow[];

  const trendQueries = [
    { keyword: 'School Finance & Vouchers', query: '"basic allotment" OR "Education Freedom" OR voucher OR teacher' },
    { keyword: 'ERCOT Grid & Nuclear', query: 'ERCOT OR nuclear OR "Texas Energy Fund" OR dispatchable' },
    { keyword: 'Property Tax & Homestead', query: 'homestead OR appraisal OR compression' },
    { keyword: 'Water & Infrastructure', query: 'water OR desalination OR aquifer OR ambulance' },
    { keyword: 'AI Loads & Regulatory Reform', query: '"data center" OR regulatory OR "Administrative Code"' },
  ];

  const trackedSessions = ['87R', '88R', '89R', '891', '90R'];
  const keywordTrends: KeywordTrendSeries[] = trendQueries.map((tq) => {
    const fts = buildSafeFtsQuery(tq.query);
    const countsBySess = new Map<string, number>();
    let totalHits = 0;
    try {
      const grouped = db
        .prepare(
          `SELECT b.session, COUNT(*) AS c
           FROM bills_fts
           JOIN bills b ON b.id = bills_fts.bill_id
           WHERE bills_fts MATCH ? AND b.session IN ('87R', '88R', '89R', '891', '90R')
           GROUP BY b.session`
        )
        .all(fts) as Array<{ session: string; c: number }>;
      for (const g of grouped) {
        countsBySess.set(g.session, g.c);
        totalHits += g.c;
      }
    } catch {
      // ignore invalid FTS expression
    }
    const bySession = trackedSessions.map((sess) => ({
      session: sess,
      count: countsBySess.get(sess) ?? 0,
    }));
    const recentCount = bySession[bySession.length - 1].count + bySession[bySession.length - 3].count;
    return {
      keyword: tq.keyword,
      query: tq.query,
      totalHits,
      changeLabel: recentCount > 1 ? 'Rising into 90th' : 'Sustained Topic',
      bySession,
    };
  });

  // Committee throughput / bottlenecks
  const committeeMap = new Map<string, { name: string; chamber: Chamber; referred: number; reported: number }>();
  const allBills = db
    .prepare(
      `SELECT committees_json FROM bills
       WHERE committees_json != '[]' ${sessionFilter ? 'AND session = ?' : ''}`
    )
    .all(...(sessionFilter ? [sessionFilter] : [])) as Array<{ committees_json: string }>;

  for (const row of allBills) {
    const comms = JSON.parse(row.committees_json || '[]') as Array<{
      name: string;
      chamber: Chamber;
      status: string;
    }>;
    for (const c of comms) {
      if (isProceduralCommittee(c.name)) continue;
      const key = `${c.chamber}-${c.name}`;
      const cur = committeeMap.get(key) ?? { name: c.name, chamber: c.chamber, referred: 0, reported: 0 };
      cur.referred++;
      if (c.status.toLowerCase().includes('out of committee')) cur.reported++;
      committeeMap.set(key, cur);
    }
  }

  const committeeBottlenecks = Array.from(committeeMap.values())
    .sort((a, b) => b.referred - a.referred)
    .slice(0, 6)
    .map((c) => ({
      name: c.name,
      chamber: c.chamber,
      referredCount: c.referred,
      reportedCount: c.reported,
      passageRate: c.referred > 0 ? Math.round((c.reported / c.referred) * 100) : 0,
    }));

  // Deterministic top keyword index (excluding TLO boilerplate summary)
  const tokenFreq = new Map<string, number>();
  const billTexts = db
    .prepare(
      `SELECT title, subjects_json, statute_codes
       FROM bills
       ${sessionFilter ? 'WHERE session = ?' : ''}
       ORDER BY influence_score DESC
       LIMIT 6000`
    )
    .all(...(sessionFilter ? [sessionFilter] : [])) as Array<{
    title: string;
    subjects_json: string;
    statute_codes: string;
  }>;
  for (const b of billTexts) {
    for (const tok of extractBillTokens({ ...b, summary: '' })) {
      tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
    }
  }
  const topKeywords = Array.from(tokenFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([term, billCount]) => ({ term, billCount }));

  const payload = {
    totals,
    sessions,
    influentialBills: influentialRows.map(mapBillRow),
    keywordTrends,
    committeeBottlenecks,
    topKeywords,
  };

  overviewCache.set(cacheKey, {
    version: currentVersion,
    expiresAt: nowMs + OVERVIEW_CACHE_TTL_MS,
    payload,
  });

  res.json(payload);
});

