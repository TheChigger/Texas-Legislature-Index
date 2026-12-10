import React from 'react';
import { ArrowUpRight, Captions, RefreshCw, Video, Volume2 } from 'lucide-react';
import type { BillDetail, CommitteeVideoRecording } from '../../types.ts';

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

export const RecordingLinkPill: React.FC<{ rec: CommitteeVideoRecording }> = ({ rec }) => {
  const labelParts = [rec.partLabel || rec.startTime || 'Watch Recording', rec.duration].filter(
    Boolean
  );
  const tsLabel =
    rec.captionMatched && rec.firstTimestampSec !== null
      ? `~${formatTimestampSec(rec.firstTimestampSec)}`
      : '';

  return (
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
          title={`Bill mentioned ${rec.mentionCount} time${rec.mentionCount === 1 ? '' : 's'} in captions`}
        >
          <Captions className="w-2.5 h-2.5" />
          {tsLabel}
        </span>
      )}
      <ArrowUpRight className="w-3 h-3 text-[#78716C] shrink-0" />
    </a>
  );
};

interface CommitteeHearingsPanelProps {
  detail: BillDetail;
  resolvingHearings?: boolean;
  refreshingVideos?: boolean;
  onRefreshSessionVideos?: () => void;
}

export const CommitteeHearingsPanel: React.FC<CommitteeHearingsPanelProps> = ({
  detail,
  resolvingHearings = false,
  refreshingVideos = false,
  onRefreshSessionVideos,
}) => {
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
                    <RecordingLinkPill key={rec.id} rec={rec} />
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
