import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Captions,
  Mic,
  RefreshCw,
  Square,
  Video,
  Volume2,
} from 'lucide-react';
import type {
  BillDetail,
  CommitteeVideoRecording,
  HearingTranscriptionJob,
} from '../../types.ts';

export function formatTimestampSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function isJobActive(job?: HearingTranscriptionJob | null): boolean {
  if (!job) return false;
  return (
    job.status === 'queued' ||
    job.status === 'resolving' ||
    job.status === 'downloading' ||
    job.status === 'transcribing' ||
    job.status === 'indexing'
  );
}

interface RecordingLinkPillProps {
  rec: CommitteeVideoRecording;
  sttConfigured?: boolean;
  transcriptionJob?: HearingTranscriptionJob | null;
  onStartTranscribe?: (videoId: string) => void;
  onCancelTranscribe?: (videoId: string) => void;
}

export const RecordingLinkPill: React.FC<RecordingLinkPillProps> = ({
  rec,
  sttConfigured = false,
  transcriptionJob = null,
  onStartTranscribe,
  onCancelTranscribe,
}) => {
  const labelParts = [rec.partLabel || rec.startTime || 'Watch Recording', rec.duration].filter(
    Boolean
  );
  const tsLabel =
    rec.captionMatched && rec.firstTimestampSec !== null
      ? `~${formatTimestampSec(rec.firstTimestampSec)}`
      : '';

  const canTranscribe =
    sttConfigured &&
    !rec.captionsIndexed &&
    !(rec.chamber === 'House' && rec.hasCaptions) &&
    Boolean(onStartTranscribe);
  const running = isJobActive(transcriptionJob);

  const sourceLabel =
    rec.captionsSource === 'generated_stt'
      ? 'Generated STT transcript'
      : 'Official House captions';

  return (
    <div className="inline-flex flex-wrap items-center gap-1.5">
      <a
        href={rec.videoUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono bg-[#FFFFFF] border border-[#C5BDB0] hover:border-[#9A3412] text-[#181715] hover:text-[#9A3412] rounded transition-colors"
        title={`Open archived ${rec.chamber} recording (${rec.committeeName} · ${rec.hearingDate})`}
      >
        {rec.isAudioOnly ? (
          <Volume2 className="w-3 h-3 text-[#1E3A5F] shrink-0" />
        ) : (
          <Video className="w-3 h-3 text-[#9A3412] shrink-0" />
        )}
        <span className="font-medium tabular-nums">{labelParts.join(' · ')}</span>
        {rec.isAudioOnly && (
          <span className="px-1 text-[10px] bg-[#F4F0E8] text-[#57534E] border border-[#DFD9CE]">
            Audio only
          </span>
        )}
        {tsLabel && (
          <span
            className="inline-flex items-center gap-0.5 px-1.5 text-[10px] bg-[#DCFCE7]/60 text-[#14532D] border border-[#14532D]/25 font-semibold tabular-nums"
            title={`${sourceLabel} · bill mentioned ${rec.mentionCount} time${rec.mentionCount === 1 ? '' : 's'}`}
          >
            <Captions className="w-2.5 h-2.5" />
            {tsLabel}
          </span>
        )}
        <ArrowUpRight className="w-3 h-3 text-[#78716C] shrink-0" />
      </a>

      {canTranscribe && !running && (
        <button
          type="button"
          onClick={() => onStartTranscribe?.(rec.id)}
          className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono text-[#1E3A5F] bg-[#FBF9F5] border border-[#C5BDB0] hover:border-[#1E3A5F] hover:bg-[#FFFFFF] rounded cursor-pointer transition-colors"
          title="Extract audio and transcribe via configured LOCAL_STT_URL to find exact bill-mention timestamps"
        >
          <Mic className="w-2.5 h-2.5" />
          Transcribe &amp; Find Timestamp
        </button>
      )}

      {running && transcriptionJob && (
        <span className="inline-flex items-center gap-1.5 px-2 py-1 text-[10px] font-mono text-[#9A3412] bg-[#FEF3C7]/40 border border-[#9A3412]/30 rounded">
          <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
          <span>
            {transcriptionJob.status === 'transcribing' && transcriptionJob.totalChunks > 0
              ? `Transcribing ${transcriptionJob.completedChunks + 1}/${transcriptionJob.totalChunks}…`
              : transcriptionJob.phase}
          </span>
          {onCancelTranscribe && (
            <button
              type="button"
              onClick={() => onCancelTranscribe(rec.id)}
              className="text-[#57534E] hover:text-[#991B1B] cursor-pointer ml-0.5"
              title="Cancel transcription"
              aria-label="Cancel transcription"
            >
              <Square className="w-2.5 h-2.5 fill-current" />
            </button>
          )}
        </span>
      )}

      {!running && transcriptionJob?.status === 'error' && transcriptionJob.error && (
        <span
          className="text-[10px] font-mono text-[#991B1B]"
          title={transcriptionJob.error}
        >
          STT error: {transcriptionJob.error.slice(0, 80)}
        </span>
      )}
    </div>
  );
};

interface CommitteeHearingsPanelProps {
  detail: BillDetail;
  resolvingHearings?: boolean;
  refreshingVideos?: boolean;
  onRefreshSessionVideos?: () => void;
  onRefreshDetail?: () => void;
}

export const CommitteeHearingsPanel: React.FC<CommitteeHearingsPanelProps> = ({
  detail,
  resolvingHearings = false,
  refreshingVideos = false,
  onRefreshSessionVideos,
  onRefreshDetail,
}) => {
  const [jobsByVideoId, setJobsByVideoId] = useState<Record<string, HearingTranscriptionJob>>({});
  const completedRef = useRef<Set<string>>(new Set());

  // Seed active jobs from bill detail payload
  useEffect(() => {
    const incoming: Record<string, HearingTranscriptionJob> = {};
    for (const j of detail.transcriptionJobs ?? []) {
      incoming[j.videoId] = j;
    }
    setJobsByVideoId((prev) => ({ ...prev, ...incoming }));
  }, [detail.id, detail.transcriptionJobs]);

  const activeIdsKey = Object.values(jobsByVideoId)
    .filter((j) => isJobActive(j))
    .map((j) => j.videoId)
    .sort()
    .join(',');

  // Poll active transcription jobs every 2.5s
  useEffect(() => {
    if (!activeIdsKey) return;
    const ids = activeIdsKey.split(',').filter(Boolean);
    const timer = window.setInterval(() => {
      for (const vid of ids) {
        fetch(`/api/committee-videos/${encodeURIComponent(vid)}/transcribe-status`)
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!data?.job) return;
            const job = data.job as HearingTranscriptionJob;
            setJobsByVideoId((prev) => ({ ...prev, [vid]: job }));
            if (job.status === 'completed' && !completedRef.current.has(vid)) {
              completedRef.current.add(vid);
              onRefreshDetail?.();
            }
          })
          .catch(() => {});
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activeIdsKey, onRefreshDetail]);

  const handleStartTranscribe = async (videoId: string) => {
    completedRef.current.delete(videoId);
    try {
      const res = await fetch(`/api/committee-videos/${encodeURIComponent(videoId)}/transcribe`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        setJobsByVideoId((prev) => ({
          ...prev,
          [videoId]: {
            videoId,
            chamber: 'Senate',
            committeeName: '',
            hearingDate: '',
            status: 'error',
            phase: data.error || 'Could not start transcription',
            totalChunks: 0,
            completedChunks: 0,
            mentionsFound: 0,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            error: data.error || 'Could not start transcription',
          },
        }));
        return;
      }
      if (data.job) {
        setJobsByVideoId((prev) => ({ ...prev, [videoId]: data.job as HearingTranscriptionJob }));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      setJobsByVideoId((prev) => ({
        ...prev,
        [videoId]: {
          videoId,
          chamber: 'Senate',
          committeeName: '',
          hearingDate: '',
          status: 'error',
          phase: msg,
          totalChunks: 0,
          completedChunks: 0,
          mentionsFound: 0,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          error: msg,
        },
      }));
    }
  };

  const handleCancelTranscribe = async (videoId: string) => {
    try {
      const res = await fetch(
        `/api/committee-videos/${encodeURIComponent(videoId)}/transcribe-cancel`,
        { method: 'POST' }
      );
      const data = await res.json();
      if (res.ok && data.job) {
        setJobsByVideoId((prev) => ({ ...prev, [videoId]: data.job as HearingTranscriptionJob }));
      }
    } catch {
      // ignore cancel errors
    }
  };

  const hearings = detail.hearingVideos ?? [];
  if (hearings.length === 0 && !resolvingHearings) return null;

  const totalRecordings = hearings.reduce((sum, h) => sum + h.recordings.length, 0);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E] flex items-center gap-1.5">
            <Video className="w-3.5 h-3.5 text-[#9A3412]" />
            Committee Hearings &amp; Recordings ({totalRecordings > 0 ? totalRecordings : hearings.length})
          </h3>
          {resolvingHearings && (
            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[#9A3412]">
              <RefreshCw className="w-3 h-3 animate-spin" />
              {detail.needsVideoSync ? 'Syncing archive…' : 'Scanning captions…'}
            </span>
          )}
        </div>
        {onRefreshSessionVideos && (
          <button
            type="button"
            onClick={onRefreshSessionVideos}
            disabled={refreshingVideos || resolvingHearings}
            className="text-[11px] font-mono text-[#57534E] hover:text-[#9A3412] disabled:opacity-50 inline-flex items-center gap-1 cursor-pointer"
            title={`Re-sync House & Senate committee video index for ${detail.session}`}
          >
            <RefreshCw className={`w-3 h-3 ${refreshingVideos ? 'animate-spin' : ''}`} />
            {refreshingVideos ? 'Refreshing…' : 'Refresh Videos'}
          </button>
        )}
      </div>

      {hearings.length > 0 && (
        <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE] bg-[#FBF9F5]">
          {hearings.map((h) => (
            <div key={h.actionId} className="p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5 font-mono">
                  <span className="font-semibold text-[#181715] tabular-nums">{h.actionDate}</span>
                  <span aria-hidden="true" className="text-[#C5BDB0]">·</span>
                  <span className="font-semibold text-[#1E3A5F]">
                    {h.chamber} {h.committeeName}
                  </span>
                  <span aria-hidden="true" className="text-[#C5BDB0]">·</span>
                  <span className="text-[#57534E] font-sans">{h.actionDescription}</span>
                </div>
                {h.captionFiltered && (
                  <span className="text-[10px] font-mono text-[#14532D] bg-[#DCFCE7]/60 border border-[#14532D]/25 px-1.5 py-0.5">
                    Filtered by caption match
                  </span>
                )}
              </div>

              {h.recordings.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  {h.recordings.map((rec) => (
                    <RecordingLinkPill
                      key={rec.id}
                      rec={rec}
                      sttConfigured={Boolean(detail.sttConfigured)}
                      transcriptionJob={jobsByVideoId[rec.id] ?? null}
                      onStartTranscribe={handleStartTranscribe}
                      onCancelTranscribe={handleCancelTranscribe}
                    />
                  ))}
                </div>
              ) : (
                h.fallbackArchiveUrl && (
                  <a
                    href={h.fallbackArchiveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-mono text-[#78716C] hover:text-[#181715] hover:underline"
                  >
                    No direct recording matched — browse {h.chamber} archive
                    <ArrowUpRight className="w-3 h-3" />
                  </a>
                )
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
