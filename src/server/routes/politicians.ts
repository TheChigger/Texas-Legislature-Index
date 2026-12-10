import { Router } from 'express';
import { db } from '../db.ts';
import { syncLegislatorsFromTloFtp } from '../tloFtp.ts';
import type { BillOutcome, Chamber } from '../../types.ts';
import { computeBillOutcome } from './shared.ts';

export const politiciansRouter = Router();

// 7. Politician Profiles (Votes, Sponsorships, Committees, Donors)
politiciansRouter.get('/politicians', (req, res) => {
  const q = String(req.query.q ?? '').trim().toLowerCase();
  const chamber = String(req.query.chamber ?? '').trim();
  const party = String(req.query.party ?? '').trim();

  const where: string[] = [];
  const params: string[] = [];
  if (chamber) {
    where.push('p.chamber = ?');
    params.push(chamber);
  }
  if (party) {
    where.push('p.party = ?');
    params.push(party);
  }
  if (q) {
    where.push(
      '(LOWER(p.name) LIKE ? OR LOWER(p.short_name) LIKE ? OR LOWER(p.district) LIKE ? OR LOWER(p.leadership_role) LIKE ?)'
    );
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }

  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.short_name AS shortName, p.chamber, p.district, p.party,
              p.tenure_years AS tenureYears, p.leadership_role AS leadershipRole, p.bio,
              p.total_raised AS totalRaised, p.bills_authored AS billsAuthored, p.bills_passed AS billsPassed,
              (SELECT COUNT(*) FROM committee_memberships cm WHERE cm.politician_id = p.id) AS committeesCount,
              (SELECT COUNT(*) FROM votes v WHERE v.politician_id = p.id) AS votesCount
       FROM politicians p
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY p.total_raised DESC, p.bills_authored DESC, p.name ASC`
    )
    .all(...params);
  res.json({ politicians: rows });
});

politiciansRouter.post('/politicians/sync-tlo', async (req, res) => {
  try {
    const body = req.body as {
      session?: string;
      fetchProfiles?: boolean;
      concurrency?: number;
    };
    const session = (body.session || '89R').trim();
    const fetchProfiles = body.fetchProfiles !== false;
    const concurrency = Math.min(Math.max(Number(body.concurrency) || 4, 1), 6);

    const result = await syncLegislatorsFromTloFtp(session, { fetchProfiles, concurrency });
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Failed to sync legislator roster from TLO FTP',
    });
  }
});

politiciansRouter.get('/politicians/:id', (req, res) => {
  const pol = db
    .prepare(
      `SELECT id, name, short_name AS shortName, chamber, district, party,
              tenure_years AS tenureYears, leadership_role AS leadershipRole, bio,
              total_raised AS totalRaised, bills_authored AS billsAuthored, bills_passed AS billsPassed,
              (SELECT COUNT(*) FROM committee_memberships cm WHERE cm.politician_id = politicians.id) AS committeesCount,
              (SELECT COUNT(*) FROM votes v WHERE v.politician_id = politicians.id) AS votesCount
       FROM politicians WHERE id = ?`
    )
    .get(req.params.id) as { id: string; shortName: string } | undefined;

  if (!pol) return res.status(404).json({ error: 'Politician not found' });

  const committeesRaw = db
    .prepare(
      `SELECT c.id AS committeeId, c.name, c.chamber, cm.role, cm.session, c.jurisdiction
       FROM committee_memberships cm
       JOIN committees c ON c.id = cm.committee_id
       WHERE cm.politician_id = ?
       ORDER BY CASE cm.role WHEN 'Chair' THEN 1 WHEN 'Vice-Chair' THEN 2 ELSE 3 END`
    )
    .all(pol.id) as Array<{
    committeeId: string;
    name: string;
    chamber: Chamber;
    role: 'Chair' | 'Vice-Chair' | 'Member';
    session: string;
    jurisdiction: string;
  }>;

  const countCommitteeStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM bill_committees WHERE committee_name = ? AND chamber = ?`
  );
  const committees = committeesRaw.map((c) => {
    const referredCount = (countCommitteeStmt.get(c.name, c.chamber) as { cnt: number }).cnt;
    return { ...c, referredBillsCount: referredCount };
  });

  // Use indexed FK join table bill_sponsorships instead of scanning all 61k+ bills in JS
  const sponsoredRows = db
    .prepare(
      `SELECT b.id, b.bill_number, b.session, b.title, b.stage, b.status, b.last_action,
              b.committees_json, b.influence_score,
              CASE MIN(
                CASE bs.role
                  WHEN 'primary_author' THEN 1
                  WHEN 'sponsor' THEN 2
                  WHEN 'coauthor' THEN 3
                  ELSE 4
                END
              )
                WHEN 1 THEN 'Primary Author'
                WHEN 2 THEN 'Sponsor'
                WHEN 3 THEN 'Co-Author'
                ELSE 'Co-Sponsor'
              END AS role
       FROM bill_sponsorships bs
       JOIN bills b ON b.id = bs.bill_id
       WHERE bs.politician_id = ?
       GROUP BY b.id
       ORDER BY b.influence_score DESC`
    )
    .all(pol.id) as Array<{
    id: string;
    bill_number: string;
    session: string;
    title: string;
    stage: string;
    status: string;
    last_action: string;
    committees_json: string;
    influence_score: number;
    role: string;
  }>;

  const sponsorships: Array<{
    billId: string;
    billNumber: string;
    session: string;
    title: string;
    stage: string;
    outcome: BillOutcome;
    outcomeDetail: string;
    role: string;
    influenceScore: number;
  }> = sponsoredRows.map((b) => {
    let commCount = 0;
    try {
      commCount = (JSON.parse(b.committees_json || '[]') as unknown[]).length;
    } catch {
      commCount = 0;
    }
    const { outcome, outcomeDetail } = computeBillOutcome(
      b.session,
      b.stage,
      b.status || '',
      b.last_action || '',
      commCount
    );
    return {
      billId: b.id,
      billNumber: b.bill_number,
      session: b.session,
      title: b.title,
      stage: b.stage,
      outcome,
      outcomeDetail,
      role: b.role,
      influenceScore: b.influence_score,
    };
  });

  const votes = db
    .prepare(
      `SELECT v.id, v.bill_id AS billId, b.bill_number AS billNumber, b.session, b.title AS billTitle,
              v.amendment_id AS amendmentId, v.motion, v.vote_cast AS voteCast, v.vote_date AS voteDate,
              v.party_line AS partyLine
       FROM votes v
       JOIN bills b ON b.id = v.bill_id
       WHERE v.politician_id = ?
       ORDER BY v.vote_date DESC`
    )
    .all(pol.id) as Array<{ partyLine: number } & Record<string, unknown>>;

  const contributions = db
    .prepare(
      `SELECT c.id, c.donor_id AS donorId, d.name AS donorName, d.sector, d.pac_id AS pacId, d.city,
              c.cycle, c.amount, c.filing_date AS filingDate
       FROM contributions c
       JOIN donors d ON d.id = c.donor_id
       WHERE c.politician_id = ?
       ORDER BY c.amount DESC`
    )
    .all(pol.id) as Array<{ sector: string; amount: number } & Record<string, unknown>>;

  const sectorMap = new Map<string, { sector: string; total: number; count: number }>();
  for (const c of contributions) {
    const cur = sectorMap.get(c.sector) ?? { sector: c.sector, total: 0, count: 0 };
    cur.total += c.amount;
    cur.count += 1;
    sectorMap.set(c.sector, cur);
  }
  const sectorTotals = Array.from(sectorMap.values()).sort((a, b) => b.total - a.total);

  const constituentLogs = db
    .prepare(
      `SELECT c.id, c.bill_id AS billId, b.bill_number AS billNumber, b.session,
              c.politician_id AS politicianId, c.committee_name AS committeeName,
              c.channel, c.stance, c.volume_count AS volumeCount,
              c.summary, c.topic_keywords AS topicKeywords, c.logged_date AS loggedDate
       FROM constituent_communications c
       JOIN bills b ON b.id = c.bill_id
       WHERE c.politician_id = ?
       ORDER BY c.logged_date DESC`
    )
    .all(pol.id);

  res.json({
    ...pol,
    committees,
    sponsorships,
    votes: votes.map((v) => ({ ...v, partyLine: Boolean(v.partyLine) })),
    contributions,
    sectorTotals,
    constituentLogs,
  });
});

