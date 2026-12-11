import { Router } from 'express';
import { backfillNormalizedBillRelations, db } from '../db.ts';
import {
  cancelRedlineHtmlBackfill,
  cancelTloSyncJob,
  getLatestTloSyncJob,
  getRedlineBackfillJob,
  getRedlineHtmlCoverage,
  getTloSyncJob,
  listTloFtpSessions,
  listTloSyncJobHistory,
  startRedlineHtmlBackfill,
  startTloSyncJob,
  syncFromTloFtp,
  type TloBillType,
} from '../tloFtp.ts';
import {
  getCommitteeVideoCoverage,
  syncCommitteeVideosAllSessions,
  syncCommitteeVideosForSession,
} from '../committeeVideos.ts';
import {
  cancelHearingTranscription,
  enqueueHearingTranscription,
  getHearingTranscriptionJob,
  getLocalSttConfig,
  isSttConfigured,
  listActiveHearingTranscriptionJobs,
} from '../hearingTranscriber.ts';

export const tloRouter = Router();

// 10. TLO FTP Directory & Live Sync (ftp://ftp.legis.state.tx.us/)
tloRouter.get('/tlo/sessions', async (_req, res) => {
  try {
    const sessions = await listTloFtpSessions();
    res.json({ sessions, host: 'ftp://ftp.legis.state.tx.us' });
  } catch (err) {
    const localSessions = db
      .prepare(`SELECT code, label, years FROM sessions ORDER BY code DESC`)
      .all();
    res.status(200).json({
      sessions: localSessions,
      host: 'ftp://ftp.legis.state.tx.us (cached fallback)',
      warning: err instanceof Error ? err.message : 'Unable to reach TLO FTP server',
    });
  }
});

tloRouter.post('/tlo/sync', async (req, res) => {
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
  } = req.body ?? {};
  if (!session) {
    return res.status(400).json({ error: 'session code (e.g., 90R, 89R, 88R) is required' });
  }
  try {
    const result = await syncFromTloFtp({
      session: String(session),
      billTypes: Array.isArray(billTypes) ? (billTypes as TloBillType[]) : undefined,
      limit: limit ? Number(limit) : 16,
      startNumber: startNumber ? Number(startNumber) : 1,
      includeBillText: includeBillText !== false,
      includeWitnesses: includeWitnesses !== undefined ? Boolean(includeWitnesses) : undefined,
      includeDocuments: includeDocuments !== undefined ? Boolean(includeDocuments) : undefined,
      includeVideos: includeVideos !== false,
      skipUnchanged: Boolean(skipUnchanged),
      concurrency: concurrency ? Number(concurrency) : 4,
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'TLO FTP synchronization failed',
    });
  }
});

tloRouter.post('/tlo/sync-session', (req, res) => {
  const {
    session,
    mode = 'full',
    billTypes,
    limit,
    startNumber,
    includeBillText,
    includeWitnesses,
    includeDocuments,
    includeVideos,
    skipUnchanged,
    concurrency,
  } = req.body ?? {};
  if (!session) {
    return res.status(400).json({ error: 'session code (e.g., 90R, 89R, 88R) is required' });
  }

  const job = startTloSyncJob({
    session: String(session),
    mode: mode === 'batch' ? 'batch' : 'full',
    billTypes: Array.isArray(billTypes) ? (billTypes as TloBillType[]) : undefined,
    limit: limit ? Number(limit) : undefined,
    startNumber: startNumber ? Number(startNumber) : 1,
    includeBillText: includeBillText !== false,
    includeWitnesses: includeWitnesses !== undefined ? Boolean(includeWitnesses) : undefined,
    includeDocuments: includeDocuments !== undefined ? Boolean(includeDocuments) : undefined,
    includeVideos: includeVideos !== false,
    skipUnchanged: skipUnchanged !== false,
    concurrency: concurrency ? Number(concurrency) : 4,
  });

  res.status(202).json({ job });
});

tloRouter.post('/tlo/sync-videos', async (req, res) => {
  const { session, force = true } = req.body ?? {};
  if (!session) {
    return res.status(400).json({ error: 'session code (e.g., 90R, 89R, 88R) is required' });
  }
  try {
    const result = await syncCommitteeVideosForSession(String(session), {
      force: Boolean(force),
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Committee hearing video sync failed',
    });
  }
});

tloRouter.post('/tlo/sync-videos-all', async (req, res) => {
  const { force = false, sessions } = req.body ?? {};
  try {
    const result = await syncCommitteeVideosAllSessions({
      force: Boolean(force),
      sessions: Array.isArray(sessions) ? sessions.map(String) : undefined,
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Multi-session committee video sync failed',
    });
  }
});

tloRouter.get('/committee-videos/coverage', (_req, res) => {
  res.json(getCommitteeVideoCoverage());
});

// Phase 2: On-demand Whisper / OpenAI-compatible STT transcription for uncaptioned hearings
tloRouter.get('/committee-videos/stt-status', (_req, res) => {
  const cfg = getLocalSttConfig();
  res.json({
    configured: isSttConfigured(),
    model: cfg.model,
    activeJobs: listActiveHearingTranscriptionJobs(),
  });
});

tloRouter.post('/committee-videos/:videoId/transcribe', (req, res) => {
  if (!isSttConfigured()) {
    return res.status(400).json({
      error:
        'LOCAL_STT_URL is not configured. Set LOCAL_STT_URL (e.g., http://192.168.4.20:8000/v1/ or https://api.groq.com/openai/v1/) to enable on-demand hearing transcription.',
    });
  }
  try {
    const job = enqueueHearingTranscription(req.params.videoId);
    res.status(202).json({ job });
  } catch (err) {
    res.status(404).json({
      error: err instanceof Error ? err.message : 'Committee video not found',
    });
  }
});

tloRouter.get('/committee-videos/:videoId/transcribe-status', (req, res) => {
  const job = getHearingTranscriptionJob(req.params.videoId);
  res.json({ job });
});

tloRouter.post('/committee-videos/:videoId/transcribe-cancel', (req, res) => {
  const job = cancelHearingTranscription(req.params.videoId);
  if (!job) {
    return res.status(404).json({ error: 'No transcription job found for this recording' });
  }
  res.json({ job });
});

tloRouter.get('/tlo/sync-status', (_req, res) => {
  res.json({ job: getLatestTloSyncJob() ?? null });
});

tloRouter.get('/tlo/sync-status/:jobId', (req, res) => {
  const job = getTloSyncJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Sync job not found' });
  }
  res.json({ job });
});

tloRouter.post('/tlo/sync-cancel/:jobId', (req, res) => {
  const job = cancelTloSyncJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Sync job not found' });
  }
  res.json({ job });
});

tloRouter.get('/tlo/redline-backfill/status', (_req, res) => {
  res.json({
    coverage: getRedlineHtmlCoverage(),
    job: getRedlineBackfillJob(),
  });
});

tloRouter.post('/tlo/redline-backfill/start', (req, res) => {
  const { session, includeAllVersions, concurrency } = req.body ?? {};
  const job = startRedlineHtmlBackfill({
    session: typeof session === 'string' && session.trim() ? session.trim() : '90R',
    includeAllVersions: includeAllVersions !== false,
    concurrency: concurrency ? Number(concurrency) : 8,
  });
  res.status(202).json({
    job,
    coverage: getRedlineHtmlCoverage(),
  });
});

tloRouter.post('/tlo/redline-backfill/cancel', (_req, res) => {
  const job = cancelRedlineHtmlBackfill();
  res.json({
    job,
    coverage: getRedlineHtmlCoverage(),
  });
});


tloRouter.get('/tlo/sync-history', (req, res) => {
  const limit = Number(req.query.limit ?? 20);
  res.json({ jobs: listTloSyncJobHistory(Number.isFinite(limit) ? limit : 20) });
});

tloRouter.post('/admin/backfill-relations', (_req, res) => {
  const result = backfillNormalizedBillRelations();
  res.json({ ok: true, ...result });
});
