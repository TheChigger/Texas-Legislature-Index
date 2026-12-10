import { Router } from 'express';
import { buildSafeFtsQuery, db, getDbMutationVersion, isProceduralCommittee, parseExactFtsQuery } from '../db.ts';
import type { Chamber, NetworkEdge, NetworkGraph, NetworkNode } from '../../types.ts';
import { computeKeywordOverlaps } from './shared.ts';

export const networkRouter = Router();

interface NetworkBillRow {
  id: string;
  session: string;
  bill_number: string;
  chamber: Chamber;
  title: string;
  stage: string;
  influence_score: number;
}

// 9. Real TLO Legislative Network Graph (Sponsorships, Companions/Related, Committees, Public Witnesses)
networkRouter.get('/network', (req, res) => {
  const sessionFilter = String(req.query.session ?? '').trim();
  const query = String(req.query.q ?? '').trim();
  const focusId = String(req.query.focusId ?? '').trim();
  const limit = Math.min(Math.max(Number(req.query.limit ?? 18) || 18, 5), 30);

  const nodeMap = new Map<string, NetworkNode>();
  const edges: NetworkEdge[] = [];
  const edgeIds = new Set<string>();

  const pushEdge = (edge: NetworkEdge): boolean => {
    if (edgeIds.has(edge.id)) return false;
    edgeIds.add(edge.id);
    edges.push(edge);
    return true;
  };

  let bills: NetworkBillRow[] = [];
  let totalMatchingBills = 0;
  let focusLabel = sessionFilter ? `Top ${sessionFilter} Legislation` : 'Top Indexed Legislation';
  const relatedEdgeMeta = new Map<string, { label: string; meta: string; weight: number }>();

  // 1) Resolve seed bills from focusId, search query, or top session bills
  if (focusId) {
    const focusBill = db
      .prepare(`SELECT id, session, bill_number, chamber, title, stage, influence_score FROM bills WHERE id = ?`)
      .get(focusId) as NetworkBillRow | undefined;

    if (focusBill) {
      focusLabel = `${focusBill.session} ${focusBill.bill_number}`;
      const chosenIds = new Set<string>([focusBill.id]);
      bills.push(focusBill);

      const compLinks = db
        .prepare(
          `SELECT CASE WHEN source_bill_id = ? THEN target_bill_id ELSE source_bill_id END AS other_id
           FROM bill_links
           WHERE (source_bill_id = ? OR target_bill_id = ?) AND link_type = 'Companion'`
        )
        .all(focusBill.id, focusBill.id, focusBill.id) as Array<{ other_id: string }>;

      for (const cl of compLinks) {
        if (chosenIds.size >= limit || chosenIds.has(cl.other_id)) continue;
        const row = db
          .prepare(`SELECT id, session, bill_number, chamber, title, stage, influence_score FROM bills WHERE id = ?`)
          .get(cl.other_id) as NetworkBillRow | undefined;
        if (row) {
          chosenIds.add(row.id);
          bills.push(row);
        }
      }

      const overlaps = computeKeywordOverlaps(focusBill.id);
      for (const ov of overlaps) {
        if (chosenIds.size >= limit || chosenIds.has(ov.billId)) continue;
        const row = db
          .prepare(`SELECT id, session, bill_number, chamber, title, stage, influence_score FROM bills WHERE id = ?`)
          .get(ov.billId) as NetworkBillRow | undefined;
        if (row) {
          chosenIds.add(row.id);
          bills.push(row);
          const reasons = ov.matchReasons?.slice(0, 2).join(' · ') || ov.sharedKeywords.slice(0, 3).join(', ');
          relatedEdgeMeta.set(row.id, {
            label: ov.matchReasons?.[0] || 'Related',
            meta: reasons ? `Related: ${reasons}` : `Weighted match score ${ov.weightedScore ?? ov.overlapScore}`,
            weight: Math.min(3.8, Math.max(1.4, (ov.weightedScore ?? ov.overlapScore) / 40)),
          });
        }
      }
      totalMatchingBills = bills.length;
    } else {
      const focusPol = db
        .prepare(`SELECT id, name, short_name, chamber, district, party FROM politicians WHERE id = ?`)
        .get(focusId) as
        | { id: string; name: string; short_name: string; chamber: Chamber; district: string; party: 'R' | 'D' }
        | undefined;

      if (focusPol) {
        focusLabel = `${focusPol.name}${sessionFilter ? ` (${sessionFilter})` : ''}`;
        const whereSession = sessionFilter ? 'AND b.session = ?' : '';
        const params = sessionFilter ? [focusPol.id, sessionFilter] : [focusPol.id];

        totalMatchingBills = (
          db
            .prepare(
              `SELECT COUNT(DISTINCT b.id) AS cnt
               FROM bill_sponsorships bs
               JOIN bills b ON b.id = bs.bill_id
               WHERE bs.politician_id = ? ${whereSession}`
            )
            .get(...params) as { cnt: number }
        ).cnt;

        bills = db
          .prepare(
            `SELECT b.id, b.session, b.bill_number, b.chamber, b.title, b.stage, b.influence_score
             FROM bill_sponsorships bs
             JOIN bills b ON b.id = bs.bill_id
             WHERE bs.politician_id = ? ${whereSession}
             GROUP BY b.id
             ORDER BY MIN(CASE bs.role WHEN 'primary_author' THEN 1 WHEN 'sponsor' THEN 2 WHEN 'coauthor' THEN 3 ELSE 4 END) ASC,
                      b.session DESC, b.influence_score DESC
             LIMIT ?`
          )
          .all(...params, limit) as NetworkBillRow[];
      }
    }
  }

  if (bills.length === 0 && query) {
    const cleanQ = query.trim();
    const billNumMatch = cleanQ.match(/^(?:(\d{2}[R1-4])\s*[- ]?\s*)?([HS][BJR]{1,2})\s*0*(\d+)$/i);

    if (billNumMatch) {
      const explicitSess = billNumMatch[1]?.toUpperCase() || sessionFilter;
      const normBill = `${billNumMatch[2].toUpperCase()} ${parseInt(billNumMatch[3], 10)}`;
      const exactBill = db
        .prepare(
          `SELECT id, session, bill_number, chamber, title, stage, influence_score
           FROM bills
           WHERE UPPER(bill_number) = ? ${explicitSess ? 'AND session = ?' : ''}
           ORDER BY session DESC LIMIT 1`
        )
        .get(...(explicitSess ? [normBill, explicitSess] : [normBill])) as NetworkBillRow | undefined;

      if (exactBill) {
        focusLabel = `${exactBill.session} ${exactBill.bill_number}`;
        bills = [exactBill];
        const chosenIds = new Set<string>([exactBill.id]);

        const compLinks = db
          .prepare(
            `SELECT CASE WHEN source_bill_id = ? THEN target_bill_id ELSE source_bill_id END AS other_id
             FROM bill_links
             WHERE (source_bill_id = ? OR target_bill_id = ?) AND link_type = 'Companion'`
          )
          .all(exactBill.id, exactBill.id, exactBill.id) as Array<{ other_id: string }>;
        for (const cl of compLinks) {
          if (chosenIds.size >= limit || chosenIds.has(cl.other_id)) continue;
          const row = db
            .prepare(`SELECT id, session, bill_number, chamber, title, stage, influence_score FROM bills WHERE id = ?`)
            .get(cl.other_id) as NetworkBillRow | undefined;
          if (row) {
            chosenIds.add(row.id);
            bills.push(row);
          }
        }
        for (const ov of computeKeywordOverlaps(exactBill.id)) {
          if (chosenIds.size >= limit || chosenIds.has(ov.billId)) continue;
          const row = db
            .prepare(`SELECT id, session, bill_number, chamber, title, stage, influence_score FROM bills WHERE id = ?`)
            .get(ov.billId) as NetworkBillRow | undefined;
          if (row) {
            chosenIds.add(row.id);
            bills.push(row);
            relatedEdgeMeta.set(row.id, {
              label: ov.matchReasons?.[0] || 'Related',
              meta: ov.matchReasons?.slice(0, 2).join(' · ') || 'Related policy',
              weight: Math.min(3.8, Math.max(1.4, (ov.weightedScore ?? ov.overlapScore) / 40)),
            });
          }
        }
        totalMatchingBills = bills.length;
      }
    }

    if (bills.length === 0) {
      const polMatch = db
        .prepare(
          `SELECT id, name, short_name FROM politicians
           WHERE LOWER(short_name) = LOWER(?) OR LOWER(name) LIKE LOWER(?)
           ORDER BY CASE WHEN LOWER(short_name) = LOWER(?) THEN 0 ELSE 1 END, bills_authored DESC
           LIMIT 1`
        )
        .get(cleanQ, `%${cleanQ}%`, cleanQ) as { id: string; name: string; short_name: string } | undefined;

      if (polMatch && cleanQ.split(/\s+/).length <= 3) {
        const whereSession = sessionFilter ? 'AND b.session = ?' : '';
        const params = sessionFilter ? [polMatch.id, sessionFilter] : [polMatch.id];
        const cnt = (
          db
            .prepare(
              `SELECT COUNT(DISTINCT b.id) AS cnt
               FROM bill_sponsorships bs JOIN bills b ON b.id = bs.bill_id
               WHERE bs.politician_id = ? ${whereSession}`
            )
            .get(...params) as { cnt: number }
        ).cnt;

        if (cnt > 0) {
          focusLabel = `${polMatch.name}${sessionFilter ? ` (${sessionFilter})` : ''}`;
          totalMatchingBills = cnt;
          bills = db
            .prepare(
              `SELECT b.id, b.session, b.bill_number, b.chamber, b.title, b.stage, b.influence_score
               FROM bill_sponsorships bs
               JOIN bills b ON b.id = bs.bill_id
               WHERE bs.politician_id = ? ${whereSession}
               GROUP BY b.id
               ORDER BY MIN(CASE bs.role WHEN 'primary_author' THEN 1 WHEN 'sponsor' THEN 2 WHEN 'coauthor' THEN 3 ELSE 4 END) ASC,
                        b.session DESC, b.influence_score DESC
               LIMIT ?`
            )
            .all(...params, limit) as NetworkBillRow[];
        }
      }
    }

    if (bills.length === 0) {
      const comMatch = db
        .prepare(
          `SELECT committee_name, chamber, COUNT(*) AS cnt
           FROM bill_committees
           WHERE LOWER(committee_name) LIKE LOWER(?)
           GROUP BY committee_name, chamber
           ORDER BY cnt DESC LIMIT 1`
        )
        .get(`%${cleanQ}%`) as { committee_name: string; chamber: string; cnt: number } | undefined;

      if (comMatch && cleanQ.length >= 4) {
        const whereSession = sessionFilter ? 'AND b.session = ?' : '';
        const params = sessionFilter
          ? [comMatch.committee_name, sessionFilter]
          : [comMatch.committee_name];
        const cnt = (
          db
            .prepare(
              `SELECT COUNT(DISTINCT b.id) AS cnt
               FROM bill_committees bc JOIN bills b ON b.id = bc.bill_id
               WHERE bc.committee_name = ? ${whereSession}`
            )
            .get(...params) as { cnt: number }
        ).cnt;

        if (cnt > 0) {
          focusLabel = `${comMatch.committee_name} Committee${sessionFilter ? ` (${sessionFilter})` : ''}`;
          totalMatchingBills = cnt;
          bills = db
            .prepare(
              `SELECT b.id, b.session, b.bill_number, b.chamber, b.title, b.stage, b.influence_score
               FROM bill_committees bc
               JOIN bills b ON b.id = bc.bill_id
               WHERE bc.committee_name = ? ${whereSession}
               GROUP BY b.id
               ORDER BY b.influence_score DESC, b.session DESC
               LIMIT ?`
            )
            .all(...params, limit) as NetworkBillRow[];
        }
      }
    }

    if (bills.length === 0) {
      const parsed = parseExactFtsQuery(cleanQ);
      const ftsQuery = parsed.ftsQuery;
      if (ftsQuery) {
        const whereSession = sessionFilter ? 'AND b.session = ?' : '';
        const params = sessionFilter ? [ftsQuery, sessionFilter] : [ftsQuery];
        try {
          if (parsed.needsPostFilter) {
            const candRows = db
              .prepare(
                `SELECT b.id, b.session, b.bill_number, b.chamber, b.title, b.summary, b.subjects_json, b.full_text, b.stage, b.influence_score
                 FROM bills_fts f
                 JOIN bills b ON b.rowid = f.rowid
                 WHERE bills_fts MATCH ? ${whereSession}
                 ORDER BY b.influence_score DESC, bm25(bills_fts) ASC
                 LIMIT 2000`
              )
              .all(...params) as Array<NetworkBillRow & { summary: string; subjects_json: string; full_text: string }>;

            const matched = candRows.filter((r) =>
              parsed.matchesText(`${r.bill_number} ${r.title} ${r.summary} ${r.subjects_json} ${r.full_text}`)
            );
            totalMatchingBills = matched.length;
            bills = matched.slice(0, limit);
          } else {
            totalMatchingBills = (
              db
                .prepare(
                  `SELECT COUNT(*) AS cnt
                   FROM bills_fts f
                   JOIN bills b ON b.rowid = f.rowid
                   WHERE bills_fts MATCH ? ${whereSession}`
                )
                .get(...params) as { cnt: number }
            ).cnt;

            bills = db
              .prepare(
                `SELECT b.id, b.session, b.bill_number, b.chamber, b.title, b.stage, b.influence_score
                 FROM bills_fts f
                 JOIN bills b ON b.rowid = f.rowid
                 WHERE bills_fts MATCH ? ${whereSession}
                 ORDER BY b.influence_score DESC, bm25(bills_fts) ASC
                 LIMIT ?`
              )
              .all(...params, limit) as NetworkBillRow[];
          }

          focusLabel = `Topic: "${cleanQ}"${sessionFilter ? ` (${sessionFilter})` : ''}`;
        } catch {
          bills = [];
        }
      }
    }
  }

  if (bills.length === 0 && !query) {
    const whereSession = sessionFilter ? 'WHERE session = ?' : '';
    const params = sessionFilter ? [sessionFilter] : [];
    totalMatchingBills = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM bills ${whereSession}`).get(...params) as { cnt: number }
    ).cnt;
    bills = db
      .prepare(
        `SELECT id, session, bill_number, chamber, title, stage, influence_score
         FROM bills
         ${whereSession}
         ORDER BY influence_score DESC, action_count DESC
         LIMIT ?`
      )
      .all(...params, limit) as NetworkBillRow[];
  }

  const billIds = bills.map((b) => b.id);
  const billIdSet = new Set(billIds);

  for (const b of bills) {
    nodeMap.set(b.id, {
      id: b.id,
      kind: 'bill',
      label: `${b.session} ${b.bill_number}`,
      subtitle: `${b.stage} · ${b.title.slice(0, 220)}`,
      chamber: b.chamber,
      session: b.session,
      weight: Math.max(10, Math.round(b.influence_score / 4)),
      entityId: b.id,
    });
  }

  let sponsorshipEdges = 0;
  let companionEdges = 0;
  let committeeEdges = 0;
  let publicEdges = 0;

  if (billIds.length > 0) {
    const placeholders = billIds.map(() => '?').join(',');

    // Layer 1: Real Co-Sponsorships from normalized FK table bill_sponsorships
    const sponRows = db
      .prepare(
        `SELECT bs.bill_id, bs.politician_id, bs.role,
                p.name, p.short_name, p.chamber, p.district, p.party, p.bills_authored
         FROM bill_sponsorships bs
         JOIN politicians p ON p.id = bs.politician_id
         WHERE bs.bill_id IN (${placeholders})
         ORDER BY CASE bs.role WHEN 'primary_author' THEN 1 WHEN 'sponsor' THEN 2 WHEN 'coauthor' THEN 3 ELSE 4 END`
      )
      .all(...billIds) as Array<{
      bill_id: string;
      politician_id: string;
      role: 'primary_author' | 'coauthor' | 'sponsor' | 'cosponsor';
      name: string;
      short_name: string;
      chamber: Chamber;
      district: string;
      party: 'R' | 'D';
      bills_authored: number;
    }>;

    const coauthorCountByBill = new Map<string, number>();
    for (const s of sponRows) {
      if (s.role === 'coauthor' || s.role === 'cosponsor') {
        const cur = coauthorCountByBill.get(s.bill_id) ?? 0;
        if (cur >= 4 && s.politician_id !== focusId) continue;
        coauthorCountByBill.set(s.bill_id, cur + 1);
      }

      if (!nodeMap.has(s.politician_id)) {
        nodeMap.set(s.politician_id, {
          id: s.politician_id,
          kind: 'politician',
          label: s.name,
          subtitle: `${s.party} · ${s.chamber}${s.district ? ` · ${s.district}` : ''}`,
          party: s.party,
          chamber: s.chamber,
          weight: Math.min(20, Math.max(10, Math.round(10 + Math.sqrt(s.bills_authored || 1)))),
          entityId: s.politician_id,
        });
      }

      const roleLabel =
        s.role === 'primary_author'
          ? 'Author'
          : s.role === 'sponsor'
            ? 'Sponsor'
            : s.role === 'coauthor'
              ? 'Co-Author'
              : 'Co-Sponsor';

      if (
        pushEdge({
          id: `edge-spon-${s.bill_id}-${s.politician_id}-${s.role}`,
          source: s.politician_id,
          target: s.bill_id,
          layer: 'sponsorship',
          label: roleLabel,
          weight: s.role === 'primary_author' ? 3.2 : s.role === 'sponsor' ? 2.4 : 1.4,
          meta: `${roleLabel} (${s.chamber})`,
        })
      ) {
        sponsorshipEdges++;
      }
    }

    // Layer 2: Official TLO Companions + Focal Bill Related Matches
    const linkRows = db
      .prepare(
        `SELECT id, source_bill_id, target_bill_id, link_type
         FROM bill_links
         WHERE source_bill_id IN (${placeholders}) AND target_bill_id IN (${placeholders})`
      )
      .all(...billIds, ...billIds) as Array<{
      id: string;
      source_bill_id: string;
      target_bill_id: string;
      link_type: string;
    }>;

    for (const l of linkRows) {
      if (
        pushEdge({
          id: `edge-link-${l.id}`,
          source: l.source_bill_id,
          target: l.target_bill_id,
          layer: 'companion',
          label: l.link_type,
          weight: 3.0,
          meta: `Official TLO ${l.link_type} bill`,
        })
      ) {
        companionEdges++;
      }
    }

    const primaryFocalBillId = bills[0]?.id;
    if (primaryFocalBillId && relatedEdgeMeta.size > 0) {
      for (const [otherBillId, info] of relatedEdgeMeta.entries()) {
        if (!billIdSet.has(otherBillId)) continue;
        const alreadyLinked = edges.some(
          (e) =>
            e.layer === 'companion' &&
            ((e.source === primaryFocalBillId && e.target === otherBillId) ||
              (e.source === otherBillId && e.target === primaryFocalBillId))
        );
        if (alreadyLinked) continue;
        if (
          pushEdge({
            id: `edge-rel-${primaryFocalBillId}-${otherBillId}`,
            source: primaryFocalBillId,
            target: otherBillId,
            layer: 'companion',
            label: info.label,
            weight: info.weight,
            meta: info.meta,
          })
        ) {
          companionEdges++;
        }
      }
    }

    // Layer 3: Real TLO Committee Referrals from normalized bill_committees
    const comRows = db
      .prepare(
        `SELECT bill_id, committee_name, chamber, status, aye_votes, nay_votes
         FROM bill_committees
         WHERE bill_id IN (${placeholders})`
      )
      .all(...billIds) as Array<{
      bill_id: string;
      committee_name: string;
      chamber: Chamber;
      status: string;
      aye_votes: number;
      nay_votes: number;
    }>;

    for (const c of comRows) {
      if (isProceduralCommittee(c.committee_name)) continue;
      const comNodeId = `com-${c.chamber.toLowerCase()}-${c.committee_name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      if (!nodeMap.has(comNodeId)) {
        nodeMap.set(comNodeId, {
          id: comNodeId,
          kind: 'committee',
          label: `${c.chamber} ${c.committee_name}`,
          subtitle: `Standing Committee (${c.chamber})`,
          chamber: c.chamber,
          weight: 14,
          entityId: c.committee_name,
        });
      }
      const voteMeta =
        c.aye_votes > 0 || c.nay_votes > 0 ? ` · Vote ${c.aye_votes}-${c.nay_votes}` : '';
      if (
        pushEdge({
          id: `edge-com-${c.bill_id}-${comNodeId}`,
          source: comNodeId,
          target: c.bill_id,
          layer: 'committee',
          label: c.status || 'Referred',
          weight: 2.0,
          meta: `${c.chamber} ${c.committee_name}: ${c.status || 'Referred'}${voteMeta}`,
        })
      ) {
        committeeEdges++;
      }
    }

    // Layer 4: Real TLO Public Witness Registrations
    const witRows = db
      .prepare(
        `SELECT bill_id, position, SUM(is_citizen_self) AS citizen_cnt, COUNT(*) AS total_cnt
         FROM witness_registrations
         WHERE bill_id IN (${placeholders})
         GROUP BY bill_id, position`
      )
      .all(...billIds) as Array<{
      bill_id: string;
      position: 'For' | 'Against' | 'On';
      citizen_cnt: number;
      total_cnt: number;
    }>;

    for (const ws of witRows) {
      const blocId = `pub-${ws.bill_id}-${ws.position}`;
      nodeMap.set(blocId, {
        id: blocId,
        kind: 'public_bloc',
        label: `Witnesses ${ws.position} (${ws.total_cnt})`,
        subtitle: `${ws.citizen_cnt} private citizens · ${ws.total_cnt - ws.citizen_cnt} orgs`,
        weight: Math.min(18, 9 + Math.round(Math.sqrt(ws.total_cnt))),
        entityId: ws.bill_id,
      });
      if (
        pushEdge({
          id: `edge-pub-${ws.bill_id}-${ws.position}`,
          source: blocId,
          target: ws.bill_id,
          layer: 'public',
          label: `${ws.position} (${ws.total_cnt})`,
          weight: Math.min(4.2, 1.2 + Math.log2(ws.total_cnt + 1) * 0.5),
          meta: `TLO Witness List: ${ws.total_cnt} ${ws.position} (${ws.citizen_cnt} Self)`,
        })
      ) {
        publicEdges++;
      }
    }
  }

  const connectedIds = new Set<string>();
  for (const e of edges) {
    connectedIds.add(e.source);
    connectedIds.add(e.target);
  }
  const nodes = Array.from(nodeMap.values()).filter(
    (n) => connectedIds.has(n.id) || n.id === focusId || n.kind === 'bill'
  );

  const graph: NetworkGraph = {
    nodes,
    edges,
    focusLabel,
    totalMatchingBills,
    stats: {
      sponsorshipEdges,
      companionEdges,
      committeeEdges,
      publicEdges,
    },
  };
  res.json(graph);
});

// 9b. Public Sentiment & Legislative Receptivity Engine
const RECEPTIVITY_CACHE_TTL_MS = 5 * 60 * 1000;
let receptivityCache: { version: number; expiresAt: number; payload: Record<string, unknown> } | null = null;

networkRouter.get('/receptivity', (_req, res) => {
  const currentVersion = getDbMutationVersion();
  const nowMs = Date.now();
  if (receptivityCache && receptivityCache.version === currentVersion && receptivityCache.expiresAt > nowMs) {
    return res.json(receptivityCache.payload);
  }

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

  // Pre-aggregate witness stats per bill once (used by committees & policy domains)
  const witByBillRows = db
    .prepare(
      `SELECT bill_id AS billId,
              COUNT(*) AS totalWit,
              SUM(CASE WHEN position = 'For' THEN 1 ELSE 0 END) AS forWit,
              SUM(CASE WHEN position = 'Against' THEN 1 ELSE 0 END) AS againstWit
       FROM witness_registrations
       GROUP BY bill_id`
    )
    .all() as Array<{ billId: string; totalWit: number; forWit: number; againstWit: number }>;
  const witByBill = new Map(witByBillRows.map((r) => [r.billId, r]));

  const commByBillRows = db
    .prepare(
      `SELECT bill_id AS billId, COALESCE(SUM(volume_count), 0) AS vol
       FROM constituent_communications
       GROUP BY bill_id`
    )
    .all() as Array<{ billId: string; vol: number }>;
  const commByBill = new Map(commByBillRows.map((r) => [r.billId, r.vol]));

  // 1. Committee Receptivity Rankings (derived from real TLO bill_committees + witness_registrations)
  const comBillStatsRows = db
    .prepare(
      `SELECT bc.committee_name AS name,
              bc.chamber AS chamber,
              COUNT(*) AS referredBills,
              SUM(CASE WHEN b.amendment_count >= 2 THEN 1 ELSE 0 END) AS revisedAfterHearing
       FROM bill_committees bc
       JOIN bills b ON b.id = bc.bill_id
       GROUP BY bc.committee_name, bc.chamber
       HAVING COUNT(*) >= 25`
    )
    .all() as Array<{ name: string; chamber: Chamber; referredBills: number; revisedAfterHearing: number }>;

  const comWitStatsRows = db
    .prepare(
      `SELECT LOWER(committee_name) AS comKey,
              chamber,
              COUNT(*) AS totalWit,
              COALESCE(SUM(is_citizen_self), 0) AS citizenSelf
       FROM witness_registrations
       GROUP BY LOWER(committee_name), chamber`
    )
    .all() as Array<{ comKey: string; chamber: Chamber; totalWit: number; citizenSelf: number }>;
  const comWitStats = new Map(comWitStatsRows.map((r) => [`${r.chamber}::${r.comKey}`, r]));

  const comStalledOppRows = db
    .prepare(
      `SELECT LOWER(bc.committee_name) AS comKey,
              bc.chamber AS chamber,
              COUNT(DISTINCT bc.bill_id) AS stalledWithOpp
       FROM bill_committees bc
       JOIN bills b ON b.id = bc.bill_id
       WHERE (b.stage = 'Stalled' OR b.amendment_count >= 2)
         AND EXISTS (
           SELECT 1 FROM witness_registrations w
           WHERE w.bill_id = bc.bill_id
             AND LOWER(w.committee_name) = LOWER(bc.committee_name)
             AND w.position = 'Against'
         )
       GROUP BY LOWER(bc.committee_name), bc.chamber`
    )
    .all() as Array<{ comKey: string; chamber: Chamber; stalledWithOpp: number }>;
  const comStalledOpp = new Map(comStalledOppRows.map((r) => [`${r.chamber}::${r.comKey}`, r.stalledWithOpp]));

  const comCommRows = db
    .prepare(
      `SELECT LOWER(committee_name) AS comKey, COALESCE(SUM(volume_count), 0) AS vol
       FROM constituent_communications
       WHERE committee_name != ''
       GROUP BY LOWER(committee_name)`
    )
    .all() as Array<{ comKey: string; vol: number }>;
  const comComm = new Map(comCommRows.map((r) => [r.comKey, r.vol]));

  const committeeRows = comBillStatsRows
    .filter((c) => !isProceduralCommittee(c.name))
    .map((c) => {
      const nameLower = c.name.toLowerCase();
      const chKey = `${c.chamber}::${nameLower}`;
      const referredBills = c.referredBills;
      const revisedAfterHearing = c.revisedAfterHearing;

      const wStat = comWitStats.get(chKey);
      const totalWit = wStat?.totalWit ?? 0;
      const citizenSelfWitnesses = wStat?.citizenSelf ?? 0;
      const orgWitnesses = Math.max(0, totalWit - citizenSelfWitnesses);
      const stalledWithOpposition = comStalledOpp.get(chKey) ?? 0;
      const constituentVolume = comComm.get(nameLower) ?? 0;

      const revRatio = referredBills > 0 ? (revisedAfterHearing / referredBills) * 55 : 0;
      const citizenRatio = totalWit > 0 ? (citizenSelfWitnesses / totalWit) * 35 : 0;
      const outreachFactor = Math.min(10, Math.round(constituentVolume / 100));
      const receptivityScore = Number(Math.min(100, revRatio + citizenRatio + outreachFactor).toFixed(1));

      let postureLabel = 'Low Post-Hearing Revision';
      if (receptivityScore >= 50) postureLabel = 'High Post-Hearing Revision';
      else if (receptivityScore >= 30) postureLabel = 'Moderately Responsive';

      return {
        committeeId: `com-${c.chamber.toLowerCase()}-${nameLower.replace(/[^a-z0-9]+/g, '-')}`,
        name: c.name,
        chamber: c.chamber,
        chairName: `${c.chamber} Standing Committee`,
        referredBills,
        revisedAfterHearing,
        stalledWithOpposition,
        citizenSelfWitnesses,
        orgWitnesses,
        constituentVolume,
        receptivityScore,
        postureLabel,
      };
    })
    .sort((a, b) => b.receptivityScore - a.receptivityScore);

  // 2. Representative Responsiveness Index (pre-aggregated via FK join tables — zero N+1 loops)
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

  const votesByPolRows = db
    .prepare(
      `SELECT politician_id AS polId,
              COUNT(*) AS totalVotes,
              SUM(CASE WHEN party_line = 0 THEN 1 ELSE 0 END) AS crossAisleVotes
       FROM votes
       GROUP BY politician_id`
    )
    .all() as Array<{ polId: string; totalVotes: number; crossAisleVotes: number }>;
  const votesByPol = new Map(votesByPolRows.map((r) => [r.polId, r]));

  const citizenExpByPolRows = db
    .prepare(
      `SELECT bs.politician_id AS polId,
              COALESCE(SUM(w.is_citizen_self), 0) AS citizenExposure
       FROM bill_sponsorships bs
       JOIN witness_registrations w ON w.bill_id = bs.bill_id
       WHERE bs.role = 'primary_author'
       GROUP BY bs.politician_id`
    )
    .all() as Array<{ polId: string; citizenExposure: number }>;
  const citizenExpByPol = new Map(citizenExpByPolRows.map((r) => [r.polId, r.citizenExposure]));

  const commByPolRows = db
    .prepare(
      `SELECT politician_id AS polId, COALESCE(SUM(volume_count), 0) AS vol
       FROM constituent_communications
       WHERE politician_id IS NOT NULL
       GROUP BY politician_id`
    )
    .all() as Array<{ polId: string; vol: number }>;
  const commByPol = new Map(commByPolRows.map((r) => [r.polId, r.vol]));

  const sectorByPolRows = db
    .prepare(
      `SELECT c.politician_id AS polId, d.sector, SUM(c.amount) AS total
       FROM contributions c
       JOIN donors d ON d.id = c.donor_id
       GROUP BY c.politician_id, d.sector`
    )
    .all() as Array<{ polId: string; sector: string; total: number }>;
  const donorStatsByPol = new Map<string, { totalItemized: number; topSector: string; topAmount: number }>();
  for (const r of sectorByPolRows) {
    const cur = donorStatsByPol.get(r.polId) ?? { totalItemized: 0, topSector: 'Unitemized', topAmount: 0 };
    cur.totalItemized += r.total;
    if (r.total > cur.topAmount) {
      cur.topAmount = r.total;
      cur.topSector = r.sector;
    }
    donorStatsByPol.set(r.polId, cur);
  }

  const repRows = pols
    .map((p) => {
      const vStat = votesByPol.get(p.id);
      const totalVotes = vStat?.totalVotes ?? 0;
      const crossAisleVotes = vStat?.crossAisleVotes ?? 0;
      const crossAislePct = totalVotes > 0 ? Math.round((crossAisleVotes / totalVotes) * 100) : 0;

      const citizenWitnessExposure = citizenExpByPol.get(p.id) ?? 0;
      const constituentContacts = commByPol.get(p.id) ?? 0;

      const donorStat = donorStatsByPol.get(p.id);
      const topDonorSector = donorStat?.topSector ?? 'No TEC Data';
      const topSectorSharePct =
        donorStat && donorStat.totalItemized > 0
          ? Math.round((donorStat.topAmount / donorStat.totalItemized) * 100)
          : 0;

      const score = Number(
        Math.min(
          100,
          crossAislePct * 0.35 +
            Math.min(25, constituentContacts / 50) +
            Math.min(60, Math.round(Math.log2(citizenWitnessExposure + 1) * 6.5))
        ).toFixed(1)
      );

      let responsivenessSignal = 'Limited Hearing Data';
      if (score >= 45) responsivenessSignal = 'High Citizen Hearing Exposure';
      else if (score >= 25) responsivenessSignal = 'Moderate Hearing Exposure';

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
    })
    .sort((a, b) => b.responsivenessScore - a.responsivenessScore);

  // 3. Policy-Domain Malleability (uses pre-aggregated witness & comm maps)
  const domains = [
    { domain: 'Public School Finance & Teachers', query: '"basic allotment" OR "Teacher Retention"' },
    { domain: 'School Vouchers & Accountability', query: '"Education Freedom Accounts" OR STAAR' },
    { domain: 'ERCOT Grid, Nuclear & AI Loads', query: 'ERCOT OR nuclear OR "data center"' },
    { domain: 'Property Tax & Homestead Relief', query: 'homestead OR appraisal OR compression' },
    { domain: 'Water Infrastructure & Rural EMS', query: 'water OR desalination OR ambulance' },
    { domain: 'Regulatory Efficiency', query: 'regulatory OR "Administrative Code"' },
  ];

  const domainStmt = db.prepare(
    `SELECT b.id, b.amendment_count
     FROM bills_fts
     JOIN bills b ON b.id = bills_fts.bill_id
     WHERE bills_fts MATCH ?`
  );

  const policies = domains.map((d) => {
    const fts = buildSafeFtsQuery(d.query);
    let matchedBills: Array<{ id: string; amendment_count: number }> = [];
    try {
      matchedBills = domainStmt.all(fts) as Array<{ id: string; amendment_count: number }>;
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
      const ws = witByBill.get(mb.id);
      if (ws) {
        forWit += ws.forWit;
        againstWit += ws.againstWit;
        totalWit += ws.totalWit;
      }
      constituentVolume += commByBill.get(mb.id) ?? 0;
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

  const payload = {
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
  };

  receptivityCache = {
    version: currentVersion,
    expiresAt: nowMs + RECEPTIVITY_CACHE_TTL_MS,
    payload,
  };

  res.json(payload);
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

