import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { db, syncHearingTranscriptFts } from './db.ts';
import { extractBillMentionsFromCues } from './committeeVideos.ts';
import type { Chamber, HearingTranscriptionJob, HearingTranscriptionStatus } from '../types.ts';

const USER_AGENT = 'TexasCapitolLedger/1.0 (+https://capitol.texas.gov)';
const DEFAULT_STT_PROMPT =
  'Texas Legislature committee hearing. House Bill, Senate Bill, HB, SB, HJR, SJR, CSHB, CSSB, committee substitute, Representative, Senator, Chair, witness testimony.';

export interface LocalSttConfig {
  baseUrl: string;
  endpoint: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
  chunkSeconds: number;
}

export function getLocalSttConfig(): LocalSttConfig {
  const rawBase = (process.env.LOCAL_STT_URL || '').trim();
  const baseUrl = rawBase.replace(/\/+$/, '');
  const endpoint = baseUrl
    ? /\/audio\/transcriptions$/i.test(baseUrl)
      ? baseUrl
      : `${baseUrl}/audio/transcriptions`
    : '';
  const model = (process.env.LOCAL_STT_MODEL || 'whisper-1').trim() || 'whisper-1';
  const apiKey = (process.env.LOCAL_STT_API_KEY || '').trim();
  const parsedTimeout = Number(process.env.LOCAL_STT_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout >= 30_000 ? parsedTimeout : 600_000;
  const parsedChunk = Number(process.env.LOCAL_STT_CHUNK_SECONDS);
  const chunkSeconds =
    Number.isFinite(parsedChunk) && parsedChunk >= 120 && parsedChunk <= 3600
      ? Math.floor(parsedChunk)
      : 1200; // 20-minute chunks (~4.8 MB each at 32 kbps mono MP3)

  return { baseUrl, endpoint, model, apiKey, timeoutMs, chunkSeconds };
}

export function isSttConfigured(): boolean {
  return getLocalSttConfig().endpoint.length > 0;
}

interface InternalTranscriptionJob extends HearingTranscriptionJob {
  cancelRequested: boolean;
  childProcess?: ChildProcess | null;
  abortController?: AbortController | null;
}

const jobsByVideoId = new Map<string, InternalTranscriptionJob>();
const pendingQueue: string[] = [];
let workerRunning = false;

function serializeJob(job: InternalTranscriptionJob): HearingTranscriptionJob {
  const {
    cancelRequested: _c,
    childProcess: _p,
    abortController: _a,
    ...pub
  } = job;
  return { ...pub };
}

export function getHearingTranscriptionJob(videoId: string): HearingTranscriptionJob | null {
  const job = jobsByVideoId.get(videoId);
  return job ? serializeJob(job) : null;
}

export function listActiveHearingTranscriptionJobs(): HearingTranscriptionJob[] {
  const active: HearingTranscriptionJob[] = [];
  for (const job of jobsByVideoId.values()) {
    if (
      job.status === 'queued' ||
      job.status === 'resolving' ||
      job.status === 'downloading' ||
      job.status === 'transcribing' ||
      job.status === 'indexing'
    ) {
      active.push(serializeJob(job));
    }
  }
  return active;
}

export function cancelHearingTranscription(videoId: string): HearingTranscriptionJob | null {
  const job = jobsByVideoId.get(videoId);
  if (!job) return null;
  job.cancelRequested = true;

  const qIdx = pendingQueue.indexOf(videoId);
  if (qIdx >= 0) {
    pendingQueue.splice(qIdx, 1);
    job.status = 'cancelled';
    job.phase = 'Cancelled before start.';
    job.finishedAt = new Date().toISOString();
    return serializeJob(job);
  }

  if (job.childProcess && !job.childProcess.killed) {
    try {
      job.childProcess.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  if (job.abortController) {
    try {
      job.abortController.abort();
    } catch {
      // ignore
    }
  }
  if (
    job.status === 'resolving' ||
    job.status === 'downloading' ||
    job.status === 'transcribing' ||
    job.status === 'indexing'
  ) {
    job.phase = 'Cancelling transcription…';
  }
  return serializeJob(job);
}

async function fetchText(url: string, timeoutMs = 15000, signal?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function resolveVideoStreamUrl(
  videoId: string,
  signal?: AbortSignal
): Promise<{ streamUrl: string; chamber: Chamber; committeeName: string }> {
  const row = db
    .prepare(
      `SELECT id, chamber, committee_name, video_url, stream_url
       FROM committee_videos WHERE id = ?`
    )
    .get(videoId) as
    | {
        id: string;
        chamber: Chamber;
        committee_name: string;
        video_url: string;
        stream_url: string;
      }
    | undefined;

  if (!row) {
    throw new Error(`Committee video record not found: ${videoId}`);
  }

  if (row.stream_url && row.stream_url.trim().length > 0) {
    return {
      streamUrl: row.stream_url.trim(),
      chamber: row.chamber,
      committeeName: row.committee_name,
    };
  }

  let resolved = '';

  if (row.chamber === 'Senate') {
    const html = await fetchText(row.video_url, 15000, signal);
    const m = html.match(/data-src=["']([^"']+\.m3u8[^"']*)["']/i);
    if (m) {
      resolved = m[1].trim();
    } else {
      const m2 = html.match(/https?:\/\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?/i);
      if (m2) resolved = m2[0].trim();
    }
  } else {
    const numericId = row.id.replace(/^house-/, '');
    const raw = await fetchText(
      `https://house.texas.gov/api/GetVideoEvent/${numericId}`,
      15000,
      signal
    );
    const parsed = JSON.parse(raw) as { videoUrl?: string };
    if (parsed.videoUrl) {
      resolved = String(parsed.videoUrl).trim();
    }
  }

  if (!resolved) {
    throw new Error(`Could not resolve HLS stream URL for ${videoId}`);
  }

  db.prepare(`UPDATE committee_videos SET stream_url = ? WHERE id = ?`).run(resolved, videoId);
  return {
    streamUrl: resolved,
    chamber: row.chamber,
    committeeName: row.committee_name,
  };
}

async function selectLowestBandwidthHlsVariant(
  masterM3u8Url: string,
  signal?: AbortSignal
): Promise<string> {
  if (!/\.m3u8(\?|$)/i.test(masterM3u8Url)) return masterM3u8Url;
  try {
    const playlist = await fetchText(masterM3u8Url, 12000, signal);
    const lines = playlist.split(/\r?\n/);

    // Prefer an explicit audio-only rendition if present
    for (const line of lines) {
      if (/^#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/i.test(line)) {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        if (uriMatch) {
          return new URL(uriMatch[1], masterM3u8Url).toString();
        }
      }
    }

    // Otherwise pick the lowest BANDWIDTH stream variant (e.g., 480p index_3.m3u8 / index_2.m3u8)
    let bestUrl = masterM3u8Url;
    let lowestBw = Number.POSITIVE_INFINITY;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      const bw = bwMatch ? parseInt(bwMatch[1], 10) : Number.POSITIVE_INFINITY;
      let nextUri = '';
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j].trim();
        if (!candidate) continue;
        if (candidate.startsWith('#')) continue;
        nextUri = candidate;
        break;
      }
      if (nextUri && bw < lowestBw) {
        lowestBw = bw;
        bestUrl = new URL(nextUri, masterM3u8Url).toString();
      }
    }
    return bestUrl;
  } catch {
    return masterM3u8Url;
  }
}

function extractAudioChunksWithFfmpeg(
  streamUrl: string,
  tmpDir: string,
  chunkSeconds: number,
  job: InternalTranscriptionJob
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const outPattern = path.join(tmpDir, 'chunk_%03d.mp3');
    const args = [
      '-y',
      '-nostdin',
      '-loglevel',
      'error',
      '-user_agent',
      USER_AGENT,
      '-i',
      streamUrl,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '32k',
      '-f',
      'segment',
      '-segment_time',
      String(chunkSeconds),
      '-reset_timestamps',
      '1',
      outPattern,
    ];

    let stderr = '';
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    job.childProcess = proc;

    proc.stderr.on('data', (d) => {
      if (stderr.length < 4000) stderr += d.toString();
    });

    proc.on('error', (err: NodeJS.ErrnoException) => {
      job.childProcess = null;
      if (err.code === 'ENOENT') {
        reject(
          new Error(
            'ffmpeg is not installed on this host. Install ffmpeg locally or rebuild the Docker container.'
          )
        );
      } else {
        reject(err);
      }
    });

    proc.on('close', (code) => {
      job.childProcess = null;
      if (job.cancelRequested) {
        reject(new Error('CANCELLED'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      try {
        const files = fs
          .readdirSync(tmpDir)
          .filter((f) => /^chunk_\d+\.mp3$/i.test(f))
          .sort((a, b) => a.localeCompare(b))
          .map((f) => path.join(tmpDir, f));
        if (files.length === 0) {
          reject(new Error('ffmpeg produced no audio chunks from stream.'));
          return;
        }
        resolve(files);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function transcribeChunkWithStt(
  chunkPath: string,
  chunkOffsetSec: number,
  cfg: LocalSttConfig,
  chamber: Chamber,
  committeeName: string,
  signal: AbortSignal
): Promise<Array<{ startSec: number; text: string }>> {
  const bytes = fs.readFileSync(chunkPath);
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'audio/mpeg' }), path.basename(chunkPath));
  form.append('model', cfg.model);
  form.append('response_format', 'verbose_json');
  form.append('language', 'en');
  form.append(
    'prompt',
    `Texas ${chamber} ${committeeName} hearing. ${DEFAULT_STT_PROMPT}`
  );

  const headers: Record<string, string> = {};
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);

  try {
    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`STT endpoint HTTP ${res.status}: ${body.slice(0, 260)}`);
    }
    const data = (await res.json()) as {
      text?: string;
      segments?: Array<{ start?: number; end?: number; text?: string }>;
    };

    if (Array.isArray(data.segments) && data.segments.length > 0) {
      return data.segments
        .map((seg) => ({
          startSec: Math.max(0, chunkOffsetSec + (Number(seg.start) || 0)),
          text: String(seg.text || '').replace(/\s+/g, ' ').trim(),
        }))
        .filter((c) => c.text.length > 0);
    }

    const plain = String(data.text || '').replace(/\s+/g, ' ').trim();
    return plain ? [{ startSec: chunkOffsetSec, text: plain }] : [];
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }
}

async function runTranscriptionJob(job: InternalTranscriptionJob): Promise<void> {
  const cfg = getLocalSttConfig();
  if (!cfg.endpoint) {
    job.status = 'error';
    job.error = 'LOCAL_STT_URL is not configured.';
    job.phase = 'STT endpoint not configured.';
    job.finishedAt = new Date().toISOString();
    return;
  }

  const abortController = new AbortController();
  job.abortController = abortController;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capitol-stt-'));

  try {
    if (job.cancelRequested) throw new Error('CANCELLED');

    job.status = 'resolving';
    job.phase = 'Resolving HLS audio stream URL…';
    const { streamUrl, chamber, committeeName } = await resolveVideoStreamUrl(
      job.videoId,
      abortController.signal
    );

    if (job.cancelRequested) throw new Error('CANCELLED');

    const variantUrl = await selectLowestBandwidthHlsVariant(streamUrl, abortController.signal);
    job.status = 'downloading';
    job.phase = 'Extracting 16 kHz mono audio chunks via ffmpeg…';
    const chunkFiles = await extractAudioChunksWithFfmpeg(
      variantUrl,
      tmpDir,
      cfg.chunkSeconds,
      job
    );

    if (job.cancelRequested) throw new Error('CANCELLED');

    job.status = 'transcribing';
    job.totalChunks = chunkFiles.length;
    job.completedChunks = 0;

    const allCues: Array<{ startSec: number; text: string }> = [];

    for (let i = 0; i < chunkFiles.length; i++) {
      if (job.cancelRequested) throw new Error('CANCELLED');
      job.phase = `Transcribing audio chunk ${i + 1} / ${chunkFiles.length} (${cfg.model})…`;
      const chunkCues = await transcribeChunkWithStt(
        chunkFiles[i],
        i * cfg.chunkSeconds,
        cfg,
        chamber,
        committeeName,
        abortController.signal
      );
      allCues.push(...chunkCues);
      job.completedChunks = i + 1;
    }

    if (job.cancelRequested) throw new Error('CANCELLED');

    job.status = 'indexing';
    job.phase = 'Extracting bill mentions & caching timestamps…';

    const mentions = extractBillMentionsFromCues(allCues);
    const fullText = allCues.map((c) => c.text).join(' ').trim();
    const now = new Date().toISOString();

    const commitTx = db.transaction(() => {
      db.prepare(`DELETE FROM committee_video_mentions WHERE video_id = ?`).run(job.videoId);
      const insertMention = db.prepare(
        `INSERT OR REPLACE INTO committee_video_mentions
         (video_id, bill_number, first_timestamp_sec, mention_count)
         VALUES (?, ?, ?, ?)`
      );
      for (const m of mentions) {
        insertMention.run(job.videoId, m.billNumber, m.firstTimestampSec, m.mentionCount);
      }

      db.prepare(
        `INSERT OR REPLACE INTO committee_video_transcripts
         (video_id, source, model, language, cue_count, full_text, cues_json, created_at)
         VALUES (?, 'generated_stt', ?, 'en', ?, ?, ?, ?)`
      ).run(
        job.videoId,
        cfg.model,
        allCues.length,
        fullText,
        JSON.stringify(allCues),
        now
      );

      db.prepare(
        `UPDATE committee_videos
         SET captions_source = 'generated_stt',
             captions_indexed_at = ?
         WHERE id = ?`
      ).run(now, job.videoId);
    });

    if (db.open) {
      commitTx();
      syncHearingTranscriptFts(job.videoId);
    }

    job.mentionsFound = mentions.length;
    job.status = 'completed';
    job.phase = `Transcribed ${chunkFiles.length} chunk${chunkFiles.length === 1 ? '' : 's'} — ${mentions.length} bill mention${mentions.length === 1 ? '' : 's'} indexed.`;
    job.finishedAt = now;
  } catch (err) {
    if (job.cancelRequested || (err instanceof Error && err.message === 'CANCELLED')) {
      job.status = 'cancelled';
      job.phase = 'Transcription cancelled.';
      job.error = null;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      job.status = 'error';
      job.error = msg;
      job.phase = `Transcription failed: ${msg}`;
    }
    job.finishedAt = new Date().toISOString();
  } finally {
    job.abortController = null;
    job.childProcess = null;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

async function drainTranscriptionQueue(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;
  try {
    while (pendingQueue.length > 0) {
      const nextId = pendingQueue.shift();
      if (!nextId) continue;
      const job = jobsByVideoId.get(nextId);
      if (!job || job.cancelRequested) continue;
      await runTranscriptionJob(job);
    }
  } finally {
    workerRunning = false;
  }
}

export function enqueueHearingTranscription(videoId: string): HearingTranscriptionJob {
  const existing = jobsByVideoId.get(videoId);
  if (
    existing &&
    (existing.status === 'queued' ||
      existing.status === 'resolving' ||
      existing.status === 'downloading' ||
      existing.status === 'transcribing' ||
      existing.status === 'indexing')
  ) {
    return serializeJob(existing);
  }

  const row = db
    .prepare(`SELECT id, chamber, committee_name, hearing_date FROM committee_videos WHERE id = ?`)
    .get(videoId) as
    | { id: string; chamber: Chamber; committee_name: string; hearing_date: string }
    | undefined;
  if (!row) {
    throw new Error(`Committee video not found: ${videoId}`);
  }

  const job: InternalTranscriptionJob = {
    videoId,
    chamber: row.chamber,
    committeeName: row.committee_name,
    hearingDate: row.hearing_date,
    status: 'queued' as HearingTranscriptionStatus,
    phase: pendingQueue.length > 0 || workerRunning ? 'Queued behind active hearing transcription…' : 'Starting transcription…',
    totalChunks: 0,
    completedChunks: 0,
    mentionsFound: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    cancelRequested: false,
    childProcess: null,
    abortController: null,
  };

  jobsByVideoId.set(videoId, job);
  pendingQueue.push(videoId);
  void drainTranscriptionQueue();
  return serializeJob(job);
}
