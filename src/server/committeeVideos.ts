import { db, normalizeIsoDate, syncHearingTranscriptFts } from './db.ts';
import { decodeHtmlEntities } from './textClean.ts';
import type {
  BillHearingMatch,
  CaptionsSource,
  Chamber,
  CommitteeVideoRecording,
} from '../types.ts';

const USER_AGENT = 'TexasCapitolLedger/1.0 (+https://capitol.texas.gov)';
const SYNC_FRESHNESS_MS = 6 * 60 * 60 * 1000; // 6 hours

interface HouseVideoEventRaw {
  id: number | string;
  date?: string;
  time?: string;
  name?: string;
  type?: string;
  status?: string;
  captions?: boolean;
  videoUrl?: string;
  room?: string | null;
  duration?: string | null;
  EventUrl?: string | null;
}

interface HouseVideoDetailRaw extends HouseVideoEventRaw {
  videoTTV?: string | null;
  videoTXT?: string | null;
  vttUrl?: string | null;
}

interface StoredCommitteeVideoRow {
  id: string;
  session: string;
  legislature_num: number;
  chamber: Chamber;
  committee_name: string;
  normalized_committee: string;
  hearing_date: string;
  start_time: string;
  part_label: string;
  duration: string;
  room: string;
  is_audio_only: number;
  has_captions: number;
  captions_source: CaptionsSource;
  video_url: string;
  stream_url: string;
  captions_indexed_at: string | null;
  synced_at: string;
}

export interface CommitteeVideoSyncResult {
  session: string;
  legislatureNum: number;
  houseSynced: number;
  senateSynced: number;
  totalSynced: number;
  houseSkipped: boolean;
  senateSkipped: boolean;
  warnings: string[];
}

export interface BillHearingResolution {
  hearingVideos: BillHearingMatch[];
  needsVideoSync: boolean;
  pendingCaptionScanIds: string[];
}

// In-flight deduplication maps
const inflightSyncs = new Map<string, Promise<number>>();
const inflightCaptionScans = new Map<string, Promise<{ videoId: string; mentionsFound: number; scanned: boolean }>>();

export function parseSessionParts(session: string): {
  legNum: number;
  sessionPart: string;
  session: string;
} | null {
  const clean = (session || '').trim().toUpperCase();
  const m = clean.match(/^(\d+)([A-Z0-9]+)$/);
  if (!m) return null;
  const legNum = parseInt(m[1], 10);
  if (Number.isNaN(legNum) || legNum < 70) return null;
  const suffix = m[2];
  const sessionPart = suffix === 'R' ? 'R' : suffix.replace(/[^0-9]/g, '') || '1';
  return { legNum, sessionPart, session: clean };
}

function normalizeHouseDate(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return normalizeIsoDate(s);
  const month = m[1].padStart(2, '0');
  const day = m[2].padStart(2, '0');
  let year = parseInt(m[3], 10);
  if (m[3].length === 2) {
    year = year >= 80 ? 1900 + year : 2000 + year;
  }
  return `${year}-${month}-${day}`;
}

const ABBREV_MAP: Record<string, string> = {
  hlth: 'health',
  ed: 'education',
  educ: 'education',
  svcs: 'services',
  svc: 'service',
  env: 'environmental',
  nat: 'natural',
  res: 'resources',
  transp: 'transportation',
  govt: 'government',
  gov: 'government',
  pub: 'public',
  juv: 'juvenile',
  crim: 'criminal',
  jud: 'judicial',
  admin: 'administration',
  approp: 'appropriations',
  ins: 'insurance',
  lic: 'licensing',
  reg: 'regulation',
  tech: 'technology',
  econ: 'economic',
  dev: 'development',
  ag: 'agriculture',
  agri: 'agriculture',
  comm: 'commerce',
  cmte: 'committee',
  comte: 'committee',
  subcmte: 'subcommittee',
  hum: 'human',
  vet: 'veteran',
  vets: 'veterans',
  int: 'international',
  rel: 'relations',
  elec: 'elections',
  cor: 'corrections',
  corr: 'corrections',
  cul: 'culture',
  rec: 'recreation',
  tour: 'tourism',
  hom: 'homeland',
  sec: 'security',
  def: 'defense',
  urb: 'urban',
  aff: 'affairs',
  cnty: 'county',
  mun: 'municipal',
  loc: 'local',
  fin: 'finance',
  st: 'state',
  bus: 'business',
  ind: 'industry',
  ene: 'energy',
  envir: 'environmental',
  insur: 'insurance',
  gen: 'general',
  inv: 'investigating',
  red: 'redistricting',
  cal: 'calendars',
  k16: 'k16',
};

export function normalizeCommitteeName(raw: string): string {
  let s = decodeHtmlEntities(raw || '');
  // Remove trailing/embedded Part labels and Audio-only markers
  s = s.replace(/\(\s*Part\s+[IVX0-9]+\s*\)/gi, ' ');
  s = s.replace(/\bAudio\s+only\.?/gi, ' ');
  // Remove chamber & boilerplate prefixes
  s = s.replace(/^\s*Joint\s+Hearing\s*:\s*/i, '');
  s = s.replace(
    /^\s*(?:Texas\s+)?(?:Senate|House)\s+(?:Select\s+|Special\s+|Standing\s+)?Committee\s+on\s+/i,
    ''
  );
  s = s.replace(/^\s*(?:Select|Special|Standing|Conference)\s+Committee\s+on\s+/i, '');
  s = s.replace(/^\s*Committee\s+on\s+/i, '');
  s = s.replace(/^\s*(?:S\/C\s*[-:]?\s*|Subcommittee\s+on\s+)/i, 'subcommittee ');
  s = s.replace(/\bK\s*-\s*16\b/gi, 'k16');
  s = s.replace(/&/g, ' and ');
  s = s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');

  const tokens = s
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => ABBREV_MAP[t] ?? t);

  return tokens.join(' ').trim();
}

const MATCH_STOPWORDS = new Set([
  'committee',
  'subcommittee',
  'select',
  'special',
  'standing',
  'joint',
  'texas',
  'house',
  'senate',
  'on',
  'of',
  'the',
  'and',
  'for',
  'in',
  'to',
  'a',
  'an',
]);

function significantTokens(normalized: string): string[] {
  return normalized
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !MATCH_STOPWORDS.has(t));
}

function committeesMatchScore(targetNorm: string, candidateNorm: string): number {
  if (!targetNorm || !candidateNorm) return 0;
  if (targetNorm === candidateNorm) return 100;

  // Handle "Senate Committee on Education" vs "Education K-16" or minor suffixes
  if (
    candidateNorm.includes(targetNorm) ||
    targetNorm.includes(candidateNorm)
  ) {
    const shorter = Math.min(targetNorm.length, candidateNorm.length);
    const longer = Math.max(targetNorm.length, candidateNorm.length);
    if (shorter >= 5 && shorter / longer >= 0.55) {
      return 85;
    }
  }

  const targetToks = significantTokens(targetNorm);
  const candToks = significantTokens(candidateNorm);
  if (targetToks.length === 0 || candToks.length === 0) return 0;

  const candSet = new Set(candToks);
  let overlap = 0;
  for (const t of targetToks) {
    if (candSet.has(t)) {
      overlap++;
    } else if (t.length >= 5) {
      // Allow singular/plural or prefix match (e.g., veteran/veterans, affair/affairs)
      for (const c of candToks) {
        if (c.length >= 5 && (c.startsWith(t) || t.startsWith(c))) {
          overlap += 0.9;
          break;
        }
      }
    }
  }

  const recallTarget = overlap / targetToks.length;
  const recallCand = overlap / candToks.length;
  const minRecall = Math.min(recallTarget, recallCand);
  const maxRecall = Math.max(recallTarget, recallCand);

  if (minRecall >= 0.8) return 80;
  if (recallTarget >= 0.85 && overlap >= 2) return 72;
  if (recallCand >= 0.85 && overlap >= 2) return 70;
  if (minRecall >= 0.65 && maxRecall >= 0.75 && overlap >= 2) return 65;

  return 0;
}

export function canonicalizeBillNumber(raw: string): string {
  const cleaned = (raw || '').replace(/\s+/g, ' ').trim().toUpperCase();
  const m = cleaned.match(/\b(HB|SB|HJR|SJR|HCR|SCR|HR|SR)\s*0*(\d+)\b/);
  if (!m) return cleaned;
  return `${m[1]} ${parseInt(m[2], 10)}`;
}

const SPOKEN_NUMBER_MAP: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
};

const SPOKEN_NUM_PATTERN = Object.keys(SPOKEN_NUMBER_MAP).join('|');

function extractBillNumbersFromText(text: string): string[] {
  const results: string[] = [];
  if (!text) return results;

  // Numeric forms: "House Bill 2", "H.B. 2", "HB 2", "CSHB 2", "Senate Joint Resolution 5", etc.
  const numericRegex =
    /\b(?:(?:CS|C\.S\.)?\s*(H\.?\s*B\.?|S\.?\s*B\.?|H\.?\s*J\.?\s*R\.?|S\.?\s*J\.?\s*R\.?|H\.?\s*C\.?\s*R\.?|S\.?\s*C\.?\s*R\.?)|House\s+Bill|Senate\s+Bill|House\s+Joint\s+Resolution|Senate\s+Joint\s+Resolution|House\s+Concurrent\s+Resolution|Senate\s+Concurrent\s+Resolution)\s*(?:No\.?\s*|Number\s*|#\s*)?0*(\d{1,5})\b/gi;

  let m: RegExpExecArray | null;
  while ((m = numericRegex.exec(text)) !== null) {
    const rawPrefix = (m[1] || m[0]).toLowerCase();
    const num = parseInt(m[2], 10);
    if (!Number.isFinite(num) || num <= 0 || num > 25000) continue;

    let prefix = '';
    if (/house\s+joint|h\.?\s*j\.?\s*r/.test(rawPrefix)) prefix = 'HJR';
    else if (/senate\s+joint|s\.?\s*j\.?\s*r/.test(rawPrefix)) prefix = 'SJR';
    else if (/house\s+concurrent|h\.?\s*c\.?\s*r/.test(rawPrefix)) prefix = 'HCR';
    else if (/senate\s+concurrent|s\.?\s*c\.?\s*r/.test(rawPrefix)) prefix = 'SCR';
    else if (/house\s+bill|h\.?\s*b/.test(rawPrefix)) prefix = 'HB';
    else if (/senate\s+bill|s\.?\s*b/.test(rawPrefix)) prefix = 'SB';

    if (prefix) {
      results.push(`${prefix} ${num}`);
    }
  }

  // Spoken low numbers: "House Bill two", "Senate Bill fourteen"
  const spokenRegex = new RegExp(
    `\\b(House\\s+Bill|Senate\\s+Bill|House\\s+Joint\\s+Resolution|Senate\\s+Joint\\s+Resolution)\\s+(?:number\\s+)?(${SPOKEN_NUM_PATTERN})\\b`,
    'gi'
  );
  while ((m = spokenRegex.exec(text)) !== null) {
    const kind = m[1].toLowerCase();
    const num = SPOKEN_NUMBER_MAP[m[2].toLowerCase()];
    if (!num) continue;
    let prefix = 'HB';
    if (kind.includes('senate') && kind.includes('joint')) prefix = 'SJR';
    else if (kind.includes('house') && kind.includes('joint')) prefix = 'HJR';
    else if (kind.includes('senate')) prefix = 'SB';
    results.push(`${prefix} ${num}`);
  }

  return results;
}

export function extractBillMentionsFromCues(
  cues: Array<{ startSec: number; text: string }>
): Array<{ billNumber: string; firstTimestampSec: number; mentionCount: number }> {
  const stats = new Map<string, { firstTimestampSec: number; mentionCount: number }>();

  const record = (billNum: string, startSec: number) => {
    const sec = Math.max(0, Math.floor(startSec));
    const cur = stats.get(billNum);
    if (!cur) {
      stats.set(billNum, { firstTimestampSec: sec, mentionCount: 1 });
    } else {
      cur.mentionCount += 1;
      if (sec < cur.firstTimestampSec) cur.firstTimestampSec = sec;
    }
  };

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const direct = extractBillNumbersFromText(cue.text);
    for (const bn of direct) {
      record(bn, cue.startSec);
    }

    // Check cue boundary (e.g., "House Bill" at end of cue i, "2" at start of cue i+1)
    if (i + 1 < cues.length) {
      const tail = cue.text.slice(-36);
      const head = cues[i + 1].text.slice(0, 24);
      const bridged = extractBillNumbersFromText(`${tail} ${head}`);
      if (bridged.length > 0) {
        const directSet = new Set(direct);
        const nextSet = new Set(extractBillNumbersFromText(head));
        for (const bn of bridged) {
          if (!directSet.has(bn) && !nextSet.has(bn)) {
            record(bn, cue.startSec);
          }
        }
      }
    }
  }

  return Array.from(stats.entries()).map(([billNumber, s]) => ({
    billNumber,
    firstTimestampSec: s.firstTimestampSec,
    mentionCount: s.mentionCount,
  }));
}

function parseVttTimestampToSeconds(ts: string): number {
  const clean = ts.trim().replace(',', '.');
  const parts = clean.split(':').map((p) => parseFloat(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function parseWebVttCues(vttText: string): Array<{ startSec: number; text: string }> {
  const cues: Array<{ startSec: number; text: string }> = [];
  const blocks = vttText.replace(/\r\n/g, '\n').split(/\n{2,}/);

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const timeLineIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeLineIdx < 0) continue;

    const timeMatch = lines[timeLineIdx].match(/^(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->/);
    if (!timeMatch) continue;

    const startSec = parseVttTimestampToSeconds(timeMatch[1]);
    const text = lines
      .slice(timeLineIdx + 1)
      .join(' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (text) {
      cues.push({ startSec, text });
    }
  }
  return cues;
}

function isSyncFresh(syncKey: string): boolean {
  const row = db
    .prepare(`SELECT video_count, synced_at FROM video_sync_state WHERE sync_key = ?`)
    .get(syncKey) as { video_count: number; synced_at: string } | undefined;
  if (!row || !row.synced_at) return false;
  const ageMs = Date.now() - new Date(row.synced_at).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < SYNC_FRESHNESS_MS;
}

function hasEverSynced(syncKey: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM video_sync_state WHERE sync_key = ?`)
    .get(syncKey) as { ok: number } | undefined;
  return Boolean(row);
}

const upsertVideoSql = `
  INSERT INTO committee_videos (
    id, session, legislature_num, chamber, committee_name, normalized_committee,
    hearing_date, start_time, part_label, duration, room, is_audio_only,
    has_captions, captions_source, video_url, stream_url, captions_indexed_at, synced_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    session = CASE WHEN excluded.session != '' THEN excluded.session ELSE committee_videos.session END,
    legislature_num = excluded.legislature_num,
    committee_name = excluded.committee_name,
    normalized_committee = excluded.normalized_committee,
    hearing_date = excluded.hearing_date,
    start_time = excluded.start_time,
    part_label = excluded.part_label,
    duration = CASE WHEN excluded.duration != '' THEN excluded.duration ELSE committee_videos.duration END,
    room = excluded.room,
    is_audio_only = excluded.is_audio_only,
    has_captions = CASE WHEN excluded.has_captions = 1 THEN 1 ELSE committee_videos.has_captions END,
    video_url = excluded.video_url,
    stream_url = CASE WHEN excluded.stream_url != '' THEN excluded.stream_url ELSE committee_videos.stream_url END,
    synced_at = excluded.synced_at
`;

async function fetchHouseVideosForSession(
  legNum: number,
  sessionPart: string,
  sessionCode: string
): Promise<number> {
  const syncKey = `House:${sessionCode}`;
  const existing = inflightSyncs.get(syncKey);
  if (existing) return existing;

  const task = (async () => {
    const url = `https://house.texas.gov/api/GetVideoEvents/${legNum}/${sessionPart}/published/committee`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`House video API HTTP ${res.status}`);
      }
      const data = (await res.json()) as unknown;
      const items = Array.isArray(data) ? (data as HouseVideoEventRaw[]) : [];
      const now = new Date().toISOString();

      const stmt = db.prepare(upsertVideoSql);
      const stateStmt = db.prepare(
        `INSERT OR REPLACE INTO video_sync_state (sync_key, legislature_num, session, chamber, video_count, synced_at)
         VALUES (?, ?, ?, 'House', ?, ?)`
      );

      let count = 0;
      const tx = db.transaction(() => {
        for (const item of items) {
          if (item.id === undefined || item.id === null) continue;
          const committeeName = decodeHtmlEntities(String(item.name || '')).trim();
          const hearingDate = normalizeHouseDate(String(item.date || ''));
          if (!committeeName || !hearingDate) continue;

          const idStr = String(item.id);
          const videoUrl =
            (item.EventUrl && String(item.EventUrl).trim()) ||
            `https://house.texas.gov/videos/${idStr}`;
          const streamUrl = item.videoUrl ? String(item.videoUrl).trim() : '';

          stmt.run(
            `house-${idStr}`,
            sessionCode,
            legNum,
            'House',
            committeeName,
            normalizeCommitteeName(committeeName),
            hearingDate,
            String(item.time || '').trim(),
            '',
            String(item.duration || '').trim(),
            String(item.room || '').trim(),
            0,
            item.captions ? 1 : 0,
            null,
            videoUrl,
            streamUrl,
            null,
            now
          );
          count++;
        }
        stateStmt.run(syncKey, legNum, sessionCode, count, now);
      });

      if (db.open) tx();
      return count;
    } finally {
      clearTimeout(timer);
      inflightSyncs.delete(syncKey);
    }
  })();

  inflightSyncs.set(syncKey, task);
  return task;
}

async function fetchSenateVideosForLegislature(legNum: number): Promise<number> {
  const syncKey = `Senate:${legNum}`;
  const existing = inflightSyncs.get(syncKey);
  if (existing) return existing;

  const task = (async () => {
    const url = `https://senate.texas.gov/av-archive.php?sess=${legNum}&yr=&mo=`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Senate archive HTTP ${res.status}`);
      }
      const html = await res.text();
      const now = new Date().toISOString();

      // Guard against senate.texas.gov falling back to the prior session when a requested
      // legislature (e.g. 90th before convening) doesn't have an archive page yet.
      const titleLegMatch = html.match(/Senate\s+Audio\/Video\s+Archive[\s\S]{0,60}?(\d{2,3})(?:st|nd|rd|th)\s+Session/i);
      if (titleLegMatch) {
        const pageLeg = parseInt(titleLegMatch[1], 10);
        if (Number.isFinite(pageLeg) && pageLeg !== legNum) {
          if (db.open) {
            db.prepare(
              `INSERT OR REPLACE INTO video_sync_state (sync_key, legislature_num, session, chamber, video_count, synced_at)
               VALUES (?, ?, '', 'Senate', 0, ?)`
            ).run(syncKey, legNum, now);
          }
          return 0;
        }
      }

      const rowRegex =
        /<tr[^>]*>\s*<td[^>]*>(\d{1,2}\/\d{1,2}\/\d{4})<\/td>\s*<td[^>]*class="av-prog"[^>]*>([\s\S]*?)<\/td>[\s\S]*?(?:<!--<td class="dur">([\d:]*)<\/td>-->)?[\s\S]*?href="(videoplayer\.php\?vid=(\d+)[^"]*)"/gi;

      const stmt = db.prepare(upsertVideoSql);
      const stateStmt = db.prepare(
        `INSERT OR REPLACE INTO video_sync_state (sync_key, legislature_num, session, chamber, video_count, synced_at)
         VALUES (?, ?, '', 'Senate', ?, ?)`
      );

      let count = 0;
      const seenIds = new Set<string>();
      const tx = db.transaction(() => {
        let m: RegExpExecArray | null;
        while ((m = rowRegex.exec(html)) !== null) {
          const rawDate = m[1];
          const progHtml = m[2];
          const duration = (m[3] || '').trim();
          const relHref = decodeHtmlEntities(m[4]);
          const vid = m[5];

          const isAudioOnly = /audio\s+only/i.test(progHtml) ? 1 : 0;
          const titleRaw = decodeHtmlEntities(
            progHtml
              .replace(/<div[\s\S]*?<\/div>/gi, ' ')
              .replace(/<[^>]+>/g, ' ')
              .replace(/\s+/g, ' ')
              .trim()
          );

          // Skip non-committee recordings (floor sessions, press conferences, ceremonies)
          if (
            !/committee/i.test(titleRaw) ||
            /^(?:senate\s+session|press\s+conference|oath\s+of\s+office|memorial)/i.test(titleRaw)
          ) {
            continue;
          }

          const rowId = `senate-${vid}`;
          if (seenIds.has(rowId)) continue;
          seenIds.add(rowId);

          const partMatch = titleRaw.match(/\(\s*(Part\s+[IVX0-9]+)\s*\)/i);
          const partLabel = partMatch ? partMatch[1] : '';
          const hearingDate = normalizeIsoDate(rawDate);
          if (!hearingDate) continue;

          const videoUrl = `https://senate.texas.gov/${relHref.replace(/^\/+/, '')}`;

          stmt.run(
            rowId,
            `${legNum}R`,
            legNum,
            'Senate',
            titleRaw,
            normalizeCommitteeName(titleRaw),
            hearingDate,
            '',
            partLabel,
            duration,
            '',
            isAudioOnly,
            0,
            null,
            videoUrl,
            '',
            null,
            now
          );
          count++;
        }
        stateStmt.run(syncKey, legNum, count, now);
      });

      if (db.open) tx();
      return count;
    } finally {
      clearTimeout(timer);
      inflightSyncs.delete(syncKey);
    }
  })();

  inflightSyncs.set(syncKey, task);
  return task;
}

export async function syncCommitteeVideosForSession(
  session: string,
  options?: { force?: boolean }
): Promise<CommitteeVideoSyncResult> {
  const parsed = parseSessionParts(session);
  if (!parsed) {
    return {
      session,
      legislatureNum: 0,
      houseSynced: 0,
      senateSynced: 0,
      totalSynced: 0,
      houseSkipped: true,
      senateSkipped: true,
      warnings: [`Unrecognized legislative session code: ${session}`],
    };
  }

  const force = Boolean(options?.force);
  const houseKey = `House:${parsed.session}`;
  const senateKey = `Senate:${parsed.legNum}`;

  const houseSkipped = !force && isSyncFresh(houseKey);
  const senateSkipped = !force && isSyncFresh(senateKey);

  const warnings: string[] = [];
  let houseSynced = 0;
  let senateSynced = 0;

  const jobs: Promise<void>[] = [];

  if (!houseSkipped) {
    jobs.push(
      fetchHouseVideosForSession(parsed.legNum, parsed.sessionPart, parsed.session)
        .then((n) => {
          houseSynced = n;
        })
        .catch((err) => {
          warnings.push(
            `House video sync failed (${parsed.session}): ${err instanceof Error ? err.message : String(err)}`
          );
        })
    );
  }

  if (!senateSkipped) {
    jobs.push(
      fetchSenateVideosForLegislature(parsed.legNum)
        .then((n) => {
          senateSynced = n;
        })
        .catch((err) => {
          warnings.push(
            `Senate video sync failed (${parsed.legNum}th): ${err instanceof Error ? err.message : String(err)}`
          );
        })
    );
  }

  await Promise.all(jobs);

  return {
    session: parsed.session,
    legislatureNum: parsed.legNum,
    houseSynced,
    senateSynced,
    totalSynced: houseSynced + senateSynced,
    houseSkipped,
    senateSkipped,
    warnings,
  };
}

function buildFallbackArchiveUrl(
  chamber: Chamber,
  session: string,
  hearingDate: string
): string {
  const parsed = parseSessionParts(session);
  if (chamber === 'House') {
    if (parsed) {
      return `https://house.texas.gov/videos/committees/${parsed.legNum}/${parsed.sessionPart}`;
    }
    return 'https://house.texas.gov/videos/committees';
  }
  const leg = parsed?.legNum ?? 89;
  const dateMatch = hearingDate.match(/^(\d{4})-(\d{2})-/);
  if (dateMatch) {
    const yr = dateMatch[1];
    const mo = String(parseInt(dateMatch[2], 10));
    return `https://senate.texas.gov/av-archive.php?sess=${leg}&yr=${yr}&mo=${mo}`;
  }
  return `https://senate.texas.gov/av-archive.php?sess=${leg}&yr=&mo=`;
}

function inferActionChamber(actionNumber: string, description: string, billChamber: Chamber): Chamber {
  const num = (actionNumber || '').trim().toUpperCase();
  if (num.startsWith('H')) return 'House';
  if (num.startsWith('S')) return 'Senate';
  if (/\bsenate\b/i.test(description)) return 'Senate';
  if (/\bhouse\b/i.test(description)) return 'House';
  return billChamber;
}

function parseReferredCommittee(description: string): { committee?: string; subcommittee?: string } | null {
  const subMatch = description.match(/referred\s+to\s+(?:the\s+)?subcommittee\s+(?:on\s+)?(.+)/i);
  if (subMatch) {
    const sub = subMatch[1].replace(/[.;]+$/, '').trim();
    if (sub) return { subcommittee: sub };
  }
  const refMatch = description.match(/(?:re-?referred|referred)\s+to\s+(.+)/i);
  if (refMatch) {
    const com = refMatch[1]
      .replace(/\s+committee\.?$/i, '')
      .replace(/[.;]+$/, '')
      .trim();
    if (com && !/^calendars$/i.test(com)) {
      return { committee: com };
    }
  }
  return null;
}

function isPublicHearingAction(actionNumber: string, description: string): boolean {
  const num = (actionNumber || '').trim().toUpperCase();
  const desc = (description || '').toLowerCase();
  if (desc.includes('scheduled for') || desc.includes('cancelled') || desc.includes('canceled') || desc.includes('posted')) {
    return false;
  }
  if (num === 'H215' || num === 'S260') return true;
  if (desc.includes('considered in public hearing')) return true;
  if (desc.includes('considered in subcommittee') && desc.includes('hearing')) return true;
  return false;
}

function isFormalMeetingAction(actionNumber: string, description: string): boolean {
  const num = (actionNumber || '').trim().toUpperCase();
  const desc = (description || '').toLowerCase();
  if (desc.includes('scheduled for') || desc.includes('cancelled') || desc.includes('canceled')) {
    return false;
  }
  if (num === 'H216' || num === 'S265') return true;
  if (desc.includes('considered in formal meeting')) return true;
  return false;
}

function isSubcommitteeHearingAction(description: string): boolean {
  const desc = (description || '').toLowerCase();
  if (desc.includes('scheduled for') || desc.includes('cancelled') || desc.includes('canceled')) {
    return false;
  }
  return desc.includes('considered in subcommittee');
}

function parseStartTimeSortKey(startTime: string, partLabel: string): string {
  if (partLabel) {
    const p = partLabel.toUpperCase();
    if (p.includes('III')) return '3';
    if (p.includes('II')) return '2';
    if (p.includes('I')) return '1';
    return p;
  }
  const m = (startTime || '').match(/^(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return startTime || '99:99';
  let h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  const ap = m[3].toUpperCase();
  if (ap === 'PM' && h !== 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

export function resolveBillHearingVideos(billId: string): BillHearingResolution {
  const bill = db
    .prepare(
      `SELECT id, session, bill_number, chamber, committees_json
       FROM bills WHERE id = ?`
    )
    .get(billId) as
    | {
        id: string;
        session: string;
        bill_number: string;
        chamber: Chamber;
        committees_json: string;
      }
    | undefined;

  if (!bill) {
    return { hearingVideos: [], needsVideoSync: false, pendingCaptionScanIds: [] };
  }

  const actions = db
    .prepare(
      `SELECT id, action_date AS actionDate, action_number AS actionNumber, description
       FROM bill_actions
       WHERE bill_id = ?
       ORDER BY action_date ASC, id ASC`
    )
    .all(billId) as Array<{
    id: string;
    actionDate: string;
    actionNumber: string;
    description: string;
  }>;

  const witnesses = db
    .prepare(
      `SELECT DISTINCT chamber, committee_name AS committeeName, hearing_date AS hearingDate
       FROM witness_registrations
       WHERE bill_id = ?`
    )
    .all(billId) as Array<{
    chamber: Chamber;
    committeeName: string;
    hearingDate: string;
  }>;

  const committees = (() => {
    try {
      return JSON.parse(bill.committees_json || '[]') as Array<{
        name: string;
        chamber: Chamber;
        status: string;
        subcommitteeName?: string;
      }>;
    } catch {
      return [];
    }
  })();

  const defaultCommitteeByChamber: Record<Chamber, string> = {
    House: committees.find((c) => c.chamber === 'House')?.name || '',
    Senate: committees.find((c) => c.chamber === 'Senate')?.name || '',
  };
  const defaultSubcommitteeByChamber: Record<Chamber, string> = {
    House: committees.find((c) => c.chamber === 'House')?.subcommitteeName || '',
    Senate: committees.find((c) => c.chamber === 'Senate')?.subcommitteeName || '',
  };

  // Track active committee/subcommittee chronologically as we walk bill_actions
  const activeCommittee: Record<Chamber, string> = { ...defaultCommitteeByChamber };
  const activeSubcommittee: Record<Chamber, string> = { ...defaultSubcommitteeByChamber };

  // Build witness hearing fallback lookup by (chamber, isoDate)
  const witnessCommitteeByDate = new Map<string, string>();
  for (const w of witnesses) {
    const iso = normalizeIsoDate(w.hearingDate);
    if (iso && w.committeeName) {
      witnessCommitteeByDate.set(`${w.chamber}:${iso}`, w.committeeName);
    }
  }

  interface CandidateHearing {
    actionId: string;
    actionDate: string;
    actionNumber: string;
    actionDescription: string;
    chamber: Chamber;
    committeeName: string;
    subcommitteeName: string;
    isFormalMeeting: boolean;
  }

  const candidateHearings: CandidateHearing[] = [];
  const seenKeys = new Set<string>();

  for (const act of actions) {
    const actChamber = inferActionChamber(act.actionNumber, act.description, bill.chamber);
    const ref = parseReferredCommittee(act.description);
    if (ref?.committee) {
      activeCommittee[actChamber] = ref.committee;
      activeSubcommittee[actChamber] = '';
    }
    if (ref?.subcommittee) {
      activeSubcommittee[actChamber] = ref.subcommittee;
    }

    const isPublic = isPublicHearingAction(act.actionNumber, act.description);
    const isFormal = !isPublic && isFormalMeetingAction(act.actionNumber, act.description);
    const isSub = !isPublic && !isFormal && isSubcommitteeHearingAction(act.description);

    if (!isPublic && !isFormal && !isSub) continue;

    const isoDate = normalizeIsoDate(act.actionDate);
    if (!isoDate) continue;

    const committeeName =
      witnessCommitteeByDate.get(`${actChamber}:${isoDate}`) ||
      activeCommittee[actChamber] ||
      defaultCommitteeByChamber[actChamber] ||
      '';

    const subcommitteeName = activeSubcommittee[actChamber] || '';

    const dedupKey = `${actChamber}:${isoDate}:${normalizeCommitteeName(subcommitteeName || committeeName)}:${isFormal ? 'F' : 'P'}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    candidateHearings.push({
      actionId: act.id,
      actionDate: isoDate,
      actionNumber: act.actionNumber,
      actionDescription: act.description,
      chamber: actChamber,
      committeeName: subcommitteeName && isSub ? subcommitteeName : committeeName || 'Standing Committee',
      subcommitteeName,
      isFormalMeeting: isFormal,
    });
  }

  // Determine whether this session still needs initial video sync
  const parsedSession = parseSessionParts(bill.session);
  let needsVideoSync = false;
  if (parsedSession && (candidateHearings.length > 0 || committees.length > 0)) {
    const houseSynced = hasEverSynced(`House:${parsedSession.session}`);
    const senateSynced = hasEverSynced(`Senate:${parsedSession.legNum}`);
    const needsHouse =
      !houseSynced &&
      (candidateHearings.some((h) => h.chamber === 'House') ||
        committees.some((c) => c.chamber === 'House'));
    const needsSenate =
      !senateSynced &&
      (candidateHearings.some((h) => h.chamber === 'Senate') ||
        committees.some((c) => c.chamber === 'Senate'));
    needsVideoSync = needsHouse || needsSenate;
  }

  if (candidateHearings.length === 0) {
    return { hearingVideos: [], needsVideoSync, pendingCaptionScanIds: [] };
  }

  const canonicalBill = canonicalizeBillNumber(bill.bill_number);
  const queryVideosByDateStmt = db.prepare(
    `SELECT id, session, legislature_num, chamber, committee_name, normalized_committee,
            hearing_date, start_time, part_label, duration, room, is_audio_only,
            has_captions, captions_source, video_url, stream_url, captions_indexed_at, synced_at
     FROM committee_videos
     WHERE chamber = ? AND hearing_date = ?`
  );
  const queryMentionStmt = db.prepare(
    `SELECT first_timestamp_sec AS firstTimestampSec, mention_count AS mentionCount
     FROM committee_video_mentions
     WHERE video_id = ? AND bill_number = ?`
  );

  const hearingVideos: BillHearingMatch[] = [];
  const pendingCaptionSet = new Set<string>();

  for (const h of candidateHearings) {
    const sameDayRows = queryVideosByDateStmt.all(
      h.chamber,
      h.actionDate
    ) as StoredCommitteeVideoRow[];

    const targetNorms = [
      normalizeCommitteeName(h.committeeName),
      h.subcommitteeName ? normalizeCommitteeName(h.subcommitteeName) : '',
    ].filter(Boolean);

    // Score each same-day video against target committee / subcommittee
    const scored = sameDayRows
      .map((row) => {
        let best = 0;
        for (const tn of targetNorms) {
          const sc = committeesMatchScore(tn, row.normalized_committee);
          if (sc > best) best = sc;
        }
        return { row, score: best };
      })
      .filter((x) => x.score >= 65);

    // Keep highest-tier matches (e.g., if exact committee matches exist, don't mix weaker fuzzy matches)
    const maxScore = scored.reduce((m, x) => Math.max(m, x.score), 0);
    const matchedRows = scored
      .filter((x) => x.score >= maxScore - 10)
      .map((x) => x.row)
      .sort((a, b) =>
        parseStartTimeSortKey(a.start_time, a.part_label).localeCompare(
          parseStartTimeSortKey(b.start_time, b.part_label)
        )
      );

    if (matchedRows.length === 0) {
      // Formal meetings with no recording are omitted; public hearings get a muted fallback link
      if (!h.isFormalMeeting) {
        hearingVideos.push({
          actionId: h.actionId,
          actionDate: h.actionDate,
          actionNumber: h.actionNumber,
          actionDescription: h.actionDescription,
          chamber: h.chamber,
          committeeName: h.committeeName,
          isFormalMeeting: false,
          captionFiltered: false,
          recordings: [],
          fallbackArchiveUrl: buildFallbackArchiveUrl(h.chamber, bill.session, h.actionDate),
        });
      }
      continue;
    }

    const mappedRecordings: CommitteeVideoRecording[] = matchedRows.map((row) => {
      const captionsIndexed = Boolean(row.captions_indexed_at);
      const mention = captionsIndexed
        ? (queryMentionStmt.get(row.id, canonicalBill) as
            | { firstTimestampSec: number; mentionCount: number }
            | undefined)
        : undefined;

      if (row.chamber === 'House' && row.has_captions === 1 && !captionsIndexed) {
        pendingCaptionSet.add(row.id);
      }

      return {
        id: row.id,
        chamber: row.chamber,
        committeeName: row.committee_name,
        hearingDate: row.hearing_date,
        startTime: row.start_time,
        partLabel: row.part_label,
        duration: row.duration,
        room: row.room,
        isAudioOnly: row.is_audio_only === 1,
        hasCaptions: row.has_captions === 1,
        captionsSource: row.captions_source ?? null,
        captionsIndexed,
        videoUrl: row.video_url,
        streamUrl: row.stream_url,
        captionMatched: Boolean(mention),
        firstTimestampSec: mention ? mention.firstTimestampSec : null,
        mentionCount: mention ? mention.mentionCount : 0,
      };
    });

    // Disambiguation rule:
    // If 2+ same-day recordings exist and captions mention this bill in one or more of them,
    // link ONLY those mentioning recordings; otherwise link all same-day recordings.
    let finalRecordings = mappedRecordings;
    let captionFiltered = false;
    if (mappedRecordings.length >= 2) {
      const mentioning = mappedRecordings.filter((r) => r.captionMatched);
      if (mentioning.length > 0) {
        finalRecordings = mentioning;
        captionFiltered = true;
      }
    }

    hearingVideos.push({
      actionId: h.actionId,
      actionDate: h.actionDate,
      actionNumber: h.actionNumber,
      actionDescription: h.actionDescription,
      chamber: h.chamber,
      committeeName: h.committeeName,
      isFormalMeeting: h.isFormalMeeting,
      captionFiltered,
      recordings: finalRecordings,
    });
  }

  return {
    hearingVideos,
    needsVideoSync,
    pendingCaptionScanIds: Array.from(pendingCaptionSet),
  };
}

async function fetchTextWithTimeout(url: string, timeoutMs = 15000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHouseHlsSubtitlesCues(
  masterM3u8Url: string
): Promise<Array<{ startSec: number; text: string }>> {
  const master = await fetchTextWithTimeout(masterM3u8Url, 12000);
  const subMatch = master.match(
    /#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES[^\n]*URI="([^"]+)"/i
  );
  if (!subMatch) return [];

  const subPlaylistUrl = new URL(subMatch[1], masterM3u8Url).toString();
  const subPlaylist = await fetchTextWithTimeout(subPlaylistUrl, 12000);
  const lines = subPlaylist.split(/\r?\n/);

  const segments: Array<{ url: string; offsetSec: number }> = [];
  let cumulativeSec = 0;
  let lastDuration = 6;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8).split(',')[0]);
      if (Number.isFinite(d) && d > 0) lastDuration = d;
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push({
      url: new URL(line, subPlaylistUrl).toString(),
      offsetSec: cumulativeSec,
    });
    cumulativeSec += lastDuration;
  }

  if (segments.length === 0) return [];

  // Download VTT segments concurrently (keep-alive pool of 24)
  const CONCURRENCY = 24;
  const perSegmentCues: Array<Array<{ startSec: number; text: string }>> = new Array(
    segments.length
  );
  let cursor = 0;

  const runWorker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= segments.length) break;
      try {
        const vtt = await fetchTextWithTimeout(segments[idx].url, 10000);
        perSegmentCues[idx] = parseWebVttCues(vtt);
      } catch {
        perSegmentCues[idx] = [];
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, segments.length) }, () => runWorker())
  );

  // Compute base timestamp offset: House Elemental HLS VTTs often start at an arbitrary
  // stream epoch (e.g. 01:03:51 for segment 0), so rebase relative to the first cue's segment offset.
  let baseStreamOffset: number | null = null;
  for (let i = 0; i < perSegmentCues.length; i++) {
    const list = perSegmentCues[i];
    if (list && list.length > 0) {
      const rawFirst = list[0].startSec;
      const expectedOffset = segments[i].offsetSec;
      // If the raw timestamp is shifted significantly ahead of playback time, subtract the shift
      if (rawFirst - expectedOffset > 30) {
        baseStreamOffset = rawFirst - expectedOffset;
      } else {
        baseStreamOffset = 0;
      }
      break;
    }
  }
  const shift = baseStreamOffset ?? 0;

  const allCues: Array<{ startSec: number; text: string }> = [];
  for (let i = 0; i < perSegmentCues.length; i++) {
    const list = perSegmentCues[i];
    if (!list) continue;
    for (const c of list) {
      allCues.push({
        startSec: Math.max(0, c.startSec - shift),
        text: c.text,
      });
    }
  }
  return allCues;
}

export async function scanHouseVideoCaptions(
  videoId: string
): Promise<{ videoId: string; mentionsFound: number; scanned: boolean }> {
  const inflight = inflightCaptionScans.get(videoId);
  if (inflight) return inflight;

  const row = db
    .prepare(
      `SELECT id, chamber, has_captions, stream_url, captions_indexed_at
       FROM committee_videos WHERE id = ?`
    )
    .get(videoId) as
    | {
        id: string;
        chamber: Chamber;
        has_captions: number;
        stream_url: string;
        captions_indexed_at: string | null;
      }
    | undefined;

  if (!row || row.chamber !== 'House' || row.has_captions !== 1) {
    return { videoId, mentionsFound: 0, scanned: false };
  }
  if (row.captions_indexed_at) {
    const count = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM committee_video_mentions WHERE video_id = ?`)
        .get(videoId) as { c: number }
    ).c;
    return { videoId, mentionsFound: count, scanned: false };
  }

  const task = (async () => {
    try {
      const numericId = videoId.replace(/^house-/, '');
      let cues: Array<{ startSec: number; text: string }> = [];
      let streamUrl = row.stream_url;

      // 1. Check /api/GetVideoEvent/{id} for a direct videoTTV / vttUrl first (1 GET)
      try {
        const detailJson = await fetchTextWithTimeout(
          `https://house.texas.gov/api/GetVideoEvent/${numericId}`,
          10000
        );
        const detail = JSON.parse(detailJson) as HouseVideoDetailRaw;
        if (detail.videoUrl && !streamUrl) {
          streamUrl = String(detail.videoUrl).trim();
        }
        const directVttUrl = detail.videoTTV || detail.vttUrl;
        if (directVttUrl) {
          const vtt = await fetchTextWithTimeout(String(directVttUrl), 15000);
          cues = parseWebVttCues(vtt);
        } else if (detail.videoTXT) {
          const txt = await fetchTextWithTimeout(String(detail.videoTXT), 15000);
          cues = [{ startSec: 0, text: txt }];
        }
      } catch {
        // Fall through to HLS subtitle track
      }

      // 2. Fallback: parse English WebVTT subtitle track from HLS index.m3u8
      if (cues.length === 0 && streamUrl && /\.m3u8(\?|$)/i.test(streamUrl)) {
        cues = await fetchHouseHlsSubtitlesCues(streamUrl);
      }

      const mentions = extractBillMentionsFromCues(cues);
      const fullText = cues.map((c) => c.text).join(' ').trim();
      const now = new Date().toISOString();

      const tx = db.transaction(() => {
        db.prepare(`DELETE FROM committee_video_mentions WHERE video_id = ?`).run(videoId);
        const insertMention = db.prepare(
          `INSERT OR REPLACE INTO committee_video_mentions
           (video_id, bill_number, first_timestamp_sec, mention_count)
           VALUES (?, ?, ?, ?)`
        );
        for (const m of mentions) {
          insertMention.run(videoId, m.billNumber, m.firstTimestampSec, m.mentionCount);
        }
        if (fullText.length > 0) {
          db.prepare(
            `INSERT OR REPLACE INTO committee_video_transcripts
             (video_id, source, model, language, cue_count, full_text, cues_json, created_at)
             VALUES (?, 'house_vtt', 'house-webvtt', 'en', ?, ?, ?, ?)`
          ).run(videoId, cues.length, fullText, JSON.stringify(cues), now);
        }
        db.prepare(
          `UPDATE committee_videos
           SET captions_source = 'house_vtt',
               captions_indexed_at = ?,
               stream_url = CASE WHEN ? != '' THEN ? ELSE stream_url END
           WHERE id = ?`
        ).run(now, streamUrl, streamUrl, videoId);
      });

      if (db.open) {
        tx();
        if (fullText.length > 0) {
          syncHearingTranscriptFts(videoId);
        }
      }
      return { videoId, mentionsFound: mentions.length, scanned: true };
    } finally {
      inflightCaptionScans.delete(videoId);
    }
  })();

  inflightCaptionScans.set(videoId, task);
  return task;
}

export async function resolveAndScanBillHearings(billId: string): Promise<{
  hearingVideos: BillHearingMatch[];
  syncedVideos: boolean;
  scannedVideoIds: string[];
}> {
  const billRow = db
    .prepare(`SELECT session FROM bills WHERE id = ?`)
    .get(billId) as { session: string } | undefined;
  if (!billRow) {
    return { hearingVideos: [], syncedVideos: false, scannedVideoIds: [] };
  }

  let resolution = resolveBillHearingVideos(billId);
  let syncedVideos = false;

  if (resolution.needsVideoSync) {
    await syncCommitteeVideosForSession(billRow.session, { force: false });
    syncedVideos = true;
    resolution = resolveBillHearingVideos(billId);
  }

  const toScan = resolution.pendingCaptionScanIds.slice(0, 6);
  const scannedVideoIds: string[] = [];

  if (toScan.length > 0) {
    // Scan up to 2 videos concurrently so CloudFront requests stay polite
    const CONCURRENCY = 2;
    let idx = 0;
    const worker = async () => {
      while (true) {
        const i = idx++;
        if (i >= toScan.length) break;
        const vid = toScan[i];
        try {
          const res = await scanHouseVideoCaptions(vid);
          if (res.scanned) scannedVideoIds.push(vid);
        } catch {
          // Non-fatal: leave unindexed and keep all same-day recordings visible
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, toScan.length) }, () => worker())
    );
    resolution = resolveBillHearingVideos(billId);
  }

  return {
    hearingVideos: resolution.hearingVideos,
    syncedVideos,
    scannedVideoIds,
  };
}

export interface SessionVideoCoverageRow {
  session: string;
  legislatureNum: number;
  totalVideos: number;
  houseVideos: number;
  senateVideos: number;
  transcribedVideos: number;
  mentionCount: number;
}

export function getCommitteeVideoCoverage(): {
  totalVideos: number;
  totalTranscribed: number;
  totalMentions: number;
  distinctBillsMentioned: number;
  bySession: SessionVideoCoverageRow[];
} {
  const totalVideos = (
    db.prepare(`SELECT COUNT(*) AS c FROM committee_videos`).get() as { c: number }
  ).c;
  const totalTranscribed = (
    db.prepare(`SELECT COUNT(*) AS c FROM committee_video_transcripts`).get() as { c: number }
  ).c;
  const totalMentions = (
    db.prepare(`SELECT COUNT(*) AS c FROM committee_video_mentions`).get() as { c: number }
  ).c;
  const distinctBillsMentioned = (
    db.prepare(`SELECT COUNT(DISTINCT bill_number) AS c FROM committee_video_mentions`).get() as {
      c: number;
    }
  ).c;

  const rows = db
    .prepare(
      `SELECT
         v.session AS session,
         v.legislature_num AS legislatureNum,
         COUNT(*) AS totalVideos,
         SUM(CASE WHEN v.chamber = 'House' THEN 1 ELSE 0 END) AS houseVideos,
         SUM(CASE WHEN v.chamber = 'Senate' THEN 1 ELSE 0 END) AS senateVideos,
         SUM(CASE WHEN t.video_id IS NOT NULL THEN 1 ELSE 0 END) AS transcribedVideos,
         (SELECT COUNT(*) FROM committee_video_mentions m
          JOIN committee_videos v2 ON v2.id = m.video_id
          WHERE v2.session = v.session AND v2.legislature_num = v.legislature_num) AS mentionCount
       FROM committee_videos v
       LEFT JOIN committee_video_transcripts t ON t.video_id = v.id
       GROUP BY v.legislature_num, v.session
       ORDER BY v.legislature_num DESC, v.session DESC`
    )
    .all() as SessionVideoCoverageRow[];

  return {
    totalVideos,
    totalTranscribed,
    totalMentions,
    distinctBillsMentioned,
    bySession: rows,
  };
}

export async function syncCommitteeVideosAllSessions(options?: {
  force?: boolean;
  sessions?: string[];
}): Promise<{
  sessionsProcessed: number;
  totalSynced: number;
  results: CommitteeVideoSyncResult[];
}> {
  const sessionCodes =
    options?.sessions && options.sessions.length > 0
      ? options.sessions
      : (
          db
            .prepare(`SELECT code FROM sessions ORDER BY code DESC`)
            .all() as Array<{ code: string }>
        ).map((r) => r.code);

  const results: CommitteeVideoSyncResult[] = [];
  let totalSynced = 0;

  for (const code of sessionCodes) {
    const parsed = parseSessionParts(code);
    if (!parsed || parsed.legNum < 80) continue; // Video archives begin ~80th-82nd Legislature
    const res = await syncCommitteeVideosForSession(code, { force: Boolean(options?.force) });
    results.push(res);
    totalSynced += res.totalSynced;
  }

  return {
    sessionsProcessed: results.length,
    totalSynced,
    results,
  };
}
