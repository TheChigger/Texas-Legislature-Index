import { Router } from 'express';
import {
  buildSafeFtsQuery,
  canonicalizeBillLinkPair,
  db,
  evaluateAlertRules,
  normalizeIsoDate,
  parseExactFtsQuery,
  recomputeBillMetrics,
  refreshSessionCounts,
  syncAmendmentFts,
  syncBillFts,
  syncBillNormalizedRelations,
} from '../db.ts';
import { computeLineDiff } from '../diff.ts';
import { fetchAndStoreBillRedlineHtml } from '../tloFtp.ts';
import { resolveAndScanBillHearings, resolveBillHearingVideos } from '../committeeVideos.ts';
import { getHearingTranscriptionJob, isSttConfigured } from '../hearingTranscriber.ts';
import { getLocalLlmConfig, stripReasoningTags } from '../researchAgent.ts';
import { backfillAllBillFiscalImpacts, formatFiscalDollars } from '../fiscalParser.ts';
import type {
  BillDocument,
  BillRelatedRule,
  Chamber,
} from '../../types.ts';
import {
  BILL_LIST_COLUMNS,
  BILL_OUTCOME_SQL,
  computeKeywordOverlaps,
  mapBillRow,
  safeStr,
  type RawBillRow,
} from './shared.ts';

export const billsRouter = Router();

// 2. Full-Text Keyword Legislation Search & Filters
billsRouter.get('/bills', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const session = String(req.query.session ?? '').trim();
  const chamber = String(req.query.chamber ?? '').trim();
  const stage = String(req.query.stage ?? '').trim();
  const outcomeFilter = String(req.query.outcome ?? '').trim();
  const committee = String(req.query.committee ?? '').trim();
  const fiscalFilter = String(req.query.fiscal ?? '').trim();
  const sort = String(req.query.sort ?? 'influence').trim();
  const parsedLimit = Number(req.query.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.min(Math.floor(parsedLimit), 10000)
    : 100;

  const where: string[] = ["b.id IS NOT NULL AND typeof(b.id) = 'text' AND typeof(b.session) = 'text'"];
  const params: Array<string | number> = [];

  if (session) {
    where.push('b.session = ?');
    params.push(session);
  }
  if (chamber) {
    where.push('b.chamber = ?');
    params.push(chamber);
  }
  if (stage) {
    where.push('b.stage = ?');
    params.push(stage);
  }
  if (committee) {
    where.push('b.committees_json LIKE ?');
    params.push(`%${committee}%`);
  }
  if (fiscalFilter === 'significant') {
    where.push("b.fiscal_status = 'Significant Impact'");
  } else if (fiscalFilter === 'none') {
    where.push("b.fiscal_status = 'No Significant Impact'");
  } else if (fiscalFilter === 'parsed') {
    where.push("b.fiscal_status IS NOT NULL AND b.fiscal_status != ''");
  }

  const orderClause =
    sort === 'cost_desc'
      ? 'CASE WHEN b.biennial_gr_impact IS NOT NULL OR b.five_year_gr_impact IS NOT NULL OR b.five_year_all_funds_impact IS NOT NULL THEN 0 ELSE 1 END ASC, ABS(COALESCE(b.biennial_gr_impact, b.five_year_gr_impact, b.five_year_all_funds_impact, 0)) DESC, b.influence_score DESC'
      : sort === 'cost_asc'
        ? 'CASE WHEN b.biennial_gr_impact IS NOT NULL OR b.five_year_gr_impact IS NOT NULL OR b.five_year_all_funds_impact IS NOT NULL THEN 0 ELSE 1 END ASC, COALESCE(b.biennial_gr_impact, b.five_year_gr_impact, b.five_year_all_funds_impact, 0) DESC, b.influence_score DESC'
        : sort === 'amendments'
          ? 'b.amendment_count DESC, b.influence_score DESC'
          : sort === 'recent'
            ? 'b.last_action_date DESC, b.influence_score DESC'
            : sort === 'relevance' && q
              ? 'bm25(bills_fts) ASC, b.influence_score DESC'
              : 'b.influence_score DESC, b.amendment_count DESC';

  const runOutcomeSummarySql = (fromAndWhereSql: string, sqlParams: Array<string | number>) => {
    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN outcome = 'Passed' THEN 1 ELSE 0 END) AS passed,
           SUM(CASE WHEN outcome = 'Failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN outcome = 'Vetoed' THEN 1 ELSE 0 END) AS vetoed,
           SUM(CASE WHEN outcome = 'Active' THEN 1 ELSE 0 END) AS active
         FROM (
           SELECT ${BILL_OUTCOME_SQL} AS outcome
           ${fromAndWhereSql}
         )`
      )
      .get(...sqlParams) as {
      passed: number | null;
      failed: number | null;
      vetoed: number | null;
      active: number | null;
    };
    const passed = Number(counts?.passed ?? 0);
    const failed = Number(counts?.failed ?? 0);
    const vetoed = Number(counts?.vetoed ?? 0);
    const active = Number(counts?.active ?? 0);
    return {
      passed,
      failed,
      vetoed,
      active,
      totalPrevious: passed + failed + vetoed,
    };
  };

  if (q) {
    const parsed = parseExactFtsQuery(q);
    const safeFts = parsed.ftsQuery;
    if (safeFts) {
      try {
        const baseFromWhere = `
          FROM bills_fts
          JOIN bills b ON b.id = bills_fts.bill_id
          WHERE bills_fts MATCH ?
          ${where.length ? 'AND ' + where.join(' AND ') : ''}
        `;
        const baseParams: Array<string | number> = [safeFts, ...params];

        if (parsed.needsPostFilter) {
          // Post-verify quoted exact phrases & NOT exclusions against raw bill text so Porter stemming
          // ("confederate" vs "confederation") never leaks false positives or cancels NOT clauses.
          const candidateLimit = Math.max(limit * 4, 2500);
          const candidateRows = db
            .prepare(
              `SELECT ${BILL_LIST_COLUMNS},
                      b.full_text,
                      (${BILL_OUTCOME_SQL}) AS computed_outcome,
                      snippet(bills_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 20) AS snippet,
                      bm25(bills_fts) AS rank
               ${baseFromWhere}
               ORDER BY ${orderClause}
               LIMIT ?`
            )
            .all(...baseParams, candidateLimit) as Array<RawBillRow & { computed_outcome: string }>;

          const verified: Array<RawBillRow & { computed_outcome: string }> = [];
          let passed = 0;
          let failed = 0;
          let vetoed = 0;
          let active = 0;

          for (const row of candidateRows) {
            const haystack = `${row.bill_number} ${row.primary_author} ${row.title} ${row.summary} ${row.subjects_json} ${row.statute_codes} ${row.full_text ?? ''}`;
            if (!parsed.matchesText(haystack)) continue;
            if (row.computed_outcome === 'Passed') passed++;
            else if (row.computed_outcome === 'Failed') failed++;
            else if (row.computed_outcome === 'Vetoed') vetoed++;
            else active++;

            if (!outcomeFilter || row.computed_outcome === outcomeFilter) {
              verified.push(row);
            }
          }

          return res.json({
            bills: verified.slice(0, limit).map(mapBillRow),
            queryUsed: q,
            outcomeSummary: {
              passed,
              failed,
              vetoed,
              active,
              totalPrevious: passed + failed + vetoed,
            },
          });
        }

        const outcomeSummary = runOutcomeSummarySql(baseFromWhere, baseParams);

        const listWhereExtra = outcomeFilter ? `AND (${BILL_OUTCOME_SQL}) = ?` : '';
        const listParams = outcomeFilter ? [...baseParams, outcomeFilter, limit] : [...baseParams, limit];
        const rows = db
          .prepare(
            `SELECT ${BILL_LIST_COLUMNS},
                    snippet(bills_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 20) AS snippet,
                    bm25(bills_fts) AS rank
             ${baseFromWhere}
             ${listWhereExtra}
             ORDER BY ${orderClause}
             LIMIT ?`
          )
          .all(...listParams) as RawBillRow[];

        // For unquoted relevance searches, gently promote exact whole-word hits above stemmed-only hits
        if (sort === 'relevance' && parsed.positiveExactRegexes.length > 0 && rows.length > 1) {
          rows.sort((a, b) => {
            const hayA = `${a.title} ${a.summary} ${a.snippet ?? ''}`;
            const hayB = `${b.title} ${b.summary} ${b.snippet ?? ''}`;
            const exactA = parsed.positiveExactRegexes.every((re) => re.test(hayA)) ? 0 : 1;
            const exactB = parsed.positiveExactRegexes.every((re) => re.test(hayB)) ? 0 : 1;
            return exactA - exactB;
          });
        }

        return res.json({
          bills: rows.map(mapBillRow),
          queryUsed: safeFts,
          outcomeSummary,
        });
      } catch {
        // Fallback to LIKE if FTS syntax is unusual
      }
    }
    where.push('(b.title LIKE ? OR b.summary LIKE ? OR b.bill_number LIKE ? OR b.full_text LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }

  const nonFtsOrder =
    orderClause === 'bm25(bills_fts) ASC, b.influence_score DESC'
      ? 'b.influence_score DESC, b.amendment_count DESC'
      : orderClause;
  const baseFromWhere = `
    FROM bills b
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
  `;
  const outcomeSummary = runOutcomeSummarySql(baseFromWhere, params);

  const listWhereExtra = outcomeFilter
    ? `${where.length ? 'AND' : 'WHERE'} (${BILL_OUTCOME_SQL}) = ?`
    : '';
  const listParams = outcomeFilter ? [...params, outcomeFilter, limit] : [...params, limit];
  const rows = db
    .prepare(
      `SELECT ${BILL_LIST_COLUMNS}
       ${baseFromWhere}
       ${listWhereExtra}
       ORDER BY ${nonFtsOrder}
       LIMIT ?`
    )
    .all(...listParams) as RawBillRow[];

  return res.json({
    bills: rows.map(mapBillRow),
    queryUsed: q,
    outcomeSummary,
  });
});

// 3. Single Bill Dossier
billsRouter.get('/bills/:id', (req, res) => {
  const row = db.prepare(`SELECT * FROM bills WHERE id = ?`).get(req.params.id) as RawBillRow | undefined;
  if (!row) return res.status(404).json({ error: 'Bill not found' });

  const bill = mapBillRow(row);
  const amendments = db
    .prepare(
      `SELECT id, bill_id AS billId, version_code AS versionCode, version_label AS versionLabel,
              amendment_number AS amendmentNumber, sponsor, filed_date AS filedDate, disposition,
              yea_votes AS yeaVotes, nay_votes AS nayVotes, pnv_votes AS pnvVotes, summary,
              full_text AS fullText, full_text_html AS fullTextHtml, sort_order AS sortOrder
       FROM amendments
       WHERE bill_id = ?
       ORDER BY sort_order ASC, filed_date ASC`
    )
    .all(row.id);

  const actions = db
    .prepare(
      `SELECT id, bill_id AS billId, action_date AS actionDate, action_number AS actionNumber, description
       FROM bill_actions
       WHERE bill_id = ?
       ORDER BY action_date ASC, id ASC`
    )
    .all(row.id);

  const linksRaw = db
    .prepare(
      `SELECT l.id, l.source_bill_id AS sourceBillId, l.target_bill_id AS targetBillId,
              l.link_type AS linkType, l.notes, l.created_at AS createdAt,
              b.id AS otherId, b.bill_number AS otherNum, b.session AS otherSession,
              b.title AS otherTitle, b.stage AS otherStage
       FROM bill_links l
       JOIN bills b ON b.id = CASE WHEN l.source_bill_id = ? THEN l.target_bill_id ELSE l.source_bill_id END
       WHERE l.source_bill_id = ? OR l.target_bill_id = ?
       ORDER BY l.created_at DESC`
    )
    .all(row.id, row.id, row.id) as Array<{
    id: string;
    sourceBillId: string;
    targetBillId: string;
    linkType: string;
    notes: string;
    createdAt: string;
    otherId: string;
    otherNum: string;
    otherSession: string;
    otherTitle: string;
    otherStage: string;
  }>;

  const links = linksRaw.map((l) => ({
    id: l.id,
    sourceBillId: l.sourceBillId,
    targetBillId: l.otherId,
    targetBillNumber: l.otherNum,
    targetSession: l.otherSession,
    targetTitle: l.otherTitle,
    targetStage: l.otherStage,
    linkType: l.linkType,
    notes: l.notes,
    createdAt: l.createdAt,
  }));

  const keywordOverlaps = computeKeywordOverlaps(row.id);

  const witnessesRaw = db
    .prepare(
      `SELECT id, bill_id AS billId, chamber, committee_name AS committeeName, hearing_date AS hearingDate,
              witness_name AS witnessName, affiliation, is_citizen_self AS isCitizenSelf, position, testified, source
       FROM witness_registrations
       WHERE bill_id = ?
       ORDER BY testified DESC, position ASC, witness_name ASC`
    )
    .all(row.id) as Array<{
    id: string;
    billId: string;
    chamber: Chamber;
    committeeName: string;
    hearingDate: string;
    witnessName: string;
    affiliation: string;
    isCitizenSelf: number;
    position: 'For' | 'Against' | 'On';
    testified: number;
    source: string;
  }>;

  const constituentLogs = db
    .prepare(
      `SELECT c.id, c.bill_id AS billId, c.politician_id AS politicianId, p.name AS politicianName,
              c.committee_name AS committeeName, c.channel, c.stance, c.volume_count AS volumeCount,
              c.summary, c.topic_keywords AS topicKeywords, c.logged_date AS loggedDate
       FROM constituent_communications c
       LEFT JOIN politicians p ON p.id = c.politician_id
       WHERE c.bill_id = ?
       ORDER BY c.logged_date DESC`
    )
    .all(row.id) as Array<{ stance: string; volumeCount: number } & Record<string, unknown>>;

  const publicSentiment = {
    forCount: witnessesRaw.filter((w) => w.position === 'For').length,
    againstCount: witnessesRaw.filter((w) => w.position === 'Against').length,
    onCount: witnessesRaw.filter((w) => w.position === 'On').length,
    citizenSelfCount: witnessesRaw.filter((w) => w.isCitizenSelf === 1).length,
    orgCount: witnessesRaw.filter((w) => w.isCitizenSelf === 0).length,
    constituentSupportVolume: constituentLogs
      .filter((c) => c.stance === 'Support')
      .reduce((s, c) => s + c.volumeCount, 0),
    constituentOpposeVolume: constituentLogs
      .filter((c) => c.stance === 'Oppose')
      .reduce((s, c) => s + c.volumeCount, 0),
    constituentAmendVolume: constituentLogs
      .filter((c) => c.stance === 'Amend / Concern')
      .reduce((s, c) => s + c.volumeCount, 0),
  };

  const documents = db
    .prepare(
      `SELECT id, bill_id AS billId, doc_type AS docType, version_code AS versionCode,
              version_label AS versionLabel, title, summary, full_text AS fullText, source
       FROM bill_documents
       WHERE bill_id = ?
       ORDER BY CASE doc_type WHEN 'analysis' THEN 1 ELSE 2 END, version_code ASC`
    )
    .all(row.id) as BillDocument[];

  const savedBrief = db
    .prepare(`SELECT brief, model, updated_at AS updatedAt FROM bill_ai_briefs WHERE bill_id = ?`)
    .get(row.id) as { brief: string; model: string; updatedAt: string } | undefined;

  const relatedRules = db
    .prepare(
      `SELECT r.id AS ruleId, r.issue_date AS issueDate, r.action_type AS actionType,
              r.agency_name AS agencyName, r.tac_citation AS tacCitation, r.title,
              r.fiscal_impact_amount AS fiscalImpactAmount,
              l.link_basis AS linkBasis, l.matched_ref AS matchedRef, l.confidence
       FROM rule_bill_links l
       JOIN agency_rules r ON r.id = l.rule_id
       WHERE l.bill_id = ?
       ORDER BY l.confidence DESC, r.issue_date DESC`
    )
    .all(row.id) as BillRelatedRule[];

  const { hearingVideos, needsVideoSync, pendingCaptionScanIds } = resolveBillHearingVideos(row.id);
  const sttConfigured = isSttConfigured();
  const activeTranscriptionJobs = hearingVideos
    .flatMap((h) => h.recordings)
    .map((r) => getHearingTranscriptionJob(r.id))
    .filter((j): j is NonNullable<typeof j> => Boolean(j));

  res.json({
    ...bill,
    fullText: safeStr(row.full_text),
    fullTextHtml: safeStr(row.full_text_html),
    amendments,
    actions,
    links,
    keywordOverlaps,
    witnesses: witnessesRaw.map((w) => ({
      ...w,
      isCitizenSelf: Boolean(w.isCitizenSelf),
      testified: Boolean(w.testified),
    })),
    constituentLogs,
    publicSentiment,
    documents,
    relatedRules,
    hearingVideos,
    needsVideoSync,
    pendingCaptionScanIds,
    sttConfigured,
    transcriptionJobs: activeTranscriptionJobs,
    aiBrief: savedBrief?.brief || '',
    aiBriefModel: savedBrief?.model || '',
    aiBriefUpdatedAt: savedBrief?.updatedAt || '',
  });
});

billsRouter.post('/bills/:id/resolve-hearing-captions', async (req, res) => {
  const row = db.prepare(`SELECT id FROM bills WHERE id = ?`).get(req.params.id) as { id: string } | undefined;
  if (!row) return res.status(404).json({ error: 'Bill not found' });

  try {
    const result = await resolveAndScanBillHearings(row.id);
    const updated = resolveBillHearingVideos(row.id);
    res.json({
      hearingVideos: updated.hearingVideos,
      needsVideoSync: updated.needsVideoSync,
      pendingCaptionScanIds: updated.pendingCaptionScanIds,
      syncedVideos: result.syncedVideos,
      scannedVideoIds: result.scannedVideoIds,
    });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to resolve committee hearing videos',
    });
  }
});

billsRouter.post('/bills/:id/fetch-redline', async (req, res) => {
  try {
    const result = await fetchAndStoreBillRedlineHtml(req.params.id);
    if (!result.fullTextHtml) {
      return res.status(404).json({ error: 'No HTML bill text found on TLO FTP for this bill.' });
    }
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to fetch TLO redline HTML',
    });
  }
});

// 4. Ingest / Add Bill Record into SQLite FTS5
billsRouter.post('/bills', (req, res) => {
  const {
    session = '90R',
    billNumber,
    chamber = 'House',
    title,
    summary,
    primaryAuthor = 'Unassigned',
    committee = 'State Affairs',
    stage = 'Filed',
    subjects = [],
    statuteCodes = [],
    fullText = '',
  } = req.body ?? {};

  if (!billNumber || !title) {
    return res.status(400).json({ error: 'billNumber and title are required' });
  }

  const cleanNum = String(billNumber).trim().toUpperCase();
  const billId = `${session}-${cleanNum.replace(/\s+/g, '')}`;
  const today = new Date().toISOString().slice(0, 10);

  db.prepare(
    `INSERT OR IGNORE INTO sessions (code, label, years, synced_at, bill_count) VALUES (?, ?, ?, ?, 0)`
  ).run(session, `${session} Legislative Session`, '2025–2027', new Date().toISOString());

  db.prepare(
    `INSERT OR REPLACE INTO bills (
      id, session, bill_number, chamber, title, summary, statute_codes, status, stage,
      primary_author, coauthors_json, sponsors_json, cosponsors_json, committees_json,
      subjects_json, last_action, last_action_date, filed_date, bipartisan_index, source, full_text
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?, ?, 0.5, 'Manual Keyword Index Entry', ?)`
  ).run(
    billId,
    session,
    cleanNum,
    chamber,
    title,
    summary || title,
    JSON.stringify(Array.isArray(statuteCodes) ? statuteCodes : []),
    `${stage} — Entered ${today}`,
    stage,
    primaryAuthor,
    JSON.stringify(committee ? [{ name: committee, chamber, status: 'Pending', ayeVotes: 0, nayVotes: 0 }] : []),
    JSON.stringify(Array.isArray(subjects) ? subjects : []),
    `${today} Filed / Indexed`,
    today,
    today,
    fullText || summary || title
  );

  db.prepare(
    `INSERT OR REPLACE INTO bill_actions (id, bill_id, action_date, action_number, description)
     VALUES (?, ?, ?, 'H001', 'Filed and indexed in Capitol Ledger FTS5')`
  ).run(`${billId}-act-1`, billId, today);

  db.prepare(
    `INSERT OR IGNORE INTO amendments (
      id, bill_id, version_code, version_label, amendment_number, sponsor, filed_date,
      disposition, yea_votes, nay_votes, pnv_votes, summary, full_text, sort_order
    ) VALUES (?, ?, 'I', 'Introduced (As Filed)', 'Filed Version', ?, ?, 'Filed', 0, 0, 0, ?, ?, 1)`
  ).run(`${billId}-v1`, billId, primaryAuthor, today, summary || title, fullText || summary || title);

  syncBillFts(billId);
  syncAmendmentFts(`${billId}-v1`);
  syncBillNormalizedRelations(billId);
  recomputeBillMetrics(billId);
  refreshSessionCounts();
  const alertsTriggered = evaluateAlertRules(billId);

  const created = db.prepare(`SELECT * FROM bills WHERE id = ?`).get(billId) as RawBillRow;
  res.status(201).json({ bill: mapBillRow(created), alertsTriggered });
});

// 5. Amendment Archive & Redline Diff
billsRouter.get('/bills/:id/diff', (req, res) => {
  const fromId = String(req.query.from ?? '');
  const toId = String(req.query.to ?? '');
  const versions = db
    .prepare(
      `SELECT id, version_label AS label, amendment_number AS amendmentNumber, filed_date AS filedDate, full_text AS fullText
       FROM amendments WHERE bill_id = ? ORDER BY sort_order ASC, filed_date ASC`
    )
    .all(req.params.id) as Array<{
    id: string;
    label: string;
    amendmentNumber: string;
    filedDate: string;
    fullText: string;
  }>;

  if (versions.length === 0) {
    return res.status(404).json({ error: 'No historical versions found for this bill' });
  }

  const fromVer = versions.find((v) => v.id === fromId) ?? versions[0];
  const toVer = versions.find((v) => v.id === toId) ?? versions[versions.length - 1];
  const diff = computeLineDiff(fromVer.fullText, toVer.fullText);

  res.json({
    fromVersion: {
      id: fromVer.id,
      label: fromVer.label,
      amendmentNumber: fromVer.amendmentNumber,
      filedDate: fromVer.filedDate,
    },
    toVersion: {
      id: toVer.id,
      label: toVer.label,
      amendmentNumber: toVer.amendmentNumber,
      filedDate: toVer.filedDate,
    },
    ...diff,
  });
});

billsRouter.post('/bills/:id/amendments', (req, res) => {
  const bill = db.prepare(`SELECT id FROM bills WHERE id = ?`).get(req.params.id);
  if (!bill) return res.status(404).json({ error: 'Bill not found' });

  const {
    versionCode = 'FA',
    versionLabel,
    amendmentNumber,
    sponsor = 'Floor Sponsor',
    disposition = 'Adopted',
    yeaVotes = 0,
    nayVotes = 0,
    summary,
    fullText,
  } = req.body ?? {};

  if (!versionLabel || !fullText) {
    return res.status(400).json({ error: 'versionLabel and fullText are required' });
  }

  const maxSort = (
    db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM amendments WHERE bill_id = ?`).get(req.params.id) as {
      m: number;
    }
  ).m;
  const id = `${req.params.id}-am-${Date.now()}`;
  const filedDate = new Date().toISOString().slice(0, 10);

  db.prepare(
    `INSERT INTO amendments (
      id, bill_id, version_code, version_label, amendment_number, sponsor, filed_date,
      disposition, yea_votes, nay_votes, pnv_votes, summary, full_text, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).run(
    id,
    req.params.id,
    versionCode,
    versionLabel,
    amendmentNumber || `Amend. #${maxSort + 1}`,
    sponsor,
    filedDate,
    disposition,
    Number(yeaVotes) || 0,
    Number(nayVotes) || 0,
    summary || versionLabel,
    fullText,
    maxSort + 1
  );

  syncAmendmentFts(id);
  recomputeBillMetrics(req.params.id);
  const alertsTriggered = evaluateAlertRules(req.params.id);

  res.status(201).json({ id, alertsTriggered });
});

billsRouter.get('/amendments', (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const disposition = String(req.query.disposition ?? '').trim();
  const session = String(req.query.session ?? '').trim();

  const where: string[] = [];
  const params: Array<string> = [];
  if (disposition) {
    where.push('a.disposition = ?');
    params.push(disposition);
  }
  if (session) {
    where.push('b.session = ?');
    params.push(session);
  }

  if (q) {
    const safeFts = buildSafeFtsQuery(q);
    if (safeFts) {
      try {
        const rows = db
          .prepare(
            `SELECT a.id, a.bill_id AS billId, b.bill_number AS billNumber, b.session, b.title AS billTitle,
                    a.version_code AS versionCode, a.version_label AS versionLabel,
                    a.amendment_number AS amendmentNumber, a.sponsor, a.filed_date AS filedDate,
                    a.disposition, a.yea_votes AS yeaVotes, a.nay_votes AS nayVotes, a.pnv_votes AS pnvVotes,
                    a.summary, a.full_text AS fullText, a.sort_order AS sortOrder,
                    snippet(amendments_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 18) AS snippet
             FROM amendments_fts
             JOIN amendments a ON a.id = amendments_fts.amendment_id
             JOIN bills b ON b.id = a.bill_id
             WHERE amendments_fts MATCH ?
             ${where.length ? 'AND ' + where.join(' AND ') : ''}
             ORDER BY a.filed_date DESC
             LIMIT 80`
          )
          .all(safeFts, ...params);
        return res.json({ amendments: rows });
      } catch {
        // Fallback below
      }
    }
    where.push('(a.summary LIKE ? OR a.full_text LIKE ? OR a.sponsor LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }

  const rows = db
    .prepare(
      `SELECT a.id, a.bill_id AS billId, b.bill_number AS billNumber, b.session, b.title AS billTitle,
              a.version_code AS versionCode, a.version_label AS versionLabel,
              a.amendment_number AS amendmentNumber, a.sponsor, a.filed_date AS filedDate,
              a.disposition, a.yea_votes AS yeaVotes, a.nay_votes AS nayVotes, a.pnv_votes AS pnvVotes,
              a.summary, a.full_text AS fullText, a.sort_order AS sortOrder
       FROM amendments a
       JOIN bills b ON b.id = a.bill_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY a.filed_date DESC, a.sort_order DESC
       LIMIT 80`
    )
    .all(...params);
  res.json({ amendments: rows });
});

// 6. Cross-Bill Relationship Links
billsRouter.post('/links', (req, res) => {
  const { sourceBillId, targetBillId, linkType = 'Related Policy', notes = '' } = req.body ?? {};
  if (!sourceBillId || !targetBillId || sourceBillId === targetBillId) {
    return res.status(400).json({ error: 'Valid distinct sourceBillId and targetBillId are required' });
  }
  const [canonSrc, canonTgt] = canonicalizeBillLinkPair(String(sourceBillId), String(targetBillId), String(linkType));
  const id = `lnk-${Date.now()}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO bill_links (id, source_bill_id, target_bill_id, link_type, notes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_bill_id, target_bill_id, link_type) DO UPDATE SET
       notes = CASE WHEN length(excluded.notes) > 0 THEN excluded.notes ELSE bill_links.notes END`
  ).run(id, canonSrc, canonTgt, linkType, notes, now);

  const saved = db
    .prepare(
      `SELECT id FROM bill_links WHERE source_bill_id = ? AND target_bill_id = ? AND link_type = ?`
    )
    .get(canonSrc, canonTgt, linkType) as { id: string } | undefined;

  recomputeBillMetrics(canonSrc);
  recomputeBillMetrics(canonTgt);
  res.status(201).json({ id: saved?.id ?? id });
});

billsRouter.delete('/links/:id', (req, res) => {
  const existing = db
    .prepare(`SELECT source_bill_id, target_bill_id FROM bill_links WHERE id = ?`)
    .get(req.params.id) as { source_bill_id: string; target_bill_id: string } | undefined;
  db.prepare(`DELETE FROM bill_links WHERE id = ?`).run(req.params.id);
  if (existing) {
    recomputeBillMetrics(existing.source_bill_id);
    recomputeBillMetrics(existing.target_bill_id);
  }
  res.json({ ok: true });
});


// 11. Optional Secondary AI Brief via Local OpenAI-Compatible LLM (Ollama / llama.cpp / vLLM)
billsRouter.post('/bills/:id/ai-brief', async (req, res) => {
  const cfg = getLocalLlmConfig();

  if (!cfg.baseUrl) {
    return res.status(400).json({
      error: 'LOCAL_LLM_URL is not configured. Set LOCAL_LLM_URL and LOCAL_LLM_MODEL in your environment.',
    });
  }

  const row = db.prepare(`SELECT * FROM bills WHERE id = ?`).get(req.params.id) as RawBillRow | undefined;
  if (!row) return res.status(404).json({ error: 'Bill not found' });

  const amendments = db
    .prepare(`SELECT version_label, disposition, summary FROM amendments WHERE bill_id = ? ORDER BY sort_order ASC`)
    .all(row.id) as Array<{ version_label: string; disposition: string; summary: string }>;

  const docs = db
    .prepare(
      `SELECT doc_type, version_label, summary, substr(full_text, 1, 2200) AS excerpt
       FROM bill_documents
       WHERE bill_id = ? AND doc_type IN ('analysis', 'fiscal_note')
       ORDER BY id DESC
       LIMIT 4`
    )
    .all(row.id) as Array<{ doc_type: string; version_label: string; summary: string; excerpt: string }>;

  const hasRedlineHtml = Boolean(row.full_text_html && row.full_text_html.trim().length > 0);
  const billTextInput = hasRedlineHtml
    ? safeStr(row.full_text_html).slice(0, 6000)
    : safeStr(row.full_text).slice(0, 6000);

  const fiscalDetails = row.fiscal_status
    ? [
        `LBB Fiscal Status: ${row.fiscal_status}`,
        row.biennial_gr_impact != null ? `2-Yr GR: ${formatFiscalDollars(row.biennial_gr_impact)}` : '',
        row.five_year_gr_impact != null ? `5-Yr GR: ${formatFiscalDollars(row.five_year_gr_impact)}` : '',
        row.local_gov_impact ? `Local Gov: ${row.local_gov_impact}` : '',
        row.fiscal_summary ? `Fiscal Summary: ${row.fiscal_summary}` : '',
      ]
        .filter(Boolean)
        .join(' | ')
    : '';

  const analysisDocs = docs
    .filter((d) => d.doc_type === 'analysis')
    .slice(0, 1)
    .map((d) => `Bill Analysis (${d.version_label}): ${d.excerpt || d.summary}`);

  const fiscalDocs = docs
    .filter((d) => d.doc_type === 'fiscal_note')
    .slice(0, 1)
    .map((d) => `LBB Fiscal Note (${d.version_label}): ${d.excerpt || d.summary}`);

  // Pull brief spoken hearing transcript excerpts if any transcribed hearing mentions this bill
  const hearingExcerpts: string[] = [];
  try {
    const canonBill = row.bill_number.replace(/\s+/g, ' ').trim().toUpperCase();
    const hearingRows = db
      .prepare(
        `SELECT v.chamber, v.committee_name, v.hearing_date, m.first_timestamp_sec, t.cues_json
         FROM committee_video_mentions m
         JOIN committee_videos v ON v.id = m.video_id
         JOIN committee_video_transcripts t ON t.video_id = m.video_id
         WHERE m.bill_number = ?
         ORDER BY v.hearing_date DESC
         LIMIT 2`
      )
      .all(canonBill) as Array<{
      chamber: string;
      committee_name: string;
      hearing_date: string;
      first_timestamp_sec: number;
      cues_json: string;
    }>;

    for (const hr of hearingRows) {
      const cues = JSON.parse(hr.cues_json || '[]') as Array<{ startSec: number; text: string }>;
      const startIdx = cues.findIndex((c) => c.startSec >= Math.max(0, hr.first_timestamp_sec - 10));
      const slice = (startIdx >= 0 ? cues.slice(startIdx, startIdx + 12) : cues.slice(0, 8))
        .map((c) => c.text)
        .join(' ')
        .slice(0, 600);
      if (slice) {
        const mins = Math.floor(hr.first_timestamp_sec / 60);
        const secs = hr.first_timestamp_sec % 60;
        hearingExcerpts.push(
          `Committee Hearing Excerpt (${hr.hearing_date} ${hr.chamber} ${hr.committee_name} ~${mins}:${String(secs).padStart(2, '0')}): ${slice}`
        );
      }
    }
  } catch {
    // Non-fatal if transcript cues fail to parse
  }

  try {
    const prompt = [
      `Summarize this Texas Legislature bill concisely in 3 bullet points (Policy Mechanism & Exact Proposed Changes, Fiscal/Committee Posture, Amendment Evolution).`,
      hasRedlineHtml
        ? `NOTE: In the bill text below, <u>...</u> marks PROPOSED ADDITIONS to Texas law and <s>...</s> marks PROPOSED DELETIONS from current law. Distinguish clearly between what is being added vs. repealed/deleted.`
        : `NOTE: In Texas bills, [bracketed text] marks deletions from current law. Distinguish clearly between existing law and proposed changes.`,
      `Bill: ${row.session} ${row.bill_number} — ${row.title}`,
      `Author: ${row.primary_author} | Stage: ${row.stage} | Status: ${row.status}`,
      fiscalDetails,
      ...analysisDocs,
      ...fiscalDocs,
      ...hearingExcerpts,
      `Bill Text:\n${billTextInput}`,
      amendments.length
        ? `Versions/Amendments: ${amendments.map((a) => `${a.version_label} (${a.disposition})`).join(' · ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cfg.apiKey) {
      headers.Authorization = `Bearer ${cfg.apiKey}`;
    }

    const llmRes = await fetch(cfg.endpoint, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(cfg.timeoutMs),
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        options: { num_ctx: cfg.numCtx },
        messages: [
          {
            role: 'system',
            content:
              'You are a neutral Texas legislative clerk. Provide an objective, concise 3-bullet policy brief grounded strictly in the provided bill text, bill analysis, and LBB fiscal note.',
          },
          {
            role: 'user',
            content: prompt,
          },
        ],
      }),
    });

    if (!llmRes.ok) {
      const errBody = await llmRes.text().catch(() => '');
      return res.status(502).json({
        error: `Local LLM (${cfg.model} at ${cfg.endpoint}) returned HTTP ${llmRes.status}${errBody ? `: ${errBody.slice(0, 240)}` : ''}`,
      });
    }

    const data = (await llmRes.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const brief = stripReasoningTags(data.choices?.[0]?.message?.content || '');
    if (!brief) {
      return res.status(502).json({
        error: `Local LLM (${cfg.model}) returned an empty brief.`,
      });
    }

    const updatedAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO bill_ai_briefs (bill_id, brief, model, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(bill_id) DO UPDATE SET
         brief = excluded.brief,
         model = excluded.model,
         updated_at = excluded.updated_at`
    ).run(row.id, brief, cfg.model, updatedAt);

    res.json({ brief, model: cfg.model, updatedAt });
  } catch (err) {
    res.status(502).json({
      error:
        err instanceof Error
          ? `Could not reach local LLM at ${cfg.baseUrl} (${cfg.model}): ${err.message}`
          : 'Local LLM brief generation failed',
    });
  }
});


billsRouter.post('/fiscal/recompute', (_req, res) => {
  const updated = backfillAllBillFiscalImpacts(true);
  res.json({ ok: true, billsUpdated: updated });
});
