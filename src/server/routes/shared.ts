import { buildSafeFtsQuery, db } from '../db.ts';
import { extractStatuteSectionCitations } from '../statutes.ts';
import { formatFiscalDollars } from '../fiscalParser.ts';
import type {
  BillFiscalImpact,
  BillOutcome,
  BillSummary,
  Chamber,
  FiscalStatus,
  KeywordOverlapMatch,
} from '../../types.ts';

export interface RawBillRow {
  id: string;
  session: string;
  bill_number: string;
  chamber: Chamber;
  title: string;
  summary: string;
  statute_codes: string;
  status: string;
  stage: BillSummary['stage'];
  primary_author: string;
  coauthors_json: string;
  sponsors_json: string;
  cosponsors_json: string;
  committees_json: string;
  subjects_json: string;
  last_action: string;
  last_action_date: string;
  filed_date: string;
  influence_score: number;
  influence_breakdown_json: string;
  momentum_label: string;
  bipartisan_index: number;
  amendment_count: number;
  action_count: number;
  source: string;
  full_text?: string;
  full_text_html?: string;
  link_count?: number;
  fiscal_status?: string | null;
  biennial_gr_impact?: number | null;
  five_year_gr_impact?: number | null;
  five_year_all_funds_impact?: number | null;
  fte_change?: number | null;
  local_gov_impact?: string | null;
  fiscal_note_version?: string | null;
  fiscal_summary?: string | null;
  snippet?: string;
  rank?: number;
}

export function safeStr(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (Buffer.isBuffer(v)) return fallback;
  return v == null ? fallback : String(v);
}

export function computeBillOutcome(
  session: string,
  stage: string,
  status: string,
  lastAction: string,
  committeesCount: number
): { outcome: BillOutcome; outcomeDetail: string } {
  const legNum = parseInt(session, 10);
  const isPreviousSession = !Number.isNaN(legNum) && legNum < 90;
  const combined = `${stage} ${status} ${lastAction}`.toLowerCase();

  if (
    stage === 'Vetoed' ||
    (/\bvetoed\b/.test(combined) &&
      !combined.includes('signed by the governor') &&
      !combined.includes('line-item veto'))
  ) {
    return { outcome: 'Vetoed', outcomeDetail: 'Vetoed by Governor' };
  }

  if (
    stage === 'Signed' ||
    stage === 'Enrolled' ||
    combined.includes('signed by the governor') ||
    combined.includes('filed without the governor') ||
    combined.includes('filed with the secretary of state') ||
    combined.includes('effective on') ||
    combined.includes('effective immediately') ||
    combined.includes('became law') ||
    combined.includes('enacted')
  ) {
    let passedDetail = 'Passed · Enacted';
    if (combined.includes('filed without the governor')) {
      passedDetail = 'Passed · Filed Without Signature';
    } else if (combined.includes('filed with the secretary of state')) {
      passedDetail = 'Passed · Filed with Sec. of State';
    } else if (combined.includes('line-item veto')) {
      passedDetail = 'Passed · Signed (Line-Item Veto)';
    } else if (stage === 'Signed' || combined.includes('signed by the governor')) {
      passedDetail = 'Passed · Signed';
    } else if (stage === 'Enrolled') {
      passedDetail = 'Passed · Enrolled';
    }
    return {
      outcome: 'Passed',
      outcomeDetail: passedDetail,
    };
  }

  if (!isPreviousSession) {
    return { outcome: 'Active', outcomeDetail: stage || 'In Progress' };
  }

  if (combined.includes('conference') || combined.includes('impasse')) {
    return { outcome: 'Failed', outcomeDetail: 'Failed · Conference Impasse' };
  }
  if (stage === 'Engrossed') {
    return { outcome: 'Failed', outcomeDetail: 'Failed · Died in Opposite Chamber' };
  }
  if (stage === 'Committee Reported') {
    return { outcome: 'Failed', outcomeDetail: 'Failed · Died on Calendar / Floor' };
  }
  if (
    stage === 'Committee Hearing' ||
    committeesCount > 0 ||
    combined.includes('committee') ||
    combined.includes('referred to')
  ) {
    return { outcome: 'Failed', outcomeDetail: 'Failed · Died in Committee' };
  }
  if (stage === 'Stalled') {
    return { outcome: 'Failed', outcomeDetail: 'Failed · Stalled at Sine Die' };
  }
  return { outcome: 'Failed', outcomeDetail: 'Failed · Died in Filing' };
}

export const BILL_LIST_COLUMNS = `
  b.id, b.session, b.bill_number, b.chamber, b.title, b.summary, b.statute_codes,
  b.status, b.stage, b.primary_author, b.coauthors_json, b.sponsors_json,
  b.cosponsors_json, b.committees_json, b.subjects_json, b.last_action,
  b.last_action_date, b.filed_date, b.influence_score, b.influence_breakdown_json,
  b.momentum_label, b.bipartisan_index, b.amendment_count, b.action_count, b.source,
  b.fiscal_status, b.biennial_gr_impact, b.five_year_gr_impact,
  b.five_year_all_funds_impact, b.fte_change, b.local_gov_impact,
  b.fiscal_note_version, b.fiscal_summary,
  (SELECT COUNT(*) FROM bill_links l WHERE l.source_bill_id = b.id OR l.target_bill_id = b.id) AS link_count
`;

export const BILL_OUTCOME_SQL = `
  CASE
    WHEN b.stage = 'Vetoed'
      OR (
        LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%vetoed%'
        AND LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) NOT LIKE '%signed by the governor%'
        AND LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) NOT LIKE '%line-item veto%'
      )
      THEN 'Vetoed'
    WHEN b.stage IN ('Signed', 'Enrolled')
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%signed by the governor%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%filed without the governor%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%filed with the secretary of state%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%effective on%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%effective immediately%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%became law%'
      OR LOWER(COALESCE(b.stage, '') || ' ' || COALESCE(b.status, '') || ' ' || COALESCE(b.last_action, '')) LIKE '%enacted%'
      THEN 'Passed'
    WHEN CAST(b.session AS INTEGER) > 0 AND CAST(b.session AS INTEGER) < 90
      THEN 'Failed'
    ELSE 'Active'
  END
`;

export function mapBillRow(row: RawBillRow): BillSummary {
  const linkCount =
    row.link_count !== undefined && row.link_count !== null
      ? Number(row.link_count)
      : (
          db
            .prepare(`SELECT COUNT(*) AS c FROM bill_links WHERE source_bill_id = ? OR target_bill_id = ?`)
            .get(row.id, row.id) as { c: number }
        ).c;

  const committees = JSON.parse(safeStr(row.committees_json, '[]')) as BillSummary['committees'];
  const session = safeStr(row.session);
  const status = safeStr(row.status);
  const lastAction = safeStr(row.last_action);
  const { outcome, outcomeDetail } = computeBillOutcome(
    session,
    row.stage,
    status,
    lastAction,
    committees.length
  );

  return {
    id: safeStr(row.id),
    session,
    billNumber: safeStr(row.bill_number),
    chamber: (safeStr(row.chamber, 'House') as Chamber),
    title: safeStr(row.title),
    summary: safeStr(row.summary),
    statuteCodes: JSON.parse(safeStr(row.statute_codes, '[]')),
    status,
    stage: row.stage,
    outcome,
    outcomeDetail,
    primaryAuthor: safeStr(row.primary_author),
    coauthors: JSON.parse(safeStr(row.coauthors_json, '[]')),
    sponsors: JSON.parse(safeStr(row.sponsors_json, '[]')),
    cosponsors: JSON.parse(safeStr(row.cosponsors_json, '[]')),
    committees,
    subjects: JSON.parse(safeStr(row.subjects_json, '[]')),
    lastAction,
    lastActionDate: safeStr(row.last_action_date),
    filedDate: safeStr(row.filed_date),
    influenceScore: Number(row.influence_score) || 0,
    influenceBreakdown: JSON.parse(safeStr(row.influence_breakdown_json, '{}')),
    momentumLabel: safeStr(row.momentum_label),
    bipartisanIndex: Number(row.bipartisan_index) || 0,
    amendmentCount: Number(row.amendment_count) || 0,
    actionCount: Number(row.action_count) || 0,
    linkCount,
    source: safeStr(row.source),
    fiscalImpact: {
      status: safeStr(row.fiscal_status) as FiscalStatus,
      biennialGrImpact:
        row.biennial_gr_impact === null || row.biennial_gr_impact === undefined
          ? null
          : Number(row.biennial_gr_impact),
      fiveYearGrImpact:
        row.five_year_gr_impact === null || row.five_year_gr_impact === undefined
          ? null
          : Number(row.five_year_gr_impact),
      fiveYearAllFundsImpact:
        row.five_year_all_funds_impact === null || row.five_year_all_funds_impact === undefined
          ? null
          : Number(row.five_year_all_funds_impact),
      fteChange:
        row.fte_change === null || row.fte_change === undefined ? null : Number(row.fte_change),
      localGovImpact: safeStr(row.local_gov_impact),
      versionLabel: safeStr(row.fiscal_note_version),
      summary: safeStr(row.fiscal_summary),
    },
    snippet: row.snippet,
    rank: row.rank,
  };
}

export const STOPWORDS = new Set([
  'relating', 'texas', 'state', 'section', 'sections', 'chapter', 'subchapter', 'subsection',
  'article', 'title', 'code', 'amended', 'amending', 'adding', 'repealing', 'public', 'program',
  'act', 'shall', 'under', 'from', 'with', 'that', 'this', 'bill', 'certain', 'requiring',
  'authorizing', 'establishing', 'providing', 'system', 'general', 'funds', 'author', 'primary',
  'record', 'government', 'legislature', 'house', 'senate', 'committee', 'session', 'filed',
  'entitled', 'enacted', 'follows', 'read', 'effective', 'september', 'january', 'person',
  'persons', 'other', 'agency', 'department', 'commission', 'board', 'office', 'county', 'local',
  'district', 'authority', 'service', 'services', 'report', 'notice', 'order', 'rule', 'rules',
  'time', 'year', 'years', 'date', 'period', 'number', 'amount', 'based', 'including', 'regarding',
  'concerning', 'respect', 'purposes', 'purpose', 'manner', 'provisions', 'provision', 'requirements',
  'requirement', 'procedures', 'procedure', 'administration', 'operation', 'regulation', 'penalties',
  'penalty', 'offense', 'criminal', 'civil', 'court', 'member', 'members', 'entity', 'entities',
  'applicable', 'designated', 'specified', 'defined', 'means', 'described', 'provided', 'required',
  'authorized', 'following', 'before', 'after', 'during', 'within', 'without', 'between', 'through',
  'thereof', 'herein', 'such', 'each', 'more', 'less', 'only', 'also', 'into', 'over', 'upon',
  'than', 'been', 'being', 'have', 'has', 'made', 'make', 'does', 'will', 'would', 'could',
  'should', 'must', 'take', 'takes', 'effect', 'days', 'day', 'amended', 'addition', 'creation',
  'use', 'using', 'used', 'form', 'information', 'subject', 'action', 'right', 'rights', 'duty',
  'duties', 'powers', 'power', 'plan', 'policy', 'standard', 'standards', 'process', 'review',
]);

export function extractBillTokens(bill: { title: string; summary: string; subjects_json: string; statute_codes: string }): string[] {
  const subjects = (JSON.parse(bill.subjects_json || '[]') as string[]).join(' ');
  const summaryClean =
    bill.summary && !bill.summary.trim().startsWith('TLO FTP Record') ? bill.summary : '';
  const combined = `${bill.title} ${summaryClean} ${subjects}`.toLowerCase();
  const words = combined.match(/[a-z]{4,}/g) ?? [];
  return Array.from(new Set(words.filter((w) => !STOPWORDS.has(w))));
}

export function extractCaptionTokens(title: string): string[] {
  const words = (title || '').toLowerCase().match(/[a-z]{4,}/g) ?? [];
  return Array.from(new Set(words.filter((w) => !STOPWORDS.has(w))));
}

export function extractQuotedPhrases(text: string): string[] {
  const phrases: string[] = [];
  const seen = new Set<string>();
  const re = /["“]([^"”]{5,80})["”]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text || '')) !== null) {
    const cleaned = m[1].replace(/\s+/g, ' ').trim();
    const key = cleaned.toLowerCase();
    if (cleaned.length >= 5 && !seen.has(key)) {
      seen.add(key);
      phrases.push(cleaned);
    }
  }
  return phrases;
}

export const BOILERPLATE_SHINGLE_RE =
  /\b(?:bill to be entitled|enacted by the legislature|legislature of the state|state of texas|this act takes effect|amended to read as|to read as follows|takes effect september|takes effect immediately|two thirds of all)\b/;

export function extractSubstantiveShingles(fullText: string): Set<string> {
  const cleaned = (fullText || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter((w) => w.length >= 2);
  const shingles = new Set<string>();
  const step = words.length > 3000 ? 4 : 2;
  for (let i = 0; i + 5 <= words.length && shingles.size < 1200; i += step) {
    const phrase = `${words[i]} ${words[i + 1]} ${words[i + 2]} ${words[i + 3]} ${words[i + 4]}`;
    if (BOILERPLATE_SHINGLE_RE.test(phrase)) continue;
    // Require at least 2 non-stopword substantive words in the 5-gram
    let substantive = 0;
    for (let j = i; j < i + 5; j++) {
      if (words[j].length >= 4 && !STOPWORDS.has(words[j])) substantive++;
    }
    if (substantive >= 2) {
      shingles.add(phrase);
    }
  }
  return shingles;
}

export function computeKeywordOverlaps(billId: string): KeywordOverlapMatch[] {
  const target = db
    .prepare(
      `SELECT id, session, bill_number, primary_author, title, summary, subjects_json, statute_codes, full_text
       FROM bills WHERE id = ?`
    )
    .get(billId) as
    | {
        id: string;
        session: string;
        bill_number: string;
        primary_author: string;
        title: string;
        summary: string;
        subjects_json: string;
        statute_codes: string;
        full_text: string;
      }
    | undefined;
  if (!target) return [];

  const targetBody = `${target.title}\n${target.full_text || ''}`;
  const targetCites = extractStatuteSectionCitations(targetBody);
  const targetSections = new Set(targetCites.sections);
  const targetChapters = new Set(targetCites.chapters);
  const targetQuoted = extractQuotedPhrases(target.title);
  const targetCaptionTokens = extractCaptionTokens(target.title);
  const targetCaptionSet = new Set(targetCaptionTokens);
  const targetTokens = new Set(extractBillTokens(target));
  const targetShingles = extractSubstantiveShingles(target.full_text || '');

  type CandidateRow = {
    id: string;
    bill_number: string;
    session: string;
    primary_author: string;
    title: string;
    summary: string;
    stage: string;
    subjects_json: string;
    statute_codes: string;
    full_text: string;
  };

  const candidates = new Map<string, CandidateRow>();
  const addCandidates = (rows: CandidateRow[]) => {
    for (const r of rows) {
      if (r.id !== target.id && !candidates.has(r.id)) {
        candidates.set(r.id, r);
      }
    }
  };

  const ftsCandStmt = db.prepare(
    `SELECT b.id, b.bill_number, b.session, b.primary_author, b.title, b.summary, b.stage,
            b.subjects_json, b.statute_codes, b.full_text
     FROM bills_fts
     JOIN bills b ON b.id = bills_fts.bill_id
     WHERE bills_fts MATCH ? AND b.id != ?
     ORDER BY CASE WHEN b.session = ? THEN 0 ELSE 1 END ASC, bm25(bills_fts) ASC
     LIMIT ?`
  );

  // Pool A: Exact amended statute sections (highest precision across all 61k+ bills)
  const sectionNums = targetCites.sections
    .map((s) => s.match(/§\s*([0-9A-Za-z.-]+)/)?.[1])
    .filter((v): v is string => Boolean(v))
    .slice(0, 4);
  for (const secNum of sectionNums) {
    try {
      const ftsSec = `"${secNum.replace(/"/g, '')}"`;
      addCandidates(ftsCandStmt.all(ftsSec, target.id, target.session, 60) as CandidateRow[]);
    } catch {
      // ignore malformed token
    }
  }

  // Pool B1: Quoted phrases from caption (e.g. "Confederate Heroes Day")
  for (const phrase of targetQuoted.slice(0, 3)) {
    try {
      const safePhrase = `"${phrase.replace(/"/g, '').trim()}"`;
      addCandidates(ftsCandStmt.all(safePhrase, target.id, target.session, 40) as CandidateRow[]);
    } catch {
      // ignore
    }
  }

  // Pool B2: Distinctive caption tokens via BM25 across the full archive
  if (targetCaptionTokens.length >= 2) {
    const queryTerms = targetCaptionTokens.slice(0, 8).join(' OR ');
    const safeFts = buildSafeFtsQuery(queryTerms);
    if (safeFts) {
      try {
        addCandidates(ftsCandStmt.all(safeFts, target.id, target.session, 45) as CandidateRow[]);
      } catch {
        // ignore
      }
    }
  }

  // Pool C: Same primary author across sessions (catches iterative/re-filed bills)
  if (target.primary_author && target.primary_author !== 'Unassigned') {
    const authorRows = db
      .prepare(
        `SELECT id, bill_number, session, primary_author, title, summary, stage,
                subjects_json, statute_codes, full_text
         FROM bills
         WHERE primary_author = ? AND id != ?
         ORDER BY last_action_date DESC
         LIMIT 40`
      )
      .all(target.primary_author, target.id) as CandidateRow[];
    addCandidates(authorRows);
  }

  const overlaps: KeywordOverlapMatch[] = [];
  const normAuthor = (target.primary_author || '').trim().toLowerCase();

  for (const o of candidates.values()) {
    let score = 0;
    const reasons: string[] = [];

    const oBody = `${o.title}\n${o.full_text || ''}`;
    const oBodyLower = oBody.toLowerCase();
    const oCites = extractStatuteSectionCitations(oBody);

    // 1. Shared exact statute sections (+38 each, capped at 76)
    const sharedSections = oCites.sections.filter((s) => targetSections.has(s));
    if (sharedSections.length > 0) {
      score += Math.min(76, sharedSections.length * 38);
      reasons.push(`Same statute: ${sharedSections.slice(0, 2).join(', ')}`);
    } else {
      const sharedChapters = oCites.chapters.filter((c) => targetChapters.has(c));
      if (sharedChapters.length > 0) {
        score += Math.min(28, sharedChapters.length * 14);
        reasons.push(`Same chapter: ${sharedChapters[0]}`);
      }
    }

    // 2. Shared quoted phrase from target caption (+32)
    const matchedPhrases = targetQuoted.filter((p) => oBodyLower.includes(p.toLowerCase()));
    if (matchedPhrases.length > 0) {
      score += 32;
      reasons.push(`Phrase: "${matchedPhrases[0]}"`);
    }

    // 3. Replicated / near-identical caption similarity (+25..45)
    const oCaptionTokens = extractCaptionTokens(o.title);
    const sharedCapTokens = oCaptionTokens.filter((t) => targetCaptionSet.has(t));
    const capUnion = new Set([...targetCaptionTokens, ...oCaptionTokens]).size;
    const capJaccard = capUnion > 0 ? sharedCapTokens.length / capUnion : 0;
    if (sharedCapTokens.length >= 2 && capJaccard >= 0.35) {
      score += Math.round(20 + capJaccard * 25);
      reasons.push(capJaccard >= 0.7 ? 'Replicated caption' : 'Similar caption');
    }

    // 4. Copied statutory clauses (5-word shingles tested against full candidate text, +18..40)
    let sharedShingleCount = 0;
    if (targetShingles.size > 0 && o.full_text) {
      const oNorm = o.full_text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ');
      let checked = 0;
      for (const sh of targetShingles) {
        if (++checked > 140) break;
        if (oNorm.includes(sh)) sharedShingleCount++;
      }
      if (sharedShingleCount >= 2) {
        score += Math.min(40, 14 + sharedShingleCount * 4);
        reasons.push(`Copied text (${sharedShingleCount} clauses)`);
      }
    }

    // 5. Clean shared topic terms (no boilerplate/stopwords, +6 each capped at 24)
    const oTokens = extractBillTokens(o);
    const sharedTerms = oTokens.filter((t) => targetTokens.has(t));
    if (sharedTerms.length > 0) {
      score += Math.min(24, sharedTerms.length * 6);
    }

    // 6. Same primary author bonus (+12) ONLY when backed by a substantive signal
    const hasSubstantiveMatch =
      sharedSections.length > 0 ||
      matchedPhrases.length > 0 ||
      sharedShingleCount >= 2 ||
      capJaccard >= 0.35 ||
      sharedTerms.length >= 2;

    if (
      hasSubstantiveMatch &&
      normAuthor &&
      normAuthor !== 'unassigned' &&
      (o.primary_author || '').trim().toLowerCase() === normAuthor
    ) {
      score += 12;
      reasons.push(`Same author (${o.primary_author})`);
    }

    // 7. Same-session boost (+15) when a substantive match exists
    if (hasSubstantiveMatch && o.session === target.session) {
      score += 15;
      reasons.push(`Same session (${o.session})`);
    }

    const meetsQualityGate =
      score >= 24 &&
      (sharedSections.length > 0 ||
        matchedPhrases.length > 0 ||
        sharedShingleCount >= 2 ||
        capJaccard >= 0.35 ||
        sharedTerms.length >= 3);

    if (meetsQualityGate) {
      if (reasons.length === 0 && sharedTerms.length > 0) {
        reasons.push(`Shared terms: ${sharedTerms.slice(0, 4).join(', ')}`);
      }
      overlaps.push({
        billId: o.id,
        billNumber: o.bill_number,
        session: o.session,
        title: o.title,
        stage: o.stage,
        primaryAuthor: o.primary_author,
        sharedKeywords: sharedTerms.slice(0, 6),
        overlapScore: score,
        weightedScore: score,
        matchReasons: reasons.slice(0, 4),
      });
    }
  }

  return overlaps
    .sort((a, b) => (b.weightedScore ?? b.overlapScore) - (a.weightedScore ?? a.overlapScore))
    .slice(0, 12);
}
