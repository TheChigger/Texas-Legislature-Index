import React, { useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import type { BillDetail, BillHearingMatch } from '../../types.ts';
import { CommitteeHearingsPanel, RecordingLinkPill } from './CommitteeHearingsPanel.tsx';

interface TestimonyHistoryPanelProps {
  detail: BillDetail;
  resolvingHearings?: boolean;
  refreshingVideos?: boolean;
  onRefreshSessionVideos?: () => void;
  onRefreshDetail?: () => void;
}

export const TestimonyHistoryPanel: React.FC<TestimonyHistoryPanelProps> = ({
  detail,
  resolvingHearings = false,
  refreshingVideos = false,
  onRefreshSessionVideos,
  onRefreshDetail,
}) => {
  const [witnessPosFilter, setWitnessPosFilter] = useState<'ALL' | 'For' | 'Against' | 'On'>('ALL');
  const hearingMatchByActionId = new Map<string, BillHearingMatch>(
    (detail.hearingVideos ?? []).map((h) => [h.actionId, h])
  );

  return (
    <div className="space-y-6">
      {/* Witness Sentiment Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
        <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
          <div className="text-[#78716C]">Witnesses For</div>
          <div className="text-base font-semibold text-[#14532D] mt-0.5">
            {detail.publicSentiment?.forCount ?? 0}
          </div>
        </div>
        <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
          <div className="text-[#78716C]">Witnesses Against</div>
          <div className="text-base font-semibold text-[#991B1B] mt-0.5">
            {detail.publicSentiment?.againstCount ?? 0}
          </div>
        </div>
        <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
          <div className="text-[#78716C]">Citizen (Self) / Org</div>
          <div className="text-base font-semibold text-[#181715] mt-0.5">
            {detail.publicSentiment?.citizenSelfCount ?? 0} / {detail.publicSentiment?.orgCount ?? 0}
          </div>
        </div>
        <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
          <div className="text-[#78716C]">Logged Actions</div>
          <div className="text-base font-semibold text-[#181715] mt-0.5">
            {detail.actions.length}
          </div>
        </div>
      </div>

      {/* Committee Hearings & Archived Recordings */}
      <CommitteeHearingsPanel
        detail={detail}
        resolvingHearings={resolvingHearings}
        refreshingVideos={refreshingVideos}
        onRefreshSessionVideos={onRefreshSessionVideos}
        onRefreshDetail={onRefreshDetail}
      />

      {/* TLO Committee Witness Registrations */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            TLO Committee Witness Registrations ({detail.witnesses.length})
          </h3>
          {detail.witnesses.length > 0 && (
            <div className="inline-flex border border-[#C5BDB0] bg-[#FFFFFF] rounded overflow-hidden text-xs">
              {(['ALL', 'For', 'Against', 'On'] as const).map((pos) => (
                <button
                  key={pos}
                  type="button"
                  onClick={() => setWitnessPosFilter(pos)}
                  className={`px-2.5 py-1 cursor-pointer ${
                    witnessPosFilter === pos
                      ? 'bg-[#181715] text-[#FBF9F5]'
                      : 'text-[#57534E] hover:text-[#181715]'
                  }`}
                >
                  {pos === 'ALL' ? 'All' : pos}
                </button>
              ))}
            </div>
          )}
        </div>

        {detail.witnesses.length === 0 ? (
          <div className="p-4 border border-[#DFD9CE] bg-[#FBF9F5] text-xs text-[#78716C]">
            No TLO witness registrations indexed for this bill yet.
          </div>
        ) : (
          <div className="overflow-x-auto border border-[#DFD9CE] max-h-80 overflow-y-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#F4F0E8] border-b border-[#DFD9CE] text-[#57534E] sticky top-0">
                <tr>
                  <th className="px-3 py-2 font-medium">Witness</th>
                  <th className="px-3 py-2 font-medium">Affiliation / Entity</th>
                  <th className="px-3 py-2 font-medium">Type</th>
                  <th className="px-3 py-2 font-medium">Position</th>
                  <th className="px-3 py-2 font-medium text-right">Appearance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#DFD9CE]">
                {detail.witnesses
                  .filter((w) => witnessPosFilter === 'ALL' || w.position === witnessPosFilter)
                  .map((w) => (
                    <tr key={w.id} className="hover:bg-[#FBF9F5]">
                      <td className="px-3 py-2 font-medium text-[#181715]">{w.witnessName}</td>
                      <td className="px-3 py-2 text-[#57534E]">{w.affiliation}</td>
                      <td className="px-3 py-2 font-mono text-[#78716C]">
                        {w.isCitizenSelf ? 'Citizen (Self)' : 'Organization'}
                      </td>
                      <td
                        className={`px-3 py-2 font-mono font-semibold ${
                          w.position === 'For'
                            ? 'text-[#14532D]'
                            : w.position === 'Against'
                              ? 'text-[#991B1B]'
                              : 'text-[#1E3A5F]'
                        }`}
                      >
                        {w.position}
                      </td>
                      <td className="px-3 py-2 font-mono text-right text-[#57534E]">
                        {w.testified ? 'Testified' : 'Registered'}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Chronological Action History */}
      <div className="border-t border-[#DFD9CE] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            Chronological Action History ({detail.actions.length})
          </h3>
          {resolvingHearings && (
            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[#9A3412]">
              <RefreshCw className="w-3 h-3 animate-spin" />
              {detail.needsVideoSync ? 'Syncing archive…' : 'Scanning captions…'}
            </span>
          )}
        </div>
        <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE] max-h-80 overflow-y-auto">
          {detail.actions.length === 0 ? (
            <div className="p-4 text-xs text-[#78716C]">No action history logged.</div>
          ) : (
            detail.actions.map((act) => {
              const hearingMatch = hearingMatchByActionId.get(act.id);
              return (
                <div key={act.id} className="p-3 flex items-start gap-4 text-xs bg-[#FFFFFF]">
                  <span className="font-mono text-[#57534E] tabular-nums w-24 shrink-0">
                    {act.actionDate}
                  </span>
                  <span className="font-mono text-[#78716C] w-14 shrink-0">
                    {act.actionNumber || '—'}
                  </span>
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="text-[#181715]">{act.description}</div>
                    {hearingMatch && (
                      <div className="flex flex-wrap items-center gap-2">
                        {hearingMatch.recordings.length > 0 ? (
                          <>
                            {hearingMatch.recordings.map((rec) => (
                              <RecordingLinkPill key={rec.id} rec={rec} />
                            ))}
                            {hearingMatch.captionFiltered && (
                              <span className="text-[10px] font-mono text-[#14532D]">
                                (caption-filtered)
                              </span>
                            )}
                          </>
                        ) : (
                          hearingMatch.fallbackArchiveUrl && (
                            <a
                              href={hearingMatch.fallbackArchiveUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] font-mono text-[#78716C] hover:text-[#181715] hover:underline"
                            >
                              Browse {hearingMatch.chamber} video archive
                              <ArrowUpRight className="w-3 h-3" />
                            </a>
                          )
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Constituent Outreach Logs (shown only when present) */}
      {detail.constituentLogs.length > 0 && (
        <div className="border-t border-[#DFD9CE] pt-4">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E] mb-2">
            Constituent Outreach Logs ({detail.constituentLogs.length})
          </h3>
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE]">
            {detail.constituentLogs.map((c) => (
              <div key={c.id} className="p-3.5 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-[#181715]">{c.channel}</span>
                    <span aria-hidden="true">·</span>
                    <span
                      className={
                        c.stance === 'Support'
                          ? 'text-[#14532D] font-semibold'
                          : c.stance === 'Oppose'
                            ? 'text-[#991B1B] font-semibold'
                            : 'text-[#92400E] font-semibold'
                      }
                    >
                      {c.stance}
                    </span>
                  </div>
                  <span className="tabular-nums text-[#57534E]">
                    {c.volumeCount.toLocaleString()} contacts · {c.loggedDate}
                  </span>
                </div>
                <p className="text-xs text-[#181715] leading-relaxed">{c.summary}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
