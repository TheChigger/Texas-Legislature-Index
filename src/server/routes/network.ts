import { Router } from 'express';
import { buildSafeFtsQuery, db, isProceduralCommittee } from '../db.ts';
import type { Chamber, NetworkEdge, NetworkGraph, NetworkNode } from '../../types.ts';
import { extractBillTokens } from './shared.ts';

export const networkRouter = Router();

// 9. 4-Layer Influence & Keyword Network Graph
networkRouter.get('/network', (req, res) => {
  const sessionFilter = String(req.query.session ?? '').trim();
  const minContribution = Number(req.query.minContribution ?? 0);
  const minKeywordOverlap = Number(req.query.minOverlap ?? 3);

  const nodeMap = new Map<string, NetworkNode>();
  const edges: NetworkEdge[] = [];

  // Politician nodes
  const pols = db
    .prepare(`SELECT id, name, short_name, chamber, district, party, total_raised FROM politicians`)
    .all() as Array<{
    id: string;
    name: string;
    short_name: string;
    chamber: Chamber;
    district: string;
    party: 'R' | 'D';
    total_raised: number;
  }>;

  const polByShort = new Map<string, string>();
  for (const p of pols) {
    polByShort.set(p.short_name, p.id);
    nodeMap.set(p.id, {
      id: p.id,
      kind: 'politician',
      label: p.name,
      subtitle: `${p.party} · ${p.district}`,
      party: p.party,
      chamber: p.chamber,
      weight: Math.max(12, Math.round(p.total_raised / 150000)),
      entityId: p.id,
    });
  }

  // Layer 1: Donor & PAC Money Flows
  const contribs = db
    .prepare(
      `SELECT c.id, c.donor_id, c.politician_id, c.amount, d.name AS donor_name, d.sector, d.pac_id
       FROM contributions c
       JOIN donors d ON d.id = c.donor_id
       WHERE c.amount >= ?`
    )
    .all(minContribution) as Array<{
    id: string;
    donor_id: string;
    politician_id: string;
    amount: number;
    donor_name: string;
    sector: string;
    pac_id: string;
  }>;

  let moneyEdges = 0;
  for (const ctr of contribs) {
    if (!nodeMap.has(ctr.donor_id)) {
      nodeMap.set(ctr.donor_id, {
        id: ctr.donor_id,
        kind: 'donor',
        label: ctr.donor_name.replace(/\s+PAC.*$/i, ''),
        subtitle: `${ctr.sector} · ${ctr.pac_id}`,
        sector: ctr.sector,
        weight: 14,
        entityId: ctr.donor_id,
      });
    }
    edges.push({
      id: `edge-${ctr.id}`,
      source: ctr.donor_id,
      target: ctr.politician_id,
      layer: 'money',
      label: `$${(ctr.amount / 1000).toFixed(0)}k`,
      weight: Math.max(1, Math.min(6, ctr.amount / 45000)),
      meta: `${ctr.sector} contribution: $${ctr.amount.toLocaleString()}`,
    });
    moneyEdges++;
  }

  // Layer 2 & 3 & 4: Bills, Sponsorships/Lineage, Committees, and Keyword Overlap
  const bills = db
    .prepare(
      `SELECT id, session, bill_number, chamber, title, stage, primary_author, coauthors_json, sponsors_json,
              committees_json, subjects_json, statute_codes, summary, influence_score
       FROM bills
       ${sessionFilter ? 'WHERE session = ?' : ''}
       ORDER BY influence_score DESC
       LIMIT 28`
    )
    .all(...(sessionFilter ? [sessionFilter] : [])) as Array<{
    id: string;
    session: string;
    bill_number: string;
    chamber: Chamber;
    title: string;
    stage: string;
    primary_author: string;
    coauthors_json: string;
    sponsors_json: string;
    committees_json: string;
    subjects_json: string;
    statute_codes: string;
    summary: string;
    influence_score: number;
  }>;

  const billIds = new Set(bills.map((b) => b.id));

  for (const b of bills) {
    nodeMap.set(b.id, {
      id: b.id,
      kind: 'bill',
      label: `${b.session} ${b.bill_number}`,
      subtitle: `${b.stage} · ${b.title.slice(0, 64)}`,
      chamber: b.chamber,
      session: b.session,
      weight: Math.max(10, Math.round(b.influence_score / 4)),
      entityId: b.id,
    });
  }

  let lineageEdges = 0;
  for (const b of bills) {
    const authorId = polByShort.get(b.primary_author);
    if (authorId) {
      edges.push({
        id: `edge-auth-${b.id}-${authorId}`,
        source: authorId,
        target: b.id,
        layer: 'lineage',
        label: 'Author',
        weight: 3,
        meta: `Primary author of ${b.session} ${b.bill_number}`,
      });
      lineageEdges++;
    }
    const sponsors = JSON.parse(b.sponsors_json || '[]') as string[];
    for (const sp of sponsors) {
      const spId = polByShort.get(sp);
      if (spId) {
        edges.push({
          id: `edge-spon-${b.id}-${spId}`,
          source: spId,
          target: b.id,
          layer: 'lineage',
          label: 'Sponsor',
          weight: 2.4,
        });
        lineageEdges++;
      }
    }
    const coauthors = (JSON.parse(b.coauthors_json || '[]') as string[]).slice(0, 5);
    for (const ca of coauthors) {
      const caId = polByShort.get(ca);
      if (caId) {
        edges.push({
          id: `edge-co-${b.id}-${caId}`,
          source: caId,
          target: b.id,
          layer: 'lineage',
          label: 'Co-Author',
          weight: 1.4,
        });
        lineageEdges++;
      }
    }
  }

  // Cross-bill explicit links (part of lineage layer)
  const billLinks = db.prepare(`SELECT id, source_bill_id, target_bill_id, link_type FROM bill_links`).all() as Array<{
    id: string;
    source_bill_id: string;
    target_bill_id: string;
    link_type: string;
  }>;
  for (const l of billLinks) {
    if (billIds.has(l.source_bill_id) && billIds.has(l.target_bill_id)) {
      edges.push({
        id: `edge-${l.id}`,
        source: l.source_bill_id,
        target: l.target_bill_id,
        layer: 'lineage',
        label: l.link_type,
        weight: 2.8,
        meta: `Linked bill relationship: ${l.link_type}`,
      });
      lineageEdges++;
    }
  }

  // Layer 3: Committee Membership & Chair Clusters
  let committeeEdges = 0;
  const comRows = db
    .prepare(`SELECT id, name, chamber, jurisdiction FROM committees`)
    .all() as Array<{ id: string; name: string; chamber: Chamber; jurisdiction: string }>;

  const comByName = new Map<string, string>();
  for (const c of comRows) {
    comByName.set(`${c.chamber}-${c.name}`, c.id);
    nodeMap.set(c.id, {
      id: c.id,
      kind: 'committee',
      label: `${c.chamber} ${c.name}`,
      subtitle: c.jurisdiction.slice(0, 64),
      chamber: c.chamber,
      weight: 15,
      entityId: c.id,
    });
  }

  const memberships = db
    .prepare(`SELECT id, committee_id, politician_id, role FROM committee_memberships`)
    .all() as Array<{ id: string; committee_id: string; politician_id: string; role: string }>;

  for (const m of memberships) {
    if (nodeMap.has(m.committee_id) && nodeMap.has(m.politician_id)) {
      edges.push({
        id: `edge-${m.id}`,
        source: m.politician_id,
        target: m.committee_id,
        layer: 'committee',
        label: m.role,
        weight: m.role === 'Chair' ? 3.5 : m.role === 'Vice-Chair' ? 2.5 : 1.3,
        meta: `${m.role} assignment`,
      });
      committeeEdges++;
    }
  }

  for (const b of bills) {
    const comms = JSON.parse(b.committees_json || '[]') as Array<{ name: string; chamber: Chamber; status: string }>;
    for (const c of comms) {
      const cid = comByName.get(`${c.chamber}-${c.name}`);
      if (cid) {
        edges.push({
          id: `edge-ref-${b.id}-${cid}`,
          source: cid,
          target: b.id,
          layer: 'committee',
          label: 'Referred',
          weight: 2,
          meta: `${c.status}`,
        });
        committeeEdges++;
      }
    }
  }

  // Layer 4: Cross-Bill Keyword Overlap Clusters
  let keywordEdges = 0;
  const tokenCache = bills.map((b) => ({ id: b.id, tokens: new Set(extractBillTokens(b)) }));
  for (let i = 0; i < tokenCache.length; i++) {
    for (let j = i + 1; j < tokenCache.length; j++) {
      const a = tokenCache[i];
      const b = tokenCache[j];
      const shared: string[] = [];
      for (const tok of a.tokens) {
        if (b.tokens.has(tok)) shared.push(tok);
      }
      if (shared.length >= minKeywordOverlap) {
        edges.push({
          id: `edge-kw-${a.id}-${b.id}`,
          source: a.id,
          target: b.id,
          layer: 'keyword',
          label: `${shared.length} shared terms`,
          weight: Math.min(4.5, 1 + shared.length * 0.4),
          meta: `Shared indexed keywords: ${shared.slice(0, 6).join(', ')}`,
        });
        keywordEdges++;
      }
    }
  }

  // Layer 5: Public Testimony & Constituent Sentiment Blocs
  let publicEdges = 0;
  const witSummaryRows = db
    .prepare(
      `SELECT bill_id, position, SUM(is_citizen_self) AS citizen_cnt, COUNT(*) AS total_cnt
       FROM witness_registrations
       GROUP BY bill_id, position`
    )
    .all() as Array<{
    bill_id: string;
    position: 'For' | 'Against' | 'On';
    citizen_cnt: number;
    total_cnt: number;
  }>;

  for (const ws of witSummaryRows) {
    if (!billIds.has(ws.bill_id)) continue;
    const blocId = `pub-${ws.bill_id}-${ws.position}`;
    nodeMap.set(blocId, {
      id: blocId,
      kind: 'public_bloc',
      label: `Witnesses ${ws.position} (${ws.total_cnt})`,
      subtitle: `${ws.citizen_cnt} private citizens · ${ws.total_cnt - ws.citizen_cnt} orgs`,
      weight: Math.min(18, 9 + ws.total_cnt),
      entityId: ws.bill_id,
    });
    edges.push({
      id: `edge-pub-${ws.bill_id}-${ws.position}`,
      source: blocId,
      target: ws.bill_id,
      layer: 'public',
      label: `${ws.position} (${ws.total_cnt})`,
      weight: Math.min(4.5, 1.2 + ws.total_cnt * 0.4),
      meta: `TLO Witness List: ${ws.total_cnt} ${ws.position} (${ws.citizen_cnt} Self)`,
    });
    publicEdges++;
  }

  const commRows = db
    .prepare(
      `SELECT id, bill_id, politician_id, channel, stance, volume_count
       FROM constituent_communications`
    )
    .all() as Array<{
    id: string;
    bill_id: string;
    politician_id: string | null;
    channel: string;
    stance: string;
    volume_count: number;
  }>;

  for (const cr of commRows) {
    if (!billIds.has(cr.bill_id)) continue;
    const blocId = `comm-node-${cr.id}`;
    nodeMap.set(blocId, {
      id: blocId,
      kind: 'public_bloc',
      label: `${cr.channel} (${cr.volume_count})`,
      subtitle: `Constituent stance: ${cr.stance}`,
      weight: Math.min(18, 9 + Math.round(cr.volume_count / 250)),
      entityId: cr.bill_id,
    });
    edges.push({
      id: `edge-comm-bill-${cr.id}`,
      source: blocId,
      target: cr.bill_id,
      layer: 'public',
      label: `${cr.stance} · ${cr.volume_count}`,
      weight: Math.min(4.5, 1.5 + cr.volume_count / 500),
      meta: `${cr.channel}: ${cr.volume_count} constituent contacts`,
    });
    publicEdges++;
    if (cr.politician_id && nodeMap.has(cr.politician_id)) {
      edges.push({
        id: `edge-comm-pol-${cr.id}`,
        source: blocId,
        target: cr.politician_id,
        layer: 'public',
        label: `${cr.volume_count} contacts`,
        weight: Math.min(4, 1.2 + cr.volume_count / 600),
        meta: `District outreach (${cr.stance})`,
      });
      publicEdges++;
    }
  }

  const graph: NetworkGraph = {
    nodes: Array.from(nodeMap.values()),
    edges,
    stats: {
      moneyEdges,
      lineageEdges,
      committeeEdges,
      keywordEdges,
      publicEdges,
    },
  };
  res.json(graph);
});

// 9b. Public Sentiment & Legislative Receptivity Engine
networkRouter.get('/receptivity', (_req, res) => {
  const witTotals = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(is_citizen_self), 0) AS citizens
       FROM witness_registrations`
    )
    .get() as { total: number; citizens: number };

  const commTotal = (
    db
      .prepare(`SELECT COALESCE(SUM(volume_count), 0) AS v FROM constituent_communications`)
      .get() as { v: number }
  ).v;

  // 1. Committee Receptivity Rankings
  const committees = db
    .prepare(
      `SELECT c.id, c.name, c.chamber, p.name AS chairName
       FROM committees c
       LEFT JOIN politicians p ON p.id = c.chair_id`
    )
    .all() as Array<{ id: string; name: string; chamber: Chamber; chairName: string | null }>;

  const allBills = db
    .prepare(
      `SELECT id, stage, amendment_count, committees_json, title, summary, subjects_json, statute_codes
       FROM bills`
    )
    .all() as Array<{
    id: string;
    stage: string;
    amendment_count: number;
    committees_json: string;
    title: string;
    summary: string;
    subjects_json: string;
    statute_codes: string;
  }>;

  const committeeRows = committees.map((c) => {
    const referred = allBills.filter((b) =>
      b.committees_json.toLowerCase().includes(`"name":"${c.name.toLowerCase()}"`)
    );
    const revisedAfterHearing = referred.filter((b) => b.amendment_count >= 2).length;

    const witRows = db
      .prepare(
        `SELECT bill_id, is_citizen_self, position
         FROM witness_registrations
         WHERE LOWER(committee_name) = LOWER(?)`
      )
      .all(c.name) as Array<{ bill_id: string; is_citizen_self: number; position: string }>;

    const citizenSelfWitnesses = witRows.filter((w) => w.is_citizen_self === 1).length;
    const orgWitnesses = witRows.length - citizenSelfWitnesses;

    const opposedBillIds = new Set(
      witRows.filter((w) => w.position === 'Against').map((w) => w.bill_id)
    );
    const stalledWithOpposition = referred.filter(
      (b) => opposedBillIds.has(b.id) && (b.stage === 'Stalled' || b.amendment_count >= 2)
    ).length;

    const constituentVolume = (
      db
        .prepare(
          `SELECT COALESCE(SUM(volume_count), 0) AS v FROM constituent_communications WHERE LOWER(committee_name) = LOWER(?)`
        )
        .get(c.name) as { v: number }
    ).v;

    const revRatio = referred.length > 0 ? (revisedAfterHearing / referred.length) * 45 : 0;
    const citizenRatio =
      witRows.length > 0 ? (citizenSelfWitnesses / witRows.length) * 30 : 0;
    const outreachFactor = Math.min(25, Math.round(constituentVolume / 120));
    const receptivityScore = Number(Math.min(100, revRatio + citizenRatio + outreachFactor).toFixed(1));

    let postureLabel = 'Procedural Gatekeeper';
    if (receptivityScore >= 65) postureLabel = 'High Post-Hearing Revision';
    else if (receptivityScore >= 40) postureLabel = 'Moderately Responsive';

    return {
      committeeId: c.id,
      name: c.name,
      chamber: c.chamber,
      chairName: c.chairName || 'Chair Unassigned',
      referredBills: referred.length,
      revisedAfterHearing,
      stalledWithOpposition,
      citizenSelfWitnesses,
      orgWitnesses,
      constituentVolume,
      receptivityScore,
      postureLabel,
    };
  }).sort((a, b) => b.receptivityScore - a.receptivityScore);

  // 2. Representative Responsiveness Index
  const pols = db
    .prepare(
      `SELECT id, name, short_name, chamber, party, district, leadership_role, total_raised
       FROM politicians`
    )
    .all() as Array<{
    id: string;
    name: string;
    short_name: string;
    chamber: Chamber;
    party: 'R' | 'D';
    district: string;
    leadership_role: string;
    total_raised: number;
  }>;

  const repRows = pols.map((p) => {
    const votes = db
      .prepare(`SELECT party_line FROM votes WHERE politician_id = ?`)
      .all(p.id) as Array<{ party_line: number }>;
    const totalVotes = votes.length;
    const crossAisleVotes = votes.filter((v) => v.party_line === 0).length;
    const crossAislePct = totalVotes > 0 ? Math.round((crossAisleVotes / totalVotes) * 100) : 0;

    const authoredBills = allBills.filter((b) =>
      b.id ? db.prepare(`SELECT 1 FROM bills WHERE id = ? AND primary_author = ?`).get(b.id, p.short_name) : false
    );
    let citizenWitnessExposure = 0;
    for (const ab of authoredBills) {
      const cnt = (
        db
          .prepare(`SELECT COALESCE(SUM(is_citizen_self), 0) AS c FROM witness_registrations WHERE bill_id = ?`)
          .get(ab.id) as { c: number }
      ).c;
      citizenWitnessExposure += cnt;
    }

    const constituentContacts = (
      db
        .prepare(`SELECT COALESCE(SUM(volume_count), 0) AS v FROM constituent_communications WHERE politician_id = ?`)
        .get(p.id) as { v: number }
    ).v;

    const sectorRow = db
      .prepare(
        `SELECT d.sector, SUM(c.amount) AS total
         FROM contributions c
         JOIN donors d ON d.id = c.donor_id
         WHERE c.politician_id = ?
         GROUP BY d.sector
         ORDER BY total DESC
         LIMIT 1`
      )
      .get(p.id) as { sector: string; total: number } | undefined;

    const totalItemized = (
      db
        .prepare(`SELECT COALESCE(SUM(amount), 0) AS t FROM contributions WHERE politician_id = ?`)
        .get(p.id) as { t: number }
    ).t;

    const topDonorSector = sectorRow?.sector ?? 'Unitemized';
    const topSectorSharePct =
      totalItemized > 0 && sectorRow ? Math.round((sectorRow.total / totalItemized) * 100) : 0;

    const score = Number(
      Math.min(
        100,
        crossAislePct * 0.45 +
          Math.min(30, constituentContacts / 50) +
          Math.min(25, citizenWitnessExposure * 4) +
          (100 - topSectorSharePct) * 0.15
      ).toFixed(1)
    );

    let responsivenessSignal = 'Party-Aligned Posture';
    if (score >= 50) responsivenessSignal = 'High Constituent & Cross-Aisle Signal';
    else if (score >= 30) responsivenessSignal = 'Balanced Hearing Exposure';

    return {
      politicianId: p.id,
      name: p.name,
      chamber: p.chamber,
      party: p.party,
      district: p.district,
      leadershipRole: p.leadership_role,
      crossAisleVotes,
      totalVotes,
      crossAislePct,
      citizenWitnessExposure,
      constituentContacts,
      topDonorSector,
      topSectorSharePct,
      responsivenessScore: score,
      responsivenessSignal,
    };
  }).sort((a, b) => b.responsivenessScore - a.responsivenessScore);

  // 3. Policy-Domain Malleability
  const domains = [
    { domain: 'Public School Finance & Teachers', query: '"basic allotment" OR "Teacher Retention"' },
    { domain: 'School Vouchers & Accountability', query: '"Education Freedom Accounts" OR STAAR' },
    { domain: 'ERCOT Grid, Nuclear & AI Loads', query: 'ERCOT OR nuclear OR "data center"' },
    { domain: 'Property Tax & Homestead Relief', query: 'homestead OR appraisal OR compression' },
    { domain: 'Water Infrastructure & Rural EMS', query: 'water OR desalination OR ambulance' },
    { domain: 'Regulatory Efficiency', query: 'regulatory OR "Administrative Code"' },
  ];

  const policies = domains.map((d) => {
    const fts = buildSafeFtsQuery(d.query);
    let matchedBills: Array<{ id: string; amendment_count: number }> = [];
    try {
      matchedBills = db
        .prepare(
          `SELECT b.id, b.amendment_count
           FROM bills_fts
           JOIN bills b ON b.id = bills_fts.bill_id
           WHERE bills_fts MATCH ?`
        )
        .all(fts) as Array<{ id: string; amendment_count: number }>;
    } catch {
      matchedBills = [];
    }

    const billCount = matchedBills.length;
    const amendedCount = matchedBills.filter((b) => b.amendment_count >= 2).length;
    const amendedRatePct = billCount > 0 ? Math.round((amendedCount / billCount) * 100) : 0;

    let forWit = 0;
    let againstWit = 0;
    let totalWit = 0;
    let constituentVolume = 0;

    for (const mb of matchedBills) {
      const ws = db
        .prepare(`SELECT position FROM witness_registrations WHERE bill_id = ?`)
        .all(mb.id) as Array<{ position: string }>;
      forWit += ws.filter((w) => w.position === 'For').length;
      againstWit += ws.filter((w) => w.position === 'Against').length;
      totalWit += ws.length;

      const cv = (
        db
          .prepare(`SELECT COALESCE(SUM(volume_count), 0) AS v FROM constituent_communications WHERE bill_id = ?`)
          .get(mb.id) as { v: number }
      ).v;
      constituentVolume += cv;
    }

    const citizenForPct = totalWit > 0 ? Math.round((forWit / totalWit) * 100) : 0;
    const citizenAgainstPct = totalWit > 0 ? Math.round((againstWit / totalWit) * 100) : 0;

    let malleabilityLabel = 'Stable / Party Consensus';
    if (amendedRatePct >= 60 && againstWit > 0) malleabilityLabel = 'High Amendment Contestation';
    else if (amendedRatePct >= 50) malleabilityLabel = 'Iterative Committee Rewrites';

    return {
      domain: d.domain,
      query: d.query,
      billCount,
      amendedRatePct,
      citizenForPct,
      citizenAgainstPct,
      constituentVolume,
      malleabilityLabel,
    };
  });

  const recentCommunications = db
    .prepare(
      `SELECT c.id, c.bill_id AS billId, b.bill_number AS billNumber, b.session,
              c.politician_id AS politicianId, p.name AS politicianName,
              c.committee_name AS committeeName, c.channel, c.stance,
              c.volume_count AS volumeCount, c.summary, c.topic_keywords AS topicKeywords,
              c.logged_date AS loggedDate
       FROM constituent_communications c
       JOIN bills b ON b.id = c.bill_id
       LEFT JOIN politicians p ON p.id = c.politician_id
       ORDER BY c.logged_date DESC
       LIMIT 30`
    )
    .all();

  res.json({
    totals: {
      witnessRegistrations: witTotals.total,
      citizenSelfCount: witTotals.citizens,
      orgWitnessCount: witTotals.total - witTotals.citizens,
      constituentContacts: commTotal,
    },
    committees: committeeRows,
    representatives: repRows,
    policies,
    recentCommunications,
  });
});

networkRouter.post('/constituent-feedback', (req, res) => {
  const {
    billId,
    politicianId = null,
    committeeName = '',
    channel = 'District Call Log',
    stance = 'Amend / Concern',
    volumeCount = 1,
    summary,
    topicKeywords = '',
  } = req.body ?? {};

  if (!billId || !summary) {
    return res.status(400).json({ error: 'billId and summary are required' });
  }

  const id = `comm-${Date.now()}`;
  const loggedDate = new Date().toISOString().slice(0, 10);

  db.prepare(
    `INSERT INTO constituent_communications
     (id, bill_id, politician_id, committee_name, channel, stance, volume_count, summary, topic_keywords, logged_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    billId,
    politicianId || null,
    committeeName,
    channel,
    stance,
    Math.max(1, Number(volumeCount) || 1),
    summary,
    topicKeywords,
    loggedDate
  );

  res.status(201).json({ id });
});

