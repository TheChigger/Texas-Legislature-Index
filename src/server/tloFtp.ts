import * as ftp from 'basic-ftp';
import { Writable } from 'stream';
import {
  backfillPoliticiansFromBills,
  bumpDbMutationVersion,
  canonicalizeBillLinkPair,
  db,
  evaluateAlertRules,
  normalizeIsoDate,
  recomputeBillMetrics,
  refreshSessionCounts,
  syncAmendmentFts,
  syncBillFts,
  syncBillNormalizedRelations,
  upsertLegislatorRecord,
} from './db.ts';
import { decodeHtmlEntities, htmlToCleanPlainText, tloBillHtmlToRedlineHtml } from './textClean.ts';
import { extractTexasStatuteCodes } from './statutes.ts';
import { recomputeBillFiscalImpact } from './fiscalParser.ts';
import { relinkAllRulesToBills } from './texasRegister.ts';
import { syncCommitteeVideosForSession } from './committeeVideos.ts';
import type { BillStage, Chamber } from '../types.ts';

export type TloBillType =
  | 'house_bills'
  | 'senate_bills'
  | 'house_joint_resolutions'
  | 'senate_joint_resolutions';

export interface TloSessionInfo {
  code: string;
  label: string;
  years: string;
}

export interface TloSyncOptions {
  session: string;
  billTypes?: TloBillType[];
  limit?: number;
  startNumber?: number;
  includeBillText?: boolean;
  includeWitnesses?: boolean;
  includeDocuments?: boolean;
  includeVideos?: boolean;
  skipUnchanged?: boolean;
  concurrency?: number;
}

export interface TloSyncResult {
  session: string;
  ingestedCount: number;
  skippedCount?: number;
  failedCount?: number;
  amendmentsIngested: number;
  witnessesIngested: number;
  documentsIngested: number;
  videosIngested?: number;
  linksCreated: number;
  alertsTriggered: number;
  bills: Array<{ id: string; billNumber: string; title: string; stage: string }>;
  sourceHost: string;
}

export type TloSyncJobStatus =
  | 'discovering'
  | 'syncing'
  | 'completed'
  | 'cancelled'
  | 'interrupted'
  | 'error';

export interface TloSyncErrorEntry {
  billNumber: string;
  error: string;
  timestamp: string;
}

export interface TloSyncJob {
  id: string;
  session: string;
  mode: 'full' | 'batch';
  billTypes: TloBillType[];
  includeBillText: boolean;
  includeWitnesses: boolean;
  includeDocuments: boolean;
  includeVideos: boolean;
  skipUnchanged: boolean;
  concurrency: number;
  status: TloSyncJobStatus;
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  totalDiscovered: number;
  processedCount: number;
  ingestedCount: number;
  skippedCount: number;
  failedCount: number;
  amendmentsIngested: number;
  witnessesIngested: number;
  documentsIngested: number;
  videosIngested: number;
  linksCreated: number;
  alertsTriggered: number;
  recentBills: Array<{ id: string; billNumber: string; title: string; stage: string }>;
  recentErrors: TloSyncErrorEntry[];
  error: string | null;
  sourceHost: string;
}

interface InternalJobState extends TloSyncJob {
  cancelRequested: boolean;
}

interface DiscoveredBillItem {
  billType: TloBillType;
  bucketName: string;
  remotePath: string;
  fileName: string;
  num: number;
}

const activeJobs = new Map<string, InternalJobState>();
const jobOrder: string[] = [];

function serializeJob(job: InternalJobState): TloSyncJob {
  const { cancelRequested: _ignored, ...pub } = job;
  return {
    ...pub,
    recentBills: [...pub.recentBills],
    recentErrors: [...pub.recentErrors],
  };
}

function persistTloSyncJob(job: TloSyncJob): void {
  if (!db.open) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO tlo_sync_jobs (
        id, job_type, session, mode, status, phase, started_at, finished_at,
        total_count, processed_count, ingested_count, skipped_count, failed_count,
        error, details_json, recent_errors_json
      ) VALUES (?, 'ftp_sync', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      job.id,
      job.session,
      job.mode,
      job.status,
      job.phase,
      job.startedAt,
      job.finishedAt,
      job.totalDiscovered,
      job.processedCount,
      job.ingestedCount,
      job.skippedCount,
      job.failedCount,
      job.error,
      JSON.stringify({
        billTypes: job.billTypes,
        includeBillText: job.includeBillText,
        includeWitnesses: job.includeWitnesses,
        includeDocuments: job.includeDocuments,
        includeVideos: job.includeVideos,
        skipUnchanged: job.skipUnchanged,
        concurrency: job.concurrency,
        amendmentsIngested: job.amendmentsIngested,
        witnessesIngested: job.witnessesIngested,
        documentsIngested: job.documentsIngested,
        videosIngested: job.videosIngested,
        linksCreated: job.linksCreated,
        alertsTriggered: job.alertsTriggered,
        recentBills: job.recentBills.slice(0, 15),
        sourceHost: job.sourceHost,
      }),
      JSON.stringify(job.recentErrors.slice(0, 50))
    );
  } catch (err) {
    console.warn('[TLO Sync] Failed to persist job state:', err instanceof Error ? err.message : err);
  }
}

interface PersistedTloJobRow {
  id: string;
  job_type: string;
  session: string;
  mode: string;
  status: string;
  phase: string;
  started_at: string;
  finished_at: string | null;
  total_count: number;
  processed_count: number;
  ingested_count: number;
  skipped_count: number;
  failed_count: number;
  error: string | null;
  details_json: string;
  recent_errors_json: string;
}

function hydratePersistedTloJob(row: PersistedTloJobRow): TloSyncJob {
  let details: Record<string, unknown> = {};
  let recentErrors: TloSyncErrorEntry[] = [];
  try {
    details = JSON.parse(row.details_json || '{}') as Record<string, unknown>;
  } catch {
    details = {};
  }
  try {
    recentErrors = JSON.parse(row.recent_errors_json || '[]') as TloSyncErrorEntry[];
  } catch {
    recentErrors = [];
  }
  return {
    id: row.id,
    session: row.session,
    mode: row.mode === 'batch' ? 'batch' : 'full',
    billTypes: Array.isArray(details.billTypes)
      ? (details.billTypes as TloBillType[])
      : ['house_bills', 'senate_bills'],
    includeBillText: details.includeBillText !== false,
    includeWitnesses: details.includeWitnesses !== false,
    includeDocuments: details.includeDocuments !== false,
    includeVideos: details.includeVideos !== false,
    skipUnchanged: details.skipUnchanged !== false,
    concurrency: Number(details.concurrency ?? 4) || 4,
    status: row.status as TloSyncJobStatus,
    phase: row.phase,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    totalDiscovered: row.total_count,
    processedCount: row.processed_count,
    ingestedCount: row.ingested_count,
    skippedCount: row.skipped_count,
    failedCount: row.failed_count,
    amendmentsIngested: Number(details.amendmentsIngested ?? 0) || 0,
    witnessesIngested: Number(details.witnessesIngested ?? 0) || 0,
    documentsIngested: Number(details.documentsIngested ?? 0) || 0,
    videosIngested: Number(details.videosIngested ?? 0) || 0,
    linksCreated: Number(details.linksCreated ?? 0) || 0,
    alertsTriggered: Number(details.alertsTriggered ?? 0) || 0,
    recentBills: Array.isArray(details.recentBills)
      ? (details.recentBills as TloSyncJob['recentBills'])
      : [],
    recentErrors,
    error: row.error,
    sourceHost: typeof details.sourceHost === 'string' ? details.sourceHost : 'ftp://ftp.legis.state.tx.us',
  };
}

export function listTloSyncJobHistory(limit = 20): Array<{
  id: string;
  jobType: string;
  session: string;
  mode: string;
  status: string;
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  totalCount: number;
  processedCount: number;
  ingestedCount: number;
  skippedCount: number;
  failedCount: number;
  error: string | null;
  recentErrors: TloSyncErrorEntry[];
}> {
  const rows = db
    .prepare(`SELECT * FROM tlo_sync_jobs ORDER BY started_at DESC LIMIT ?`)
    .all(Math.min(Math.max(limit, 1), 100)) as PersistedTloJobRow[];

  return rows.map((r) => {
    let recentErrors: TloSyncErrorEntry[] = [];
    try {
      recentErrors = JSON.parse(r.recent_errors_json || '[]') as TloSyncErrorEntry[];
    } catch {
      recentErrors = [];
    }
    return {
      id: r.id,
      jobType: r.job_type,
      session: r.session,
      mode: r.mode,
      status: r.status,
      phase: r.phase,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      totalCount: r.total_count,
      processedCount: r.processed_count,
      ingestedCount: r.ingested_count,
      skippedCount: r.skipped_count,
      failedCount: r.failed_count,
      error: r.error,
      recentErrors,
    };
  });
}

function parseWitnessListHtml(
  html: string,
  billId: string,
  chamber: Chamber,
  defaultCommittee: string
): Array<{
  id: string;
  committeeName: string;
  hearingDate: string;
  witnessName: string;
  affiliation: string;
  isCitizenSelf: number;
  position: 'For' | 'Against' | 'On';
  testified: number;
}> {
  const clean = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/&#xa0;|&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const comMatch = clean.match(/([A-Za-z0-9 &,-]+?)\s+Committee\s+([A-Z][a-z]+\s+\d+,\s+\d{4})/i);
  const committeeName = comMatch
    ? comMatch[1].replace(/^(?:HOUSE|SENATE)\s+COMMITTEE\s+REPORT\s+/i, '').trim()
    : defaultCommittee;
  const hearingDate = comMatch ? comMatch[2].trim() : '';

  const results: Array<{
    id: string;
    committeeName: string;
    hearingDate: string;
    witnessName: string;
    affiliation: string;
    isCitizenSelf: number;
    position: 'For' | 'Against' | 'On';
    testified: number;
  }> = [];

  const regMarker = clean.indexOf('Registering, but not testifying:');
  const sections: Array<{ text: string; testified: number }> =
    regMarker >= 0
      ? [
          { text: clean.slice(0, regMarker), testified: 1 },
          { text: clean.slice(regMarker), testified: 0 },
        ]
      : [{ text: clean, testified: 1 }];

  let seq = 0;
  for (const sec of sections) {
    const posMatches = Array.from(sec.text.matchAll(/\b(For|Against|On)\s*:/gi));
    for (let i = 0; i < posMatches.length; i++) {
      const pos = posMatches[i][1] as 'For' | 'Against' | 'On';
      const normalizedPos: 'For' | 'Against' | 'On' =
        pos.toLowerCase() === 'for' ? 'For' : pos.toLowerCase() === 'against' ? 'Against' : 'On';
      const start = (posMatches[i].index ?? 0) + posMatches[i][0].length;
      const end = i + 1 < posMatches.length ? (posMatches[i + 1].index ?? sec.text.length) : sec.text.length;
      const chunk = sec.text.slice(start, end);

      const entryRegex = /([A-Z][A-Za-z'., -]{2,50}?)\s*\(([^()]{2,90})\)/g;
      let em: RegExpExecArray | null;
      while ((em = entryRegex.exec(chunk)) !== null) {
        const witnessName = em[1].replace(/^\d+\s+WITNESS LIST.*$/i, '').trim();
        const affiliation = em[2].trim();
        if (!witnessName || witnessName.length < 3) continue;
        const isCitizenSelf = /^self$/i.test(affiliation) ? 1 : 0;
        seq++;
        results.push({
          id: `${billId}-wit-${seq}`,
          committeeName: committeeName || 'Committee Hearing',
          hearingDate,
          witnessName,
          affiliation,
          isCitizenSelf,
          position: normalizedPos,
          testified: sec.testified,
        });
        if (results.length >= 1000) return results;
      }
    }
  }
  return results;
}

function formatSessionMetadata(code: string): TloSessionInfo {
  const numMatch = code.match(/^(\d+)([RrSs\d]*)$/);
  if (!numMatch) return { code, label: `Session ${code}`, years: '' };
  const legNum = parseInt(numMatch[1], 10);
  const suffix = numMatch[2].toUpperCase();
  const baseYear = 1989 + (legNum - 71) * 2;
  const years = `${baseYear}–${baseYear + 1}`;
  if (suffix === 'R') {
    return { code, label: `${legNum}th Regular Session`, years };
  }
  const specialNum = suffix.replace(/[^0-9]/g, '') || '1';
  return { code, label: `${legNum}th Special Session #${specialNum}`, years };
}

function decodeXmlEntities(str: string): string {
  return decodeHtmlEntities(str);
}

function unwrapXmlCdata(raw: string): string {
  const trimmed = raw.trim();
  const cdataMatch = trimmed.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  return cdataMatch ? cdataMatch[1].trim() : decodeHtmlEntities(trimmed);
}

function extractTag(xml: string, tag: string): string {
  const regex = new RegExp(`<(?:[a-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tag}\\s*>`, 'i');
  const m = xml.match(regex);
  return m ? unwrapXmlCdata(m[1]) : '';
}

function extractAllTags(xml: string, tag: string): string[] {
  const regex = new RegExp(`<(?:[a-z0-9_-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-z0-9_-]+:)?${tag}\\s*>`, 'gi');
  const results: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(xml)) !== null) {
    results.push(unwrapXmlCdata(m[1]));
  }
  return results;
}

function htmlToPlainText(html: string): string {
  return htmlToCleanPlainText(html);
}

function inferStageFromTlo(lastAction: string, committees: Array<{ status: string }>): BillStage {
  const lower = lastAction.toLowerCase();
  if (
    lower.includes('vetoed') &&
    !lower.includes('signed by the governor') &&
    !lower.includes('line-item veto')
  ) {
    return 'Vetoed';
  }
  if (
    lower.includes('signed by the governor') ||
    lower.includes('filed without the governor') ||
    lower.includes('filed with the secretary of state') ||
    lower.includes('effective on') ||
    lower.includes('effective immediately') ||
    lower.includes('became law')
  ) {
    return 'Signed';
  }
  if (lower.includes('enrolled')) return 'Enrolled';
  if (lower.includes('engrossed') || lower.includes('passed to third reading') || lower.includes('passed')) {
    return 'Engrossed';
  }
  if (committees.some((c) => c.status.toLowerCase().includes('out of committee'))) {
    return 'Committee Reported';
  }
  if (lower.includes('referred to') || lower.includes('hearing') || committees.length > 0) {
    return 'Committee Hearing';
  }
  if (lower.includes('pre-filed') || lower.includes('prefiled')) return 'Pre-Filed';
  return 'Filed';
}

function parseBillNumberMeta(billNumber: string): {
  chamber: Chamber;
  prefix: string;
  num: number;
  padded: string;
  bucket: string;
} {
  const cleaned = billNumber.replace(/\s+/g, ' ').trim().toUpperCase();
  const m = cleaned.match(/^([A-Z]+)\s*(\d+)$/);
  const prefix = m ? m[1] : 'HB';
  const num = m ? parseInt(m[2], 10) : 1;
  const chamber: Chamber = prefix.startsWith('S') ? 'Senate' : 'House';
  const padded = `${prefix}${String(num).padStart(5, '0')}`;
  const bucketStart = num < 100 ? 1 : Math.floor(num / 100) * 100;
  const bucketEnd = num < 100 ? 99 : bucketStart + 99;
  const bucket = `${prefix}${String(bucketStart).padStart(5, '0')}_${prefix}${String(bucketEnd).padStart(5, '0')}`;
  return { chamber, prefix, num, padded, bucket };
}

async function downloadString(client: ftp.Client, remotePath: string): Promise<string> {
  const chunks: Buffer[] = [];
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await client.downloadTo(writable, remotePath);
  return Buffer.concat(chunks).toString('utf8');
}

async function ensureFtpConnected(clientRef: { current: ftp.Client }): Promise<ftp.Client> {
  if (!clientRef.current.closed) {
    return clientRef.current;
  }
  const fresh = new ftp.Client(15000);
  await fresh.access({ host: 'ftp.legis.state.tx.us' });
  clientRef.current = fresh;
  return fresh;
}

async function withFtpRetry<T>(
  clientRef: { current: ftp.Client },
  operation: (client: ftp.Client) => Promise<T>
): Promise<T> {
  try {
    const c = await ensureFtpConnected(clientRef);
    return await operation(c);
  } catch (err) {
    const code = (err as { code?: number | string })?.code;
    // Do not retry permanent 550 "file/directory not found" errors
    if (code === 550) {
      throw err;
    }
    try {
      clientRef.current.close();
    } catch {
      // ignore close errors
    }
    const fresh = new ftp.Client(15000);
    await fresh.access({ host: 'ftp.legis.state.tx.us' });
    clientRef.current = fresh;
    return await operation(fresh);
  }
}

export async function listTloFtpSessions(): Promise<TloSessionInfo[]> {
  const client = new ftp.Client(10000);
  try {
    await client.access({ host: 'ftp.legis.state.tx.us' });
    const list = await client.list('/bills');
    const codes = list
      .filter((item) => item.isDirectory && /^\d+[A-Z0-9]+$/i.test(item.name))
      .map((item) => item.name)
      .sort((a, b) => {
        const na = parseInt(a, 10);
        const nb = parseInt(b, 10);
        if (na !== nb) return nb - na;
        return b.localeCompare(a);
      });
    return codes.map(formatSessionMetadata);
  } finally {
    client.close();
  }
}

const VERSION_LABELS: Record<string, string> = {
  I: 'Introduced (As Filed)',
  H: 'House Committee Report',
  S: 'Senate Committee Report',
  E: 'Engrossed',
  F: 'Enrolled (Final)',
};

const DOC_VERSION_LABELS: Record<string, string> = {
  I: 'As Introduced',
  H: 'House Committee Report',
  S: 'Senate Committee Report',
  E: 'Engrossed',
  F: 'Enrolled',
  A: 'Amended / Conference',
};

function summarizeTloDocument(plain: string, docType: 'analysis' | 'fiscal_note'): string {
  const lines = plain
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 25);

  if (docType === 'analysis') {
    const idx = lines.findIndex((l) =>
      /^(?:BACKGROUND AND PURPOSE|DIGEST|SUMMARY OF|AUTHOR'S|PURPOSE)/i.test(l)
    );
    if (idx >= 0 && lines[idx + 1]) {
      return lines
        .slice(idx + 1, idx + 3)
        .join(' ')
        .slice(0, 320);
    }
  } else {
    const idx = lines.findIndex((l) =>
      /(?:General Revenue|Fiscal Impact|No significant fiscal implication|Probable Revenue)/i.test(l)
    );
    if (idx >= 0) {
      return lines
        .slice(idx, idx + 2)
        .join(' ')
        .slice(0, 320);
    }
  }
  return lines.slice(0, 2).join(' ').slice(0, 320) || plain.slice(0, 260);
}

/**
 * Shared bucket directory index: lists each 100-bill directory ONCE across all workers
 * and indexes filenames by bill prefix (e.g. HB00001 -> ['HB00001I.htm', 'HB00001E.htm']).
 */
function createBucketIndexCache(
  session: string,
  subRoot: 'billtext/html' | 'witlistbill/html' | 'analysis/html' | 'fiscalnotes/html'
) {
  const cache = new Map<string, Promise<Map<string, string[]>>>();

  return (
    clientRef: { current: ftp.Client },
    billType: TloBillType,
    bucket: string
  ): Promise<Map<string, string[]>> => {
    const key = `${billType}/${bucket}`;
    const existing = cache.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const index = new Map<string, string[]>();
      const dirPath = `/bills/${session}/${subRoot}/${billType}/${bucket}`;
      try {
        const files = await withFtpRetry(clientRef, (c) => c.list(dirPath));
        for (const f of files) {
          if (!f.name.toLowerCase().endsWith('.htm')) continue;
          const prefixMatch = f.name.toUpperCase().match(/^([A-Z]+\d{5})/);
          if (!prefixMatch) continue;
          const pfx = prefixMatch[1];
          const list = index.get(pfx);
          if (list) list.push(f.name);
          else index.set(pfx, [f.name]);
        }
        for (const list of index.values()) {
          list.sort((a, b) => a.localeCompare(b));
        }
      } catch {
        // Directory may not exist for early pre-files or sessions with no hearings yet
      }
      return index;
    })();

    cache.set(key, promise);
    return promise;
  };
}

interface CoreIngestParams {
  session: string;
  billTypes: TloBillType[];
  limit: number | null;
  startNumber: number;
  includeBillText: boolean;
  includeWitnesses: boolean;
  includeDocuments: boolean;
  includeVideos: boolean;
  skipUnchanged: boolean;
  concurrency: number;
  job?: InternalJobState;
}

async function runConcurrentTloSync(params: CoreIngestParams): Promise<TloSyncResult> {
  const {
    session,
    billTypes,
    limit,
    startNumber,
    includeBillText,
    includeWitnesses,
    includeDocuments,
    includeVideos,
    skipUnchanged,
    concurrency,
    job,
  } = params;

  const sessMeta = formatSessionMetadata(session);
  db.prepare(
    `INSERT OR IGNORE INTO sessions (code, label, years, synced_at, bill_count)
     VALUES (?, ?, ?, ?, 0)`
  ).run(sessMeta.code, sessMeta.label, sessMeta.years, new Date().toISOString());

  if (!job?.cancelRequested) {
    try {
      await syncLegislatorsFromTloFtp(session, { fetchProfiles: false });
    } catch {
      // Roster report may not exist for older/special sessions; continue bill sync
    }
  }

  let videosIngested = 0;
  if (includeVideos && !job?.cancelRequested) {
    try {
      if (job) {
        job.phase = `Syncing House & Senate committee hearing video index for ${session}…`;
      }
      const videoRes = await syncCommitteeVideosForSession(session, { force: true });
      videosIngested = videoRes.totalSynced;
      if (job) {
        job.videosIngested = videosIngested;
        persistTloSyncJob(job);
      }
    } catch (err) {
      console.error(`Committee video sync skipped for ${session}:`, err);
    }
  }

  // 1. Discover bill XML files using a single discovery client
  const discoveryRef = { current: new ftp.Client(15000) };
  const candidates: DiscoveredBillItem[] = [];

  try {
    await discoveryRef.current.access({ host: 'ftp.legis.state.tx.us' });
    const perTypeLimit = limit !== null ? Math.max(1, Math.ceil(limit / billTypes.length)) : null;

    for (const billType of billTypes) {
      if (job?.cancelRequested) break;
      if (limit !== null && candidates.length >= limit) break;

      if (job) {
        job.phase = `Scanning ${session} ${billType.replace(/_/g, ' ')} directories…`;
      }

      const baseDir = `/bills/${session}/billhistory/${billType}`;
      let buckets: ftp.FileInfo[] = [];
      try {
        buckets = await withFtpRetry(discoveryRef, (c) => c.list(baseDir));
      } catch {
        continue;
      }

      const sortedBuckets = buckets
        .filter((b) => b.isDirectory)
        .sort((a, b) => a.name.localeCompare(b.name));

      const typeCandidates: DiscoveredBillItem[] = [];
      for (const bucket of sortedBuckets) {
        if (job?.cancelRequested) break;

        const rangeMatch = bucket.name.match(/(\d+)_[A-Z]+(\d+)/);
        if (rangeMatch) {
          const rangeEnd = parseInt(rangeMatch[2], 10);
          if (rangeEnd < startNumber) continue;
        }

        let files: ftp.FileInfo[] = [];
        try {
          files = await withFtpRetry(discoveryRef, (c) => c.list(`${baseDir}/${bucket.name}`));
        } catch {
          continue;
        }

        const xmlFiles = files
          .filter((f) => f.name.toLowerCase().endsWith('.xml'))
          .map((f) => {
            const m = f.name.match(/(\d+)\.xml$/i);
            return {
              billType,
              bucketName: bucket.name,
              remotePath: `${baseDir}/${bucket.name}/${f.name}`,
              fileName: f.name,
              num: m ? parseInt(m[1], 10) : 999999,
            };
          })
          .filter((f) => f.num >= startNumber)
          .sort((a, b) => a.num - b.num);

        typeCandidates.push(...xmlFiles);
        if (job) {
          job.totalDiscovered = candidates.length + typeCandidates.length;
        }
        if (perTypeLimit !== null && typeCandidates.length >= perTypeLimit) break;
      }

      const chosen = perTypeLimit !== null ? typeCandidates.slice(0, perTypeLimit) : typeCandidates;
      candidates.push(...chosen);
      if (job) {
        job.totalDiscovered = candidates.length;
      }
    }
  } finally {
    try {
      discoveryRef.current.close();
    } catch {
      // ignore
    }
  }

  if (job?.cancelRequested) {
    return {
      session,
      ingestedCount: job.ingestedCount,
      skippedCount: job.skippedCount,
      failedCount: job.failedCount,
      amendmentsIngested: job.amendmentsIngested,
      witnessesIngested: job.witnessesIngested,
      documentsIngested: job.documentsIngested,
      linksCreated: job.linksCreated,
      alertsTriggered: job.alertsTriggered,
      bills: job.recentBills,
      sourceHost: 'ftp://ftp.legis.state.tx.us',
    };
  }

  const finalQueue = limit !== null ? candidates.slice(0, limit) : candidates;
  if (job) {
    job.totalDiscovered = finalQueue.length;
    job.status = 'syncing';
    job.phase =
      finalQueue.length === 0
        ? `No matching XML files found in ${session}.`
        : `Syncing ${finalQueue.length.toLocaleString()} bills across ${concurrency} FTP workers…`;
  }

  // Prepared SQLite statements reused across all workers (better-sqlite3 is synchronous on main thread)
  const selectExistingStmt = db.prepare(
    `SELECT last_action, last_action_date, amendment_count FROM bills WHERE id = ?`
  );
  const upsertBillStmt = db.prepare(
    `INSERT INTO bills (
      id, session, bill_number, chamber, title, summary, statute_codes, status, stage,
      primary_author, coauthors_json, sponsors_json, cosponsors_json, committees_json,
      subjects_json, last_action, last_action_date, filed_date, source, full_text, full_text_html
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session = excluded.session,
      bill_number = excluded.bill_number,
      chamber = excluded.chamber,
      title = excluded.title,
      summary = excluded.summary,
      statute_codes = excluded.statute_codes,
      status = excluded.status,
      stage = excluded.stage,
      primary_author = excluded.primary_author,
      coauthors_json = excluded.coauthors_json,
      sponsors_json = excluded.sponsors_json,
      cosponsors_json = excluded.cosponsors_json,
      committees_json = excluded.committees_json,
      subjects_json = excluded.subjects_json,
      last_action = excluded.last_action,
      last_action_date = excluded.last_action_date,
      filed_date = excluded.filed_date,
      source = excluded.source,
      full_text = CASE
        WHEN length(excluded.full_text) >= length(bills.full_text) OR excluded.full_text != excluded.title
        THEN excluded.full_text
        ELSE bills.full_text
      END,
      full_text_html = CASE
        WHEN length(excluded.full_text_html) > 0 THEN excluded.full_text_html
        ELSE bills.full_text_html
      END`
  );
  const deleteActionsStmt = db.prepare(`DELETE FROM bill_actions WHERE bill_id = ?`);
  const insertActionStmt = db.prepare(
    `INSERT INTO bill_actions (id, bill_id, action_date, action_number, description)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       action_date = excluded.action_date,
       action_number = excluded.action_number,
       description = excluded.description`
  );
  const upsertAmendStmt = db.prepare(
    `INSERT INTO amendments (
      id, bill_id, version_code, version_label, amendment_number, sponsor, filed_date,
      disposition, yea_votes, nay_votes, pnv_votes, summary, full_text, full_text_html, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      version_code = excluded.version_code,
      version_label = excluded.version_label,
      amendment_number = excluded.amendment_number,
      sponsor = excluded.sponsor,
      filed_date = excluded.filed_date,
      disposition = excluded.disposition,
      yea_votes = excluded.yea_votes,
      nay_votes = excluded.nay_votes,
      pnv_votes = excluded.pnv_votes,
      summary = excluded.summary,
      full_text = excluded.full_text,
      full_text_html = CASE
        WHEN length(excluded.full_text_html) > 0 THEN excluded.full_text_html
        ELSE amendments.full_text_html
      END,
      sort_order = excluded.sort_order`
  );
  const checkBillExistsStmt = db.prepare(`SELECT id FROM bills WHERE id = ?`);
  const insertLinkStmt = db.prepare(
    `INSERT OR IGNORE INTO bill_links (id, source_bill_id, target_bill_id, link_type, notes, created_at)
     VALUES (?, ?, ?, 'Companion', 'Imported from TLO <companions> metadata', ?)`
  );
  const deleteWitnessesStmt = db.prepare(`DELETE FROM witness_registrations WHERE bill_id = ? AND source LIKE 'TLO FTP%'`);
  const insertWitnessStmt = db.prepare(
    `INSERT INTO witness_registrations
     (id, bill_id, chamber, committee_name, hearing_date, witness_name, affiliation, is_citizen_self, position, testified, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       chamber = excluded.chamber,
       committee_name = excluded.committee_name,
       hearing_date = excluded.hearing_date,
       witness_name = excluded.witness_name,
       affiliation = excluded.affiliation,
       is_citizen_self = excluded.is_citizen_self,
       position = excluded.position,
       testified = excluded.testified,
       source = excluded.source`
  );
  const upsertDocStmt = db.prepare(
    `INSERT INTO bill_documents
     (id, bill_id, doc_type, version_code, version_label, title, summary, full_text, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       doc_type = excluded.doc_type,
       version_code = excluded.version_code,
       version_label = excluded.version_label,
       title = excluded.title,
       summary = excluded.summary,
       full_text = excluded.full_text,
       source = excluded.source`
  );

  const getTextBucket = createBucketIndexCache(session, 'billtext/html');
  const getWitBucket = createBucketIndexCache(session, 'witlistbill/html');
  const getAnalysisBucket = createBucketIndexCache(session, 'analysis/html');
  const getFiscalBucket = createBucketIndexCache(session, 'fiscalnotes/html');

  const ingestedBills: Array<{ id: string; billNumber: string; title: string; stage: string }> = [];
  const ingestedBillIds: string[] = [];
  let ingestedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let amendmentsIngested = 0;
  let witnessesIngested = 0;
  let documentsIngested = 0;
  let linksCreated = 0;
  let processedCount = 0;
  let cursor = 0;

  const persistBillTransaction = db.transaction(
    (payload: {
      billId: string;
      billNumber: string;
      chamber: Chamber;
      caption: string;
      primaryAuthor: string;
      coauthors: string[];
      sponsors: string[];
      cosponsors: string[];
      committees: Array<{ name: string; chamber: Chamber; status: string; ayeVotes: number; nayVotes: number; subcommitteeName?: string }>;
      subjects: string[];
      statuteMatches: string[];
      lastAction: string;
      lastActionDate: string;
      filedDate: string;
      stage: BillStage;
      latestText: string;
      latestHtml: string;
      parsedActions: Array<{ id: string; actionDate: string; actionNumber: string; description: string }>;
      versionRows: Array<{ id: string; versionCode: string; versionLabel: string; text: string; html: string; sortOrder: number }>;
      companionNums: string[];
      witnessRows: Array<{
        id: string;
        chamber: Chamber;
        committeeName: string;
        hearingDate: string;
        witnessName: string;
        affiliation: string;
        isCitizenSelf: number;
        position: 'For' | 'Against' | 'On';
        testified: number;
      }>;
      documentRows: Array<{
        id: string;
        docType: 'analysis' | 'fiscal_note';
        versionCode: string;
        versionLabel: string;
        title: string;
        summary: string;
        fullText: string;
        source: string;
      }>;
    }) => {
      upsertBillStmt.run(
        payload.billId,
        session,
        payload.billNumber,
        payload.chamber,
        payload.caption,
        `TLO FTP Record (${session} ${payload.billNumber}) — ${payload.lastAction || 'Filed in ' + payload.chamber}. Primary author: ${payload.primaryAuthor}.`,
        JSON.stringify(payload.statuteMatches),
        payload.lastAction || payload.stage,
        payload.stage,
        payload.primaryAuthor,
        JSON.stringify(payload.coauthors),
        JSON.stringify(payload.sponsors),
        JSON.stringify(payload.cosponsors),
        JSON.stringify(payload.committees),
        JSON.stringify(payload.subjects),
        payload.lastAction,
        payload.lastActionDate,
        payload.filedDate,
        `ftp://ftp.legis.state.tx.us/bills/${session}`,
        payload.latestText,
        payload.latestHtml
      );

      deleteActionsStmt.run(payload.billId);
      for (const act of payload.parsedActions) {
        insertActionStmt.run(act.id, payload.billId, act.actionDate, act.actionNumber, act.description);
      }

      for (const vr of payload.versionRows) {
        let verDate = payload.filedDate;
        if (vr.versionCode === 'H') {
          verDate =
            payload.parsedActions.find((a) => /house.*committee|committee substitute|reported favorably/i.test(a.description))?.actionDate ||
            verDate;
        } else if (vr.versionCode === 'E') {
          verDate =
            payload.parsedActions.find((a) => /engrossed|passed to third|read 3rd time & passed/i.test(a.description))?.actionDate ||
            verDate;
        } else if (vr.versionCode === 'S') {
          verDate =
            payload.parsedActions.find((a) => /senate.*committee|reported favorably/i.test(a.description) && a.actionNumber.startsWith('S'))?.actionDate ||
            verDate;
        } else if (vr.versionCode === 'F') {
          verDate =
            payload.parsedActions.find((a) => /enrolled|signed by the governor/i.test(a.description))?.actionDate ||
            payload.lastActionDate ||
            verDate;
        }
        upsertAmendStmt.run(
          vr.id,
          payload.billId,
          vr.versionCode,
          vr.versionLabel,
          `${payload.billNumber} (${vr.versionCode})`,
          payload.primaryAuthor,
          verDate,
          vr.versionCode === 'F' ? 'Enacted' : vr.versionCode === 'I' ? 'Filed' : 'Substituted',
          payload.committees[0]?.ayeVotes ?? 0,
          payload.committees[0]?.nayVotes ?? 0,
          0,
          `${vr.versionLabel} downloaded from TLO FTP`,
          vr.text,
          vr.html,
          vr.sortOrder
        );
        syncAmendmentFts(vr.id);
      }

      let addedLinks = 0;
      for (const compNum of payload.companionNums) {
        const targetId = `${session}-${compNum.replace(/\s+/g, '')}`;
        if (targetId !== payload.billId && checkBillExistsStmt.get(targetId)) {
          const [canonSrc, canonTgt] = canonicalizeBillLinkPair(payload.billId, targetId, 'Companion');
          const info = insertLinkStmt.run(
            `lnk-${canonSrc}-${canonTgt}`,
            canonSrc,
            canonTgt,
            new Date().toISOString()
          );
          addedLinks += info.changes;
        }
      }

      if (payload.witnessRows.length > 0) {
        deleteWitnessesStmt.run(payload.billId);
        for (const w of payload.witnessRows) {
          insertWitnessStmt.run(
            w.id,
            payload.billId,
            w.chamber,
            w.committeeName,
            w.hearingDate,
            w.witnessName,
            w.affiliation,
            w.isCitizenSelf,
            w.position,
            w.testified,
            `TLO FTP witlistbill (${session})`
          );
        }
      }

      for (const d of payload.documentRows) {
        upsertDocStmt.run(
          d.id,
          payload.billId,
          d.docType,
          d.versionCode,
          d.versionLabel,
          d.title,
          d.summary,
          d.fullText,
          d.source
        );
      }

      const oppChamber: Chamber = payload.chamber === 'House' ? 'Senate' : 'House';
      upsertLegislatorRecord({
        shortName: payload.primaryAuthor,
        chamber: payload.chamber,
        session,
      });
      for (const ca of payload.coauthors) {
        upsertLegislatorRecord({ shortName: ca, chamber: payload.chamber, session });
      }
      for (const sp of payload.sponsors) {
        upsertLegislatorRecord({ shortName: sp, chamber: oppChamber, session });
      }
      for (const csp of payload.cosponsors) {
        upsertLegislatorRecord({ shortName: csp, chamber: oppChamber, session });
      }

      syncBillFts(payload.billId);
      recomputeBillMetrics(payload.billId);
      if (payload.documentRows.some((d) => d.docType === 'fiscal_note')) {
        recomputeBillFiscalImpact(payload.billId);
      }
      return addedLinks;
    }
  );

  const workerCount = Math.min(Math.max(concurrency, 1), Math.max(1, finalQueue.length));

  const runWorker = async () => {
    const clientRef = { current: new ftp.Client(15000) };
    try {
      await clientRef.current.access({ host: 'ftp.legis.state.tx.us' });

      while (true) {
        if (job?.cancelRequested) break;
        const myIdx = cursor++;
        if (myIdx >= finalQueue.length) break;

        const item = finalQueue[myIdx];
        try {
          const xml = await withFtpRetry(clientRef, (c) => downloadString(c, item.remotePath));
          const rawBillAttr = xml.match(/bill="([^"]+)"/i)?.[1] ?? '';
          const billNumber =
            rawBillAttr.replace(/^\d+\([A-Z0-9]+\)\s*/i, '').trim() ||
            item.fileName.replace(/\.xml$/i, '');
          const billId = `${session}-${billNumber.replace(/\s+/g, '')}`;
          const meta = parseBillNumberMeta(billNumber);

          const caption = extractTag(xml, 'caption') || `${billNumber} (${session})`;
          const lastAction = extractTag(xml, 'lastaction');
          const lastActionDateMatch = lastAction.match(/^(\d{1,2}\/\d{1,2}\/\d{4})/);
          const rawLastDate = lastActionDateMatch ? lastActionDateMatch[1] : '';
          const lastActionDate = normalizeIsoDate(rawLastDate) || rawLastDate;

          if (skipUnchanged) {
            const existing = selectExistingStmt.get(billId) as
              | { last_action: string; last_action_date: string; amendment_count: number }
              | undefined;
            if (
              existing &&
              existing.last_action === lastAction &&
              (existing.last_action_date === lastActionDate || existing.last_action_date === rawLastDate) &&
              (!includeBillText || existing.amendment_count > 0)
            ) {
              skippedCount++;
              processedCount++;
              if (job) {
                job.skippedCount = skippedCount;
                job.processedCount = processedCount;
              }
              continue;
            }
          }

          const authors = extractTag(xml, 'authors')
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean);
          const coauthors = extractTag(xml, 'coauthors')
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean);
          const sponsors = extractTag(xml, 'sponsors')
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean);
          const cosponsors = extractTag(xml, 'cosponsors')
            .split('|')
            .map((s) => s.trim())
            .filter(Boolean);

          const subjectsXml = extractTag(xml, 'subjects');
          const subjects = extractAllTags(subjectsXml, 'subject').map((s) =>
            s.replace(/\s*\([A-Z0-9]+\)$/, '').trim()
          );

          const committeesXml = extractTag(xml, 'committees');
          const committees: Array<{
            name: string;
            chamber: Chamber;
            status: string;
            ayeVotes: number;
            nayVotes: number;
            subcommitteeName?: string;
          }> = [];
          const comRegex = /<(house|senate)\s+([^>]+?)\/?>/gi;
          let cm: RegExpExecArray | null;
          while ((cm = comRegex.exec(committeesXml)) !== null) {
            const cChamber: Chamber = cm[1].toLowerCase() === 'senate' ? 'Senate' : 'House';
            const attrs = cm[2];
            const name = decodeXmlEntities(attrs.match(/name="([^"]*)"/i)?.[1] ?? '');
            const status = decodeXmlEntities(attrs.match(/status="([^"]*)"/i)?.[1] ?? 'Pending');
            const ayeVotes = parseInt(attrs.match(/ayeVotes="(\d+)"/i)?.[1] ?? '0', 10);
            const nayVotes = parseInt(attrs.match(/nayVotes="(\d+)"/i)?.[1] ?? '0', 10);
            const subcommitteeName = decodeXmlEntities(
              attrs.match(/subcommitteeName="([^"]*)"/i)?.[1] ?? ''
            ).trim();
            if (name) {
              committees.push({
                name,
                chamber: cChamber,
                status,
                ayeVotes,
                nayVotes,
                ...(subcommitteeName ? { subcommitteeName } : {}),
              });
            }
          }

          const actionsXml = extractTag(xml, 'actions');
          const actionBlocks = extractAllTags(actionsXml, 'action');
          const parsedActions = actionBlocks.map((block, idx) => {
            const rawDate = extractTag(block, 'date');
            return {
              id: `${billId}-act-${idx + 1}`,
              actionDate: normalizeIsoDate(rawDate) || rawDate,
              actionNumber: extractTag(block, 'actionNumber'),
              description: extractTag(block, 'description'),
            };
          });

          const filedDate = parsedActions[0]?.actionDate || lastActionDate || 'Pre-Filed';
          const stage = inferStageFromTlo(lastAction, committees);

          let latestText = caption;
          let latestHtml = '';
          const versionRows: Array<{
            id: string;
            versionCode: string;
            versionLabel: string;
            text: string;
            html: string;
            sortOrder: number;
          }> = [];

          const targetBucket = item.bucketName || meta.bucket;

          if (includeBillText) {
            const bucketMap = await getTextBucket(clientRef, item.billType, targetBucket);
            const matchingNames = bucketMap.get(meta.padded) ?? [];
            const orderMap: Record<string, number> = { I: 1, H: 2, E: 3, S: 4, F: 5 };
            const textDir = `/bills/${session}/billtext/html/${item.billType}/${targetBucket}`;

            for (const fileName of matchingNames) {
              if (job?.cancelRequested) break;
              const vMatch = fileName.match(/([IHESF])\.htm$/i);
              const vCode = vMatch ? vMatch[1].toUpperCase() : 'I';
              try {
                const html = await withFtpRetry(clientRef, (c) =>
                  downloadString(c, `${textDir}/${fileName}`)
                );
                const plain = htmlToPlainText(html);
                const redlineHtml = tloBillHtmlToRedlineHtml(html);
                if (plain) {
                  versionRows.push({
                    id: `${billId}-ver-${vCode}`,
                    versionCode: vCode,
                    versionLabel: VERSION_LABELS[vCode] ?? `Version ${vCode}`,
                    text: plain,
                    html: redlineHtml,
                    sortOrder: orderMap[vCode] ?? 2,
                  });
                }
              } catch {
                // Skip unreadable HTML version
              }
            }
            versionRows.sort((a, b) => a.sortOrder - b.sortOrder);
            if (versionRows.length > 0) {
              latestText = versionRows[versionRows.length - 1].text;
              latestHtml = versionRows[versionRows.length - 1].html;
            }
          }

          const witnessRows: Array<{
            id: string;
            chamber: Chamber;
            committeeName: string;
            hearingDate: string;
            witnessName: string;
            affiliation: string;
            isCitizenSelf: number;
            position: 'For' | 'Against' | 'On';
            testified: number;
          }> = [];

          if (includeWitnesses) {
            const witMap = await getWitBucket(clientRef, item.billType, targetBucket);
            const matchingWit = witMap.get(meta.padded) ?? [];
            const witDir = `/bills/${session}/witlistbill/html/${item.billType}/${targetBucket}`;

            for (const wfName of matchingWit) {
              if (job?.cancelRequested) break;
              try {
                const witHtml = await withFtpRetry(clientRef, (c) =>
                  downloadString(c, `${witDir}/${wfName}`)
                );
                const witChamber: Chamber = wfName.toUpperCase().endsWith('S.HTM')
                  ? 'Senate'
                  : 'House';
                const parsedWit = parseWitnessListHtml(
                  witHtml,
                  billId,
                  witChamber,
                  committees[0]?.name || 'Standing Committee'
                );
                for (const w of parsedWit) {
                  witnessRows.push({
                    id: `${w.id}-${witChamber}`,
                    chamber: witChamber,
                    committeeName: w.committeeName,
                    hearingDate: w.hearingDate,
                    witnessName: w.witnessName,
                    affiliation: w.affiliation,
                    isCitizenSelf: w.isCitizenSelf,
                    position: w.position,
                    testified: w.testified,
                  });
                }
              } catch {
                // Skip unreadable witness HTML
              }
            }
          }

          const documentRows: Array<{
            id: string;
            docType: 'analysis' | 'fiscal_note';
            versionCode: string;
            versionLabel: string;
            title: string;
            summary: string;
            fullText: string;
            source: string;
          }> = [];

          if (includeDocuments) {
            const docSpecs: Array<{
              docType: 'analysis' | 'fiscal_note';
              subRoot: 'analysis/html' | 'fiscalnotes/html';
              getBucket: ReturnType<typeof createBucketIndexCache>;
              labelPrefix: string;
            }> = [
              {
                docType: 'analysis',
                subRoot: 'analysis/html',
                getBucket: getAnalysisBucket,
                labelPrefix: 'Bill Analysis',
              },
              {
                docType: 'fiscal_note',
                subRoot: 'fiscalnotes/html',
                getBucket: getFiscalBucket,
                labelPrefix: 'LBB Fiscal Note',
              },
            ];

            for (const spec of docSpecs) {
              const docMap = await spec.getBucket(clientRef, item.billType, targetBucket);
              const matchingDocs = docMap.get(meta.padded) ?? [];
              const docDir = `/bills/${session}/${spec.subRoot}/${item.billType}/${targetBucket}`;

              for (const dfName of matchingDocs) {
                if (job?.cancelRequested) break;
                const vMatch = dfName.match(/([IHESFA])\.htm$/i);
                const vCode = vMatch ? vMatch[1].toUpperCase() : 'H';
                const vLabel = DOC_VERSION_LABELS[vCode] ?? `Version ${vCode}`;
                try {
                  const docHtml = await withFtpRetry(clientRef, (c) =>
                    downloadString(c, `${docDir}/${dfName}`)
                  );
                  const plain = htmlToPlainText(docHtml);
                  if (plain) {
                    documentRows.push({
                      id: `${billId}-doc-${spec.docType}-${vCode}`,
                      docType: spec.docType,
                      versionCode: vCode,
                      versionLabel: vLabel,
                      title: `${billNumber} ${spec.labelPrefix} (${vLabel})`,
                      summary: summarizeTloDocument(plain, spec.docType),
                      fullText: plain,
                      source: `TLO FTP ${spec.subRoot} (${dfName})`,
                    });
                  }
                } catch {
                  // Skip unreadable analysis/fiscal note HTML
                }
              }
            }
          }

          const companionsXml = extractTag(xml, 'companions');
          const companionSet = new Set<string>();
          for (const cmMatch of companionsXml.matchAll(/\b(HB|SB|HJR|SJR|HCR|SCR)\s*0*(\d+)\b/gi)) {
            companionSet.add(`${cmMatch[1].toUpperCase()} ${parseInt(cmMatch[2], 10)}`);
          }
          const companionNums = Array.from(companionSet);

          const primaryAuthor = authors[0] || 'Unassigned';
          const statuteMatches = extractTexasStatuteCodes(`${caption}\n${latestText}`);

          const addedLinks = persistBillTransaction({
            billId,
            billNumber,
            chamber: meta.chamber,
            caption,
            primaryAuthor,
            coauthors,
            sponsors,
            cosponsors,
            committees,
            subjects,
            statuteMatches,
            lastAction,
            lastActionDate,
            filedDate,
            stage,
            latestText,
            latestHtml,
            parsedActions,
            versionRows,
            companionNums,
            witnessRows,
            documentRows,
          });

          ingestedCount++;
          ingestedBillIds.push(billId);
          amendmentsIngested += versionRows.length;
          witnessesIngested += witnessRows.length;
          documentsIngested += documentRows.length;
          linksCreated += addedLinks;
          processedCount++;

          const summaryEntry = { id: billId, billNumber, title: caption, stage };
          if (job) {
            job.ingestedCount = ingestedCount;
            job.amendmentsIngested = amendmentsIngested;
            job.witnessesIngested = witnessesIngested;
            job.documentsIngested = documentsIngested;
            job.linksCreated = linksCreated;
            job.processedCount = processedCount;
            job.recentBills.unshift(summaryEntry);
            if (job.recentBills.length > 25) job.recentBills.length = 25;
            if (ingestedCount % 25 === 0) {
              persistTloSyncJob(job);
            }
            if (ingestedCount % 100 === 0) {
              refreshSessionCounts();
              job.phase = `Syncing ${processedCount.toLocaleString()} / ${finalQueue.length.toLocaleString()} bills (${workerCount} FTP workers)…`;
            }
            if (ingestedCount % 500 === 0) {
              job.alertsTriggered += evaluateAlertRules();
            }
          } else {
            ingestedBills.push(summaryEntry);
          }
        } catch (err) {
          failedCount++;
          processedCount++;
          const errMsg = err instanceof Error ? err.message : String(err);
          const billLabel = item.fileName.replace(/\.xml$/i, '');
          console.warn(`[TLO Sync] Failed to ingest ${session} ${billLabel}:`, errMsg);
          if (job) {
            job.failedCount = failedCount;
            job.processedCount = processedCount;
            job.recentErrors.unshift({
              billNumber: billLabel,
              error: errMsg.slice(0, 240),
              timestamp: new Date().toISOString(),
            });
            if (job.recentErrors.length > 50) job.recentErrors.length = 50;
            if (failedCount % 5 === 0) {
              persistTloSyncJob(job);
            }
          }
        }
      }
    } finally {
      try {
        clientRef.current.close();
      } catch {
        // ignore
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  let finalAlerts = 0;
  if (db.open) {
    db.prepare(`UPDATE sessions SET synced_at = ? WHERE code = ?`).run(new Date().toISOString(), session);
    backfillPoliticiansFromBills();
    for (const bid of ingestedBillIds) {
      syncBillNormalizedRelations(bid);
    }
    refreshSessionCounts();
    relinkAllRulesToBills();
    finalAlerts = evaluateAlertRules();
    if (job) {
      job.alertsTriggered += finalAlerts;
    }
    bumpDbMutationVersion();
  }

  return {
    session,
    ingestedCount,
    skippedCount,
    failedCount,
    amendmentsIngested,
    witnessesIngested,
    documentsIngested,
    videosIngested,
    linksCreated,
    alertsTriggered: job ? job.alertsTriggered : finalAlerts,
    bills: job ? job.recentBills : ingestedBills,
    sourceHost: 'ftp://ftp.legis.state.tx.us',
  };
}

export async function syncFromTloFtp(options: TloSyncOptions): Promise<TloSyncResult> {
  const session = options.session.trim();
  const billTypes: TloBillType[] = options.billTypes?.length
    ? options.billTypes
    : ['house_bills', 'senate_bills'];
  const limit = Math.min(Math.max(options.limit ?? 20, 1), 200);
  const startNumber = Math.max(options.startNumber ?? 1, 1);
  const includeBillText = options.includeBillText !== false;
  const includeWitnesses = options.includeWitnesses ?? includeBillText;
  const includeDocuments = options.includeDocuments ?? includeBillText;
  const includeVideos = options.includeVideos !== false;
  const skipUnchanged = options.skipUnchanged ?? false;
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 6);

  return runConcurrentTloSync({
    session,
    billTypes,
    limit,
    startNumber,
    includeBillText,
    includeWitnesses,
    includeDocuments,
    includeVideos,
    skipUnchanged,
    concurrency,
  });
}

export interface TloSyncJobOptions {
  session: string;
  mode: 'full' | 'batch';
  billTypes?: TloBillType[];
  limit?: number;
  startNumber?: number;
  includeBillText?: boolean;
  includeWitnesses?: boolean;
  includeDocuments?: boolean;
  includeVideos?: boolean;
  skipUnchanged?: boolean;
  concurrency?: number;
}

export function startTloSyncJob(options: TloSyncJobOptions): TloSyncJob {
  // Reuse active running job if one is already running so modest servers don't double-load FTP
  const existingRunning = getLatestRunningTloSyncJob();
  if (existingRunning) {
    return existingRunning;
  }

  const session = options.session.trim();
  const billTypes: TloBillType[] = options.billTypes?.length
    ? options.billTypes
    : ['house_bills', 'senate_bills'];
  const mode = options.mode === 'batch' ? 'batch' : 'full';
  const limit = mode === 'full' ? null : Math.min(Math.max(options.limit ?? 100, 1), 5000);
  const startNumber = Math.max(options.startNumber ?? 1, 1);
  const includeBillText = options.includeBillText !== false;
  const includeWitnesses = options.includeWitnesses ?? includeBillText;
  const includeDocuments = options.includeDocuments ?? includeBillText;
  const includeVideos = options.includeVideos !== false;
  const skipUnchanged = options.skipUnchanged !== false;
  const concurrency = Math.min(Math.max(options.concurrency ?? 4, 1), 6);

  const id = `tlo-${session}-${Date.now()}`;
  const job: InternalJobState = {
    id,
    session,
    mode,
    billTypes,
    includeBillText,
    includeWitnesses,
    includeDocuments,
    includeVideos,
    skipUnchanged,
    concurrency,
    status: 'discovering',
    phase: `Connecting to ftp.legis.state.tx.us for ${session}…`,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    totalDiscovered: 0,
    processedCount: 0,
    ingestedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    amendmentsIngested: 0,
    witnessesIngested: 0,
    documentsIngested: 0,
    videosIngested: 0,
    linksCreated: 0,
    alertsTriggered: 0,
    recentBills: [],
    recentErrors: [],
    error: null,
    sourceHost: 'ftp://ftp.legis.state.tx.us',
    cancelRequested: false,
  };

  activeJobs.set(id, job);
  jobOrder.unshift(id);
  if (jobOrder.length > 10) {
    const oldId = jobOrder.pop();
    if (oldId) activeJobs.delete(oldId);
  }
  persistTloSyncJob(job);

  void runConcurrentTloSync({
    session,
    billTypes,
    limit,
    startNumber,
    includeBillText,
    includeWitnesses,
    includeDocuments,
    includeVideos,
    skipUnchanged,
    concurrency,
    job,
  })
    .then(() => {
      job.status = job.cancelRequested ? 'cancelled' : 'completed';
      job.phase = job.cancelRequested
        ? `Cancelled after ${job.ingestedCount.toLocaleString()} synced (${job.skippedCount.toLocaleString()} skipped).`
        : `Completed ${job.session}: ${job.ingestedCount.toLocaleString()} synced, ${job.skippedCount.toLocaleString()} unchanged skipped${job.failedCount > 0 ? `, ${job.failedCount.toLocaleString()} failed` : ''}.`;
      job.finishedAt = new Date().toISOString();
      persistTloSyncJob(job);
    })
    .catch((err) => {
      job.status = 'error';
      job.error = err instanceof Error ? err.message : 'TLO FTP synchronization failed';
      job.phase = `Sync stopped: ${job.error}`;
      job.finishedAt = new Date().toISOString();
      persistTloSyncJob(job);
    });

  return serializeJob(job);
}

export function getTloSyncJob(jobId: string): TloSyncJob | undefined {
  const job = activeJobs.get(jobId);
  if (job) return serializeJob(job);
  const row = db
    .prepare(`SELECT * FROM tlo_sync_jobs WHERE id = ? AND job_type = 'ftp_sync'`)
    .get(jobId) as PersistedTloJobRow | undefined;
  return row ? hydratePersistedTloJob(row) : undefined;
}

export function getLatestRunningTloSyncJob(): TloSyncJob | undefined {
  for (const id of jobOrder) {
    const job = activeJobs.get(id);
    if (job && (job.status === 'discovering' || job.status === 'syncing')) {
      return serializeJob(job);
    }
  }
  return undefined;
}

export function getLatestTloSyncJob(): TloSyncJob | undefined {
  const running = getLatestRunningTloSyncJob();
  if (running) return running;
  const firstId = jobOrder[0];
  if (firstId) {
    const job = activeJobs.get(firstId);
    if (job) return serializeJob(job);
  }
  const row = db
    .prepare(`SELECT * FROM tlo_sync_jobs WHERE job_type = 'ftp_sync' ORDER BY started_at DESC LIMIT 1`)
    .get() as PersistedTloJobRow | undefined;
  return row ? hydratePersistedTloJob(row) : undefined;
}

export function cancelTloSyncJob(jobId: string): TloSyncJob | undefined {
  const job = activeJobs.get(jobId);
  if (!job) return undefined;
  job.cancelRequested = true;
  if (job.status === 'discovering' || job.status === 'syncing') {
    job.phase = 'Cancelling after in-flight FTP downloads finish…';
  }
  persistTloSyncJob(job);
  return serializeJob(job);
}

export interface TloLegislatorSyncResult {
  session: string;
  totalFound: number;
  createdCount: number;
  updatedCount: number;
  houseCount: number;
  senateCount: number;
  sourceHost: string;
}

interface ParsedTloAuthorLink {
  href: string;
  shortName: string;
  chamber: Chamber;
}

function parseAuthorIndexHtml(html: string): ParsedTloAuthorLink[] {
  const results: ParsedTloAuthorLink[] = [];
  const seen = new Set<string>();
  const linkRegex = /<a\s+href="(A\d+\.htm)"[^>]*>([\s\S]*?)\(([HS])-[A-Z0-9]+\)<\/a>/gi;
  let m: RegExpExecArray | null;

  while ((m = linkRegex.exec(html)) !== null) {
    const href = m[1];
    const shortName = decodeXmlEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const chamber: Chamber = m[3].toUpperCase() === 'S' ? 'Senate' : 'House';
    if (!shortName) continue;
    const key = `${chamber}::${shortName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ href, shortName, chamber });
  }

  return results;
}

function parseAuthorProfileHtml(html: string): {
  fullName?: string;
  billsAuthored?: number;
  billsPassed?: number;
} {
  const titleMatch = html.match(
    /<span[^>]*class=["']?TitleItem["']?[^>]*>\s*(?:Senator|Representative)\s+([^<]+)<\/span>/i
  );
  const fullName = titleMatch
    ? decodeXmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim()
    : undefined;

  const totalMatch = html.match(/Number of Bills:\s*(\d+)/i);
  const billsAuthored = totalMatch ? parseInt(totalMatch[1], 10) : undefined;

  const actionChunks = html.split(/Last\s+Action\s*:/i).slice(1);
  let billsPassed = 0;
  for (const chunk of actionChunks) {
    const head = chunk.slice(0, 260);
    if (/(?:Signed by the Governor|Effective on|Effective immediately)/i.test(head)) {
      billsPassed++;
    }
  }

  return {
    fullName,
    billsAuthored,
    billsPassed: billsAuthored !== undefined ? billsPassed : undefined,
  };
}

export async function syncLegislatorsFromTloFtp(
  session: string,
  options?: { fetchProfiles?: boolean; concurrency?: number }
): Promise<TloLegislatorSyncResult> {
  const cleanSession = session.trim() || '89R';
  const fetchProfiles = options?.fetchProfiles !== false;
  const concurrency = Math.min(Math.max(options?.concurrency ?? 4, 1), 6);

  const clientRef = { current: new ftp.Client(15000) };
  let authors: ParsedTloAuthorLink[] = [];
  try {
    await clientRef.current.access({ host: 'ftp.legis.state.tx.us' });
    const indexHtml = await withFtpRetry(clientRef, (c) =>
      downloadString(c, `/bills/${cleanSession}/reports/author/index.htm`)
    );
    authors = parseAuthorIndexHtml(indexHtml);
  } finally {
    try {
      clientRef.current.close();
    } catch {
      // ignore
    }
  }

  const enriched: Array<
    ParsedTloAuthorLink & { fullName?: string; billsAuthored?: number; billsPassed?: number }
  > = authors.map((a) => ({ ...a }));

  if (fetchProfiles && enriched.length > 0) {
    let cursor = 0;
    const workerCount = Math.min(concurrency, enriched.length);
    const runProfileWorker = async () => {
      const workerRef = { current: new ftp.Client(15000) };
      try {
        await workerRef.current.access({ host: 'ftp.legis.state.tx.us' });
        while (true) {
          const idx = cursor++;
          if (idx >= enriched.length) break;
          const entry = enriched[idx];
          try {
            const profileHtml = await withFtpRetry(workerRef, (c) =>
              downloadString(c, `/bills/${cleanSession}/reports/author/${entry.href}`)
            );
            const parsed = parseAuthorProfileHtml(profileHtml);
            entry.fullName = parsed.fullName;
            entry.billsAuthored = parsed.billsAuthored;
            entry.billsPassed = parsed.billsPassed;
          } catch {
            // Keep index entry if profile HTML fails to load
          }
        }
      } finally {
        try {
          workerRef.current.close();
        } catch {
          // ignore
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runProfileWorker()));
  }

  let createdCount = 0;
  let updatedCount = 0;
  let houseCount = 0;
  let senateCount = 0;

  const commitTx = db.transaction(() => {
    for (const entry of enriched) {
      if (entry.chamber === 'House') houseCount++;
      else senateCount++;

      const wasCreated = upsertLegislatorRecord({
        shortName: entry.shortName,
        chamber: entry.chamber,
        fullName: entry.fullName,
        session: cleanSession,
        billsAuthored: entry.billsAuthored,
        billsPassed: entry.billsPassed,
      });
      if (wasCreated) createdCount++;
      else updatedCount++;
    }
  });
  if (db.open) {
    commitTx();
    createdCount += backfillPoliticiansFromBills();
    bumpDbMutationVersion();
  }

  return {
    session: cleanSession,
    totalFound: enriched.length,
    createdCount,
    updatedCount,
    houseCount,
    senateCount,
    sourceHost: 'ftp://ftp.legis.state.tx.us',
  };
}

const VERSION_SORT_ORDER: Record<string, number> = { I: 1, H: 2, E: 3, S: 4, F: 5 };

async function fetchTloBillHtmlViaHttps(
  session: string,
  paddedBill: string,
  versionCode: string
): Promise<string | null> {
  const url = `https://capitol.texas.gov/tlodocs/${encodeURIComponent(session)}/billtext/html/${paddedBill}${versionCode}.htm`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'TexasCapitolLedger/1.0 (+local legislative archive)',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      return await res.text();
    } catch (err) {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * Fetches official TLO HTML bill text versions for a single bill on demand,
 * preserving <u> (proposed additions) and <s> (proposed deletions) in full_text_html.
 * Tries TLO HTTPS first (~150ms), falling back to TLO FTP if needed.
 */
export async function fetchAndStoreBillRedlineHtml(billId: string): Promise<{
  fullTextHtml: string;
  versionsUpdated: number;
}> {
  const bill = db
    .prepare(`SELECT id, session, bill_number FROM bills WHERE id = ?`)
    .get(billId) as { id: string; session: string; bill_number: string } | undefined;

  if (!bill) {
    throw new Error('Bill not found');
  }

  const meta = parseBillNumberMeta(bill.bill_number);
  const billTypeMap: Record<string, TloBillType> = {
    HB: 'house_bills',
    SB: 'senate_bills',
    HJR: 'house_joint_resolutions',
    SJR: 'senate_joint_resolutions',
  };
  const billType = billTypeMap[meta.prefix];
  if (!billType) {
    throw new Error(`Unsupported bill prefix "${meta.prefix}" for TLO billtext lookup`);
  }

  const existingVersions = (
    db
      .prepare(
        `SELECT DISTINCT version_code AS versionCode FROM amendments WHERE bill_id = ? AND version_code IS NOT NULL AND version_code != ''`
      )
      .all(bill.id) as Array<{ versionCode: string }>
  )
    .map((r) => r.versionCode.toUpperCase())
    .sort((a, b) => (VERSION_SORT_ORDER[a] ?? 2) - (VERSION_SORT_ORDER[b] ?? 2));

  const targetVersions = existingVersions.length > 0 ? existingVersions : ['I', 'H', 'E', 'S', 'F'];
  const downloaded: Array<{ versionCode: string; html: string; plain: string; sortOrder: number }> = [];

  // Fast path: fetch directly from official TLO HTTPS mirror
  for (const vCode of targetVersions) {
    try {
      const rawHtml = await fetchTloBillHtmlViaHttps(bill.session, meta.padded, vCode);
      if (!rawHtml) continue;
      const redlineHtml = tloBillHtmlToRedlineHtml(rawHtml);
      if (redlineHtml) {
        downloaded.push({
          versionCode: vCode,
          html: redlineHtml,
          plain: htmlToPlainText(rawHtml),
          sortOrder: VERSION_SORT_ORDER[vCode] ?? 2,
        });
      }
    } catch {
      // Continue and fall back to FTP if HTTPS fails
    }
  }

  // Fallback: TLO FTP directory listing if HTTPS returned nothing
  if (downloaded.length === 0) {
    const dirPath = `/bills/${bill.session}/billtext/html/${billType}/${meta.bucket}`;
    const clientRef = { current: new ftp.Client(15000) };

    try {
      await clientRef.current.access({ host: 'ftp.legis.state.tx.us' });
      const files = await withFtpRetry(clientRef, (c) => c.list(dirPath));
      const matching = files
        .map((f) => f.name)
        .filter((name) => name.toUpperCase().startsWith(meta.padded) && name.toLowerCase().endsWith('.htm'))
        .sort((a, b) => a.localeCompare(b));

      for (const fileName of matching) {
        const vMatch = fileName.match(/([IHESF])\.htm$/i);
        const vCode = vMatch ? vMatch[1].toUpperCase() : 'I';
        try {
          const rawHtml = await withFtpRetry(clientRef, (c) => downloadString(c, `${dirPath}/${fileName}`));
          const redlineHtml = tloBillHtmlToRedlineHtml(rawHtml);
          const plain = htmlToPlainText(rawHtml);
          if (redlineHtml) {
            downloaded.push({
              versionCode: vCode,
              html: redlineHtml,
              plain,
              sortOrder: VERSION_SORT_ORDER[vCode] ?? 2,
            });
          }
        } catch {
          // Skip unreadable version file
        }
      }
    } finally {
      try {
        clientRef.current.close();
      } catch {
        // ignore
      }
    }
  }

  downloaded.sort((a, b) => a.sortOrder - b.sortOrder);
  if (downloaded.length === 0) {
    return { fullTextHtml: '', versionsUpdated: 0 };
  }

  const latest = downloaded[downloaded.length - 1];
  const updBill = db.prepare(`UPDATE bills SET full_text_html = ? WHERE id = ?`);
  const updAmend = db.prepare(`UPDATE amendments SET full_text_html = ? WHERE bill_id = ? AND version_code = ?`);

  const tx = db.transaction(() => {
    updBill.run(latest.html, bill.id);
    for (const d of downloaded) {
      updAmend.run(d.html, bill.id, d.versionCode);
    }
  });
  tx();
  bumpDbMutationVersion();

  return {
    fullTextHtml: latest.html,
    versionsUpdated: downloaded.length,
  };
}

export interface RedlineSessionCoverage {
  session: string;
  totalBills: number;
  withHtml: number;
  missingHtml: number;
  versionsTotal: number;
  versionsWithHtml: number;
}

export interface RedlineHtmlCoverage {
  totalBills: number;
  withHtml: number;
  missingHtml: number;
  versionsTotal: number;
  versionsWithHtml: number;
  bySession: RedlineSessionCoverage[];
}

export function getRedlineHtmlCoverage(): RedlineHtmlCoverage {
  const billRows = db
    .prepare(
      `SELECT
        session,
        COUNT(*) AS totalBills,
        SUM(CASE WHEN full_text_html IS NOT NULL AND full_text_html != '' THEN 1 ELSE 0 END) AS withHtml
      FROM bills
      GROUP BY session
      ORDER BY session DESC`
    )
    .all() as Array<{ session: string; totalBills: number; withHtml: number }>;

  const amendRows = db
    .prepare(
      `SELECT
        b.session AS session,
        COUNT(*) AS versionsTotal,
        SUM(CASE WHEN a.full_text_html IS NOT NULL AND a.full_text_html != '' THEN 1 ELSE 0 END) AS versionsWithHtml
      FROM amendments a
      JOIN bills b ON b.id = a.bill_id
      GROUP BY b.session`
    )
    .all() as Array<{ session: string; versionsTotal: number; versionsWithHtml: number }>;

  const amendMap = new Map(amendRows.map((r) => [r.session, r]));
  let totalBills = 0;
  let withHtml = 0;
  let versionsTotal = 0;
  let versionsWithHtml = 0;

  const bySession: RedlineSessionCoverage[] = billRows.map((r) => {
    const am = amendMap.get(r.session);
    const vTot = am?.versionsTotal ?? 0;
    const vHtml = am?.versionsWithHtml ?? 0;
    totalBills += r.totalBills;
    withHtml += r.withHtml;
    versionsTotal += vTot;
    versionsWithHtml += vHtml;
    return {
      session: r.session,
      totalBills: r.totalBills,
      withHtml: r.withHtml,
      missingHtml: Math.max(0, r.totalBills - r.withHtml),
      versionsTotal: vTot,
      versionsWithHtml: vHtml,
    };
  });

  return {
    totalBills,
    withHtml,
    missingHtml: Math.max(0, totalBills - withHtml),
    versionsTotal,
    versionsWithHtml,
    bySession,
  };
}

export interface RedlineBackfillOptions {
  session?: string;
  includeAllVersions?: boolean;
  concurrency?: number;
}

export interface RedlineBackfillJob {
  id: string;
  session: string;
  includeAllVersions: boolean;
  concurrency: number;
  status: 'running' | 'completed' | 'cancelled' | 'error';
  phase: string;
  startedAt: string;
  finishedAt: string | null;
  totalBills: number;
  processedBills: number;
  updatedBills: number;
  versionsUpdated: number;
  notFoundBills: number;
  failedBills: number;
  recentBills: Array<{ id: string; session: string; billNumber: string; versions: number }>;
  error: string | null;
}

interface InternalRedlineBackfillJob extends RedlineBackfillJob {
  cancelRequested: boolean;
}

let currentRedlineJob: InternalRedlineBackfillJob | null = null;

function serializeRedlineJob(job: InternalRedlineBackfillJob): RedlineBackfillJob {
  const { cancelRequested: _ignored, ...pub } = job;
  return { ...pub, recentBills: [...job.recentBills] };
}

function persistRedlineJob(job: RedlineBackfillJob): void {
  if (!db.open) return;
  try {
    db.prepare(
      `INSERT OR REPLACE INTO tlo_sync_jobs (
        id, job_type, session, mode, status, phase, started_at, finished_at,
        total_count, processed_count, ingested_count, skipped_count, failed_count,
        error, details_json, recent_errors_json
      ) VALUES (?, 'redline_backfill', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]')`
    ).run(
      job.id,
      job.session,
      job.includeAllVersions ? 'all_versions' : 'latest_only',
      job.status,
      job.phase,
      job.startedAt,
      job.finishedAt,
      job.totalBills,
      job.processedBills,
      job.updatedBills,
      job.notFoundBills,
      job.failedBills,
      job.error,
      JSON.stringify({
        includeAllVersions: job.includeAllVersions,
        concurrency: job.concurrency,
        versionsUpdated: job.versionsUpdated,
      })
    );
  } catch (err) {
    console.warn('[Redline Backfill] Failed to persist job state:', err instanceof Error ? err.message : err);
  }
}

export function getRedlineBackfillJob(): RedlineBackfillJob | null {
  return currentRedlineJob ? serializeRedlineJob(currentRedlineJob) : null;
}

export function cancelRedlineHtmlBackfill(): RedlineBackfillJob | null {
  if (!currentRedlineJob) return null;
  if (currentRedlineJob.status === 'running') {
    currentRedlineJob.cancelRequested = true;
    currentRedlineJob.phase = 'Cancelling after in-flight downloads finish…';
  }
  return serializeRedlineJob(currentRedlineJob);
}

/**
 * Resumable background backfill that downloads official TLO redline HTML
 * (preserving <u> additions and <s> deletions) for bills missing full_text_html.
 */
export function startRedlineHtmlBackfill(options: RedlineBackfillOptions = {}): RedlineBackfillJob {
  if (currentRedlineJob && currentRedlineJob.status === 'running') {
    return serializeRedlineJob(currentRedlineJob);
  }

  const rawSession = (options.session ?? '90R').trim();
  const sessionScope = rawSession === '' || rawSession.toUpperCase() === 'ALL' ? 'ALL' : rawSession;
  const includeAllVersions = options.includeAllVersions !== false;
  const concurrency = Math.min(Math.max(Math.round(options.concurrency ?? 8), 1), 12);

  const sessionFilterSql = sessionScope === 'ALL' ? '' : 'AND b.session = ?';
  const sessionParams = sessionScope === 'ALL' ? [] : [sessionScope];

  const missingClause = includeAllVersions
    ? `(
        b.full_text_html IS NULL OR b.full_text_html = ''
        OR EXISTS (
          SELECT 1 FROM amendments a
          WHERE a.bill_id = b.id AND (a.full_text_html IS NULL OR a.full_text_html = '')
        )
      )`
    : `(b.full_text_html IS NULL OR b.full_text_html = '')`;

  const targets = db
    .prepare(
      `SELECT b.id, b.session, b.bill_number AS billNumber
       FROM bills b
       WHERE ${missingClause}
       ${sessionFilterSql}
       ORDER BY b.session DESC, b.id ASC`
    )
    .all(...sessionParams) as Array<{ id: string; session: string; billNumber: string }>;

  const id = `redline-${sessionScope}-${Date.now()}`;
  const job: InternalRedlineBackfillJob = {
    id,
    session: sessionScope,
    includeAllVersions,
    concurrency,
    status: targets.length === 0 ? 'completed' : 'running',
    phase:
      targets.length === 0
        ? `All bills in ${sessionScope === 'ALL' ? 'archive' : sessionScope} already have redline HTML.`
        : `Backfilling redline HTML for ${targets.length.toLocaleString()} bills (${sessionScope})…`,
    startedAt: new Date().toISOString(),
    finishedAt: targets.length === 0 ? new Date().toISOString() : null,
    totalBills: targets.length,
    processedBills: 0,
    updatedBills: 0,
    versionsUpdated: 0,
    notFoundBills: 0,
    failedBills: 0,
    recentBills: [],
    error: null,
    cancelRequested: false,
  };

  currentRedlineJob = job;
  persistRedlineJob(job);
  if (targets.length === 0) {
    return serializeRedlineJob(job);
  }

  // Load version codes per bill in one query so we know exact version files (I/H/E/S/F) without FTP LIST
  const amendSql =
    sessionScope === 'ALL'
      ? `SELECT a.bill_id AS billId, a.version_code AS versionCode,
                CASE WHEN a.full_text_html IS NOT NULL AND a.full_text_html != '' THEN 1 ELSE 0 END AS hasHtml
         FROM amendments a
         WHERE a.version_code IS NOT NULL AND a.version_code != ''`
      : `SELECT a.bill_id AS billId, a.version_code AS versionCode,
                CASE WHEN a.full_text_html IS NOT NULL AND a.full_text_html != '' THEN 1 ELSE 0 END AS hasHtml
         FROM amendments a
         JOIN bills b ON b.id = a.bill_id
         WHERE b.session = ? AND a.version_code IS NOT NULL AND a.version_code != ''`;

  const amendRows = db.prepare(amendSql).all(...sessionParams) as Array<{
    billId: string;
    versionCode: string;
    hasHtml: number;
  }>;

  const versionsByBill = new Map<string, Array<{ code: string; hasHtml: boolean }>>();
  for (const r of amendRows) {
    const list = versionsByBill.get(r.billId) ?? [];
    list.push({ code: r.versionCode.toUpperCase(), hasHtml: r.hasHtml === 1 });
    versionsByBill.set(r.billId, list);
  }

  const updBillStmt = db.prepare(`UPDATE bills SET full_text_html = ? WHERE id = ?`);
  const updAmendStmt = db.prepare(
    `UPDATE amendments SET full_text_html = ? WHERE bill_id = ? AND version_code = ?`
  );
  const billHasHtmlStmt = db.prepare(
    `SELECT CASE WHEN full_text_html IS NOT NULL AND full_text_html != '' THEN 1 ELSE 0 END AS hasHtml FROM bills WHERE id = ?`
  );

  const commitBillHtml = db.transaction(
    (
      billId: string,
      latestHtml: string | null,
      versions: Array<{ versionCode: string; html: string }>
    ) => {
      if (latestHtml) {
        updBillStmt.run(latestHtml, billId);
      }
      for (const v of versions) {
        updAmendStmt.run(v.html, billId, v.versionCode);
      }
    }
  );

  void (async () => {
    let cursor = 0;

    const worker = async () => {
      while (!job.cancelRequested) {
        const idx = cursor++;
        if (idx >= targets.length) break;

        const target = targets[idx];
        const meta = parseBillNumberMeta(target.billNumber);
        const billVersions = (versionsByBill.get(target.id) ?? []).sort(
          (a, b) => (VERSION_SORT_ORDER[a.code] ?? 2) - (VERSION_SORT_ORDER[b.code] ?? 2)
        );

        const billRowHasHtml =
          ((billHasHtmlStmt.get(target.id) as { hasHtml: number } | undefined)?.hasHtml ?? 0) === 1;

        let codesToFetch: string[];
        if (billVersions.length === 0) {
          codesToFetch = ['I'];
        } else if (includeAllVersions) {
          codesToFetch = billVersions
            .filter((v, i) => !v.hasHtml || (!billRowHasHtml && i === billVersions.length - 1))
            .map((v) => v.code);
          if (codesToFetch.length === 0) {
            codesToFetch = [billVersions[billVersions.length - 1].code];
          }
        } else {
          codesToFetch = [billVersions[billVersions.length - 1].code];
        }

        const latestExpectedCode =
          billVersions.length > 0 ? billVersions[billVersions.length - 1].code : 'I';

        const downloaded: Array<{ versionCode: string; html: string; sortOrder: number }> = [];
        let hadNetworkError = false;

        for (const vCode of codesToFetch) {
          if (job.cancelRequested) break;
          try {
            const rawHtml = await fetchTloBillHtmlViaHttps(target.session, meta.padded, vCode);
            if (!rawHtml) continue;
            const redlineHtml = tloBillHtmlToRedlineHtml(rawHtml);
            if (redlineHtml) {
              downloaded.push({
                versionCode: vCode,
                html: redlineHtml,
                sortOrder: VERSION_SORT_ORDER[vCode] ?? 2,
              });
            }
          } catch {
            hadNetworkError = true;
          }
        }

        if (job.cancelRequested) break;

        if (downloaded.length > 0 && db.open) {
          downloaded.sort((a, b) => a.sortOrder - b.sortOrder);
          const latestMatch = downloaded.find((d) => d.versionCode === latestExpectedCode);
          const latestHtml =
            latestMatch?.html ?? (!billRowHasHtml ? downloaded[downloaded.length - 1].html : null);

          commitBillHtml(target.id, latestHtml, downloaded);
          job.updatedBills += 1;
          job.versionsUpdated += downloaded.length;
          job.recentBills.unshift({
            id: target.id,
            session: target.session,
            billNumber: target.billNumber,
            versions: downloaded.length,
          });
          if (job.recentBills.length > 12) job.recentBills.pop();
        } else if (hadNetworkError) {
          job.failedBills += 1;
        } else {
          job.notFoundBills += 1;
        }

        job.processedBills += 1;
        if (job.processedBills % 50 === 0) {
          bumpDbMutationVersion();
          persistRedlineJob(job);
        }
        job.phase = `Backfilling ${target.session} ${target.billNumber} (${job.processedBills.toLocaleString()} / ${job.totalBills.toLocaleString()})…`;
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (db.open) bumpDbMutationVersion();
      job.status = job.cancelRequested ? 'cancelled' : 'completed';
      job.phase = job.cancelRequested
        ? `Cancelled after ${job.updatedBills.toLocaleString()} bills updated (${job.versionsUpdated.toLocaleString()} versions).`
        : `Completed ${sessionScope}: ${job.updatedBills.toLocaleString()} bills updated (${job.versionsUpdated.toLocaleString()} versions${job.notFoundBills > 0 ? `, ${job.notFoundBills.toLocaleString()} without TLO HTML` : ''}${job.failedBills > 0 ? `, ${job.failedBills.toLocaleString()} errors` : ''}).`;
      job.finishedAt = new Date().toISOString();
      persistRedlineJob(job);
    } catch (err) {
      job.status = 'error';
      job.error = err instanceof Error ? err.message : 'Redline HTML backfill failed';
      job.phase = `Backfill failed: ${job.error}`;
      job.finishedAt = new Date().toISOString();
      persistRedlineJob(job);
    }
  })();

  return serializeRedlineJob(job);
}

