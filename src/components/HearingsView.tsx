import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Captions,
  FileText,
  RefreshCw,
  Search,
  Sparkles,
  Video,
  Volume2,
} from 'lucide-react';
import type { Chamber } from '../types.ts';
import { SavedSearchesBar } from './SavedSearchesBar.tsx';

interface HearingMentionedBill {
  billNumber: string;
  billId: string | null;
  firstTimestampSec: number;
  timestampLabel: string;
  mentionCount: number;
}

interface HearingCueHit {
  startSec: number;
  timestampLabel: string;
  text: string;
}

interface HearingSearchResult {
  videoId: string;
  chamber: Chamber;
  committeeName: string;
  hearingDate: string;
  session: string;
  startTime: string;
  partLabel: string;
  duration: string;
  room: string;
  isAudioOnly: boolean;
  captionsSource: string | null;
  videoUrl: string;
  cueCount: number;
  wordCount: number;
  model: string;
  createdAt: string;
  snippet: string;
  matchedCues: HearingCueHit[];
  mentionedBills: HearingMentionedBill[];
}

interface HearingTranscriptDetail {
  videoId: string;
  chamber: Chamber;
  committeeName: string;
  hearingDate: string;
  session: string;
  startTime: string;
  partLabel: string;
  duration: string;
  room: string;
  isAudioOnly: boolean;
  captionsSource: string | null;
  videoUrl: string;
  cueCount: number;
  model: string;
  createdAt: string;
  mentionedBills: HearingMentionedBill[];
  cues: HearingCueHit[];
}

interface VideoCoverageSummary {
  totalVideos: number;
  totalTranscribed: number;
  totalMentions: number;
  distinctBillsMentioned: number;
}

interface HearingsViewProps {
  activeSession: string;
  onOpenBill: (billId: string) => void;
  refreshSignal: number;
}

export const HearingsView: React.FC<HearingsViewProps> = ({
  activeSession,
  onOpenBill,
  refreshSignal,
}) => {
  const [query, setQuery] = useState('');
  const [chamber, setChamber] = useState('');
  const [billFilter, setBillFilter] = useState('');

  const [results, setResults] = useState<HearingSearchResult[]>([]);
  const [coverage, setCoverage] = useState<VideoCoverageSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const [selectedVideoId, setSelectedVideoId] = useState('');
  const [transcript, setTranscript] = useState<HearingTranscriptDetail | null>(null);
  const [loadingTranscript, setLoadingTranscript] = useState(false);
  const [inTranscriptFilter, setInTranscriptFilter] = useState('');
  const [highlightedSec, setHighlightedSec] = useState<number | null>(null);

  const [syncingAll, setSyncingAll] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');
  const cueRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // Search transcribed hearings
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      const params = new URLSearchParams();
      if (query.trim()) params.set('q', query.trim());
      if (activeSession) params.set('session', activeSession);
      if (chamber) params.set('chamber', chamber);
      if (billFilter.trim()) params.set('bill', billFilter.trim());
      params.set('limit', '50');

      fetch(`/api/hearings/search?${params.toString()}`, { signal: controller.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data || controller.signal.aborted) return;
          const list: HearingSearchResult[] = data.results ?? [];
          setResults(list);
          if (data.coverage) setCoverage(data.coverage);
          if (list.length > 0 && (!selectedVideoId || !list.some((x) => x.videoId === selectedVideoId))) {
            setSelectedVideoId(list[0].videoId);
          } else if (list.length === 0) {
            setSelectedVideoId('');
            setTranscript(null);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 150);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, activeSession, chamber, billFilter, refreshSignal]);

  // Load full timestamped transcript for selected video
  useEffect(() => {
    if (!selectedVideoId) {
      setTranscript(null);
      return;
    }
    const controller = new AbortController();
    setLoadingTranscript(true);
    setHighlightedSec(null);
    setInTranscriptFilter('');

    fetch(`/api/hearings/${encodeURIComponent(selectedVideoId)}/transcript`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: HearingTranscriptDetail | null) => {
        if (!controller.signal.aborted) {
          setTranscript(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setTranscript(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingTranscript(false);
      });

    return () => controller.abort();
  }, [selectedVideoId]);

  const jumpToTimestamp = (sec: number) => {
    setInTranscriptFilter('');
    setHighlightedSec(sec);
    window.requestAnimationFrame(() => {
      // Find exact or nearest cue >= sec
      const keys = Array.from(cueRefs.current.keys()).sort((a, b) => a - b);
      const targetKey = keys.find((k) => k >= sec) ?? keys[keys.length - 1];
      if (targetKey !== undefined) {
        const el = cueRefs.current.get(targetKey);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  };

  const filteredCues = useMemo(() => {
    if (!transcript) return [];
    const term = inTranscriptFilter.trim().toLowerCase();
    if (!term) return transcript.cues;
    return transcript.cues.filter((c) => c.text.toLowerCase().includes(term));
  }, [transcript, inTranscriptFilter]);

  const handleSyncAllSessionVideos = async () => {
    setSyncingAll(true);
    setSyncMessage('');
    try {
      const res = await fetch('/api/tlo/sync-videos-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      });
      const data = await res.json();
      if (res.ok) {
        setSyncMessage(
          `Synced ${Number(data.totalSynced ?? 0).toLocaleString()} recordings across ${data.sessionsProcessed ?? 0} session(s).`
        );
      } else {
        setSyncMessage(data.error || 'Multi-session video sync failed.');
      }
    } catch (err) {
      setSyncMessage(err instanceof Error ? err.message : 'Network error during video sync.');
    } finally {
      setSyncingAll(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Coverage Metrics */}
      <section className="border border-[#DFD9CE] bg-[#FFFFFF] p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="font-display text-xl font-bold text-[#181715] flex items-center gap-2">
              <Captions className="w-5 h-5 text-[#9A3412]" />
              Committee Hearing Transcripts &amp; Video Archive
            </h2>
            <p className="text-xs text-[#57534E] mt-1">
              Full-text FTS5 search across transcribed Texas House &amp; Senate committee hearings (Speaches GPU STT + official House WebVTT captions)
            </p>
          </div>
          <button
            type="button"
            onClick={handleSyncAllSessionVideos}
            disabled={syncingAll}
            className="px-3.5 py-2 text-xs font-medium bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] hover:border-[#9A3412] rounded inline-flex items-center gap-1.5 disabled:opacity-60 cursor-pointer shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-[#9A3412] ${syncingAll ? 'animate-spin' : ''}`} />
            {syncingAll ? 'Syncing All Sessions…' : 'Backfill All Sessions’ Videos'}
          </button>
        </div>

        {syncMessage && (
          <div className="px-3 py-2 text-xs font-mono bg-[#FBF9F5] border border-[#DFD9CE] text-[#14532D]">
            {syncMessage}
          </div>
        )}

        {coverage && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
            <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">Transcribed Hearings</div>
              <div className="text-base font-semibold text-[#181715] mt-0.5">
                {coverage.totalTranscribed.toLocaleString()}
              </div>
            </div>
            <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">Bill-Mention Timestamps</div>
              <div className="text-base font-semibold text-[#14532D] mt-0.5">
                {coverage.totalMentions.toLocaleString()}
              </div>
            </div>
            <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">Distinct Bills Cited</div>
              <div className="text-base font-semibold text-[#9A3412] mt-0.5">
                {coverage.distinctBillsMentioned.toLocaleString()}
              </div>
            </div>
            <div className="p-3 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">Indexed Archive Videos</div>
              <div className="text-base font-semibold text-[#1E3A5F] mt-0.5">
                {coverage.totalVideos.toLocaleString()}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Search & Filter Bar */}
      <section className="border border-[#DFD9CE] bg-[#F4F0E8] p-4 space-y-3">
        <div className="flex flex-col lg:flex-row gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#57534E] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-global-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder='Search spoken committee testimony (supports AND, OR, NOT, "exact phrase", prefix*)'
              className="w-full pl-9 pr-16 py-2.5 bg-[#FFFFFF] border border-[#C5BDB0] text-sm text-[#181715] rounded focus:outline-none focus:border-[#9A3412]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[#57534E] hover:text-[#181715] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex border border-[#C5BDB0] bg-[#FFFFFF] rounded overflow-hidden">
              {['', 'House', 'Senate'].map((ch) => (
                <button
                  key={ch || 'all'}
                  type="button"
                  onClick={() => setChamber(ch)}
                  className={`px-3 py-2 text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    chamber === ch
                      ? 'bg-[#181715] text-[#FBF9F5]'
                      : 'text-[#57534E] hover:text-[#181715]'
                  }`}
                >
                  {ch || 'All Chambers'}
                </button>
              ))}
            </div>

            <input
              type="text"
              value={billFilter}
              onChange={(e) => setBillFilter(e.target.value)}
              placeholder="Filter bill (e.g. HB 2)"
              className="w-36 px-3 py-2 bg-[#FFFFFF] border border-[#C5BDB0] text-xs font-mono text-[#181715] rounded focus:outline-none focus:border-[#9A3412]"
            />
          </div>
        </div>

        <SavedSearchesBar
          scope="hearings"
          currentQuery={query}
          currentFilters={{ chamber, bill: billFilter }}
          onApply={(q, filters) => {
            setQuery(q);
            setChamber(filters.chamber || '');
            setBillFilter(filters.bill || '');
          }}
        />
      </section>

      {/* Two-Column Split: Matching Hearings + Full Timestamped Transcript Reader */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:items-stretch">
        {/* Left 5 cols: Matching Hearings */}
        <div className="lg:col-span-5 border border-[#DFD9CE] bg-[#FFFFFF] flex flex-col max-h-[760px]">
          <div className="px-4 py-3 border-b border-[#DFD9CE] bg-[#F4F0E8] flex items-center justify-between text-xs font-medium text-[#57534E] shrink-0">
            <span className="font-mono tabular-nums">
              {loading ? 'Searching transcripts…' : `${results.length} matching hearings`}
            </span>
            <span>Click to read transcript</span>
          </div>

          {results.length === 0 && !loading ? (
            <div className="p-8 text-center text-xs text-[#57534E] space-y-2">
              <p>
                {coverage && coverage.totalTranscribed === 0
                  ? 'No committee hearings have been transcribed on this server yet.'
                  : 'No transcribed hearings matched your search or filter.'}
              </p>
              {(query || chamber || billFilter) && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('');
                    setChamber('');
                    setBillFilter('');
                  }}
                  className="px-3 py-1.5 border border-[#C5BDB0] rounded hover:border-[#181715] cursor-pointer"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <div className="divide-y divide-[#DFD9CE] overflow-y-auto flex-1">
              {results.map((h) => {
                const active = h.videoId === selectedVideoId;
                return (
                  <div
                    key={h.videoId}
                    onClick={() => setSelectedVideoId(h.videoId)}
                    className={`p-4 cursor-pointer transition-colors space-y-2 ${
                      active ? 'bg-[#F4F0E8]' : 'hover:bg-[#FBF9F5]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-[#57534E]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[#9A3412] tabular-nums">
                          {h.hearingDate}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-semibold text-[#1E3A5F]">{h.chamber}</span>
                        {h.partLabel && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{h.partLabel}</span>
                          </>
                        )}
                        {h.duration && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="tabular-nums">{h.duration}</span>
                          </>
                        )}
                      </div>
                      <span className="text-[10px] px-1.5 py-0.5 bg-[#FFFFFF] border border-[#DFD9CE] text-[#57534E]">
                        {h.captionsSource === 'house_vtt' ? 'House WebVTT' : 'Whisper STT'}
                      </span>
                    </div>

                    <div className="font-display text-sm font-semibold text-[#181715]">
                      {h.committeeName}
                    </div>

                    {h.matchedCues.length > 0 ? (
                      <div className="space-y-1">
                        {h.matchedCues.slice(0, 2).map((mc, i) => (
                          <div
                            key={`${h.videoId}-hit-${i}`}
                            className="text-xs text-[#57534E] leading-relaxed flex items-start gap-2"
                          >
                            <span className="font-mono text-[10px] text-[#14532D] bg-[#DCFCE7]/60 border border-[#14532D]/25 px-1 py-0.5 shrink-0 tabular-nums">
                              ~{mc.timestampLabel}
                            </span>
                            <span className="line-clamp-2">{mc.text}</span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      h.snippet && (
                        <p
                          className="text-xs text-[#57534E] line-clamp-2 leading-relaxed"
                          dangerouslySetInnerHTML={{ __html: h.snippet }}
                        />
                      )
                    )}

                    {h.mentionedBills.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {h.mentionedBills.slice(0, 6).map((mb) => (
                          <button
                            key={`${h.videoId}-${mb.billNumber}`}
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (mb.billId) onOpenBill(mb.billId);
                              else setBillFilter(mb.billNumber);
                            }}
                            className="px-1.5 py-0.5 text-[10px] font-mono bg-[#FFFFFF] border border-[#C5BDB0] hover:border-[#9A3412] text-[#181715] hover:text-[#9A3412] rounded cursor-pointer"
                            title={
                              mb.billId
                                ? `Open ${mb.billNumber} dossier (first mentioned ~${mb.timestampLabel})`
                                : `Mentioned ~${mb.timestampLabel} (${mb.mentionCount}×)`
                            }
                          >
                            {mb.billNumber} · ~{mb.timestampLabel}
                          </button>
                        ))}
                        {h.mentionedBills.length > 6 && (
                          <span className="text-[10px] font-mono text-[#78716C]">
                            +{h.mentionedBills.length - 6} more
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Right 7 cols: Full Timestamped Transcript Reader */}
        <div className="lg:col-span-7 border border-[#DFD9CE] bg-[#FFFFFF] flex flex-col max-h-[760px]">
          {loadingTranscript ? (
            <div className="p-8 text-xs text-[#57534E]">Loading timestamped transcript…</div>
          ) : !transcript ? (
            <div className="p-8 text-xs text-[#57534E] flex flex-col items-center justify-center flex-1 gap-2">
              <FileText className="w-6 h-6 text-[#C5BDB0]" />
              <p>Select a transcribed committee hearing on the left to read its full transcript.</p>
            </div>
          ) : (
            <>
              <div className="p-5 border-b border-[#DFD9CE] bg-[#FBF9F5] space-y-3 shrink-0">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-[#57534E]">
                      <span className="font-semibold text-[#9A3412] tabular-nums">
                        {transcript.hearingDate}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-[#1E3A5F]">Texas {transcript.chamber}</span>
                      {transcript.partLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{transcript.partLabel}</span>
                        </>
                      )}
                      {transcript.duration && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{transcript.duration}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{transcript.cues.length.toLocaleString()} segments</span>
                    </div>
                    <h3 className="font-display text-lg font-bold text-[#181715] mt-1">
                      {transcript.committeeName}
                    </h3>
                  </div>

                  <a
                    href={transcript.videoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-1.5 text-xs font-medium bg-[#9A3412] text-[#FBF9F5] hover:bg-[#7C2D12] rounded inline-flex items-center gap-1.5 shrink-0"
                  >
                    {transcript.isAudioOnly ? (
                      <Volume2 className="w-3.5 h-3.5" />
                    ) : (
                      <Video className="w-3.5 h-3.5" />
                    )}
                    Open Official Video
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </a>
                </div>

                {/* Mentioned Bills Jump-Bar */}
                {transcript.mentionedBills.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-condensed uppercase tracking-wider text-[#57534E] flex items-center gap-1">
                      <Sparkles className="w-3 h-3 text-[#9A3412]" />
                      Bills Mentioned in Hearing ({transcript.mentionedBills.length}) — click to jump to timestamp
                    </div>
                    <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
                      {transcript.mentionedBills.map((mb) => (
                        <div
                          key={mb.billNumber}
                          className="inline-flex items-center bg-[#FFFFFF] border border-[#C5BDB0] rounded overflow-hidden text-[11px] font-mono"
                        >
                          <button
                            type="button"
                            onClick={() => jumpToTimestamp(mb.firstTimestampSec)}
                            className="px-2 py-0.5 hover:bg-[#F4F0E8] text-[#181715] cursor-pointer"
                            title={`Jump to ~${mb.timestampLabel} (${mb.mentionCount} mention${mb.mentionCount === 1 ? '' : 's'})`}
                          >
                            <span className="font-semibold">{mb.billNumber}</span>{' '}
                            <span className="text-[#14532D] tabular-nums">~{mb.timestampLabel}</span>
                          </button>
                          {mb.billId && (
                            <button
                              type="button"
                              onClick={() => onOpenBill(mb.billId!)}
                              className="px-1.5 py-0.5 border-l border-[#DFD9CE] text-[#1E3A5F] hover:bg-[#F4F0E8] hover:text-[#9A3412] cursor-pointer"
                              title={`Open ${mb.billNumber} Dossier`}
                            >
                              <ArrowUpRight className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* In-Transcript Filter */}
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[#57534E] absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={inTranscriptFilter}
                    onChange={(e) => setInTranscriptFilter(e.target.value)}
                    placeholder="Filter lines inside this transcript…"
                    className="w-full pl-8 pr-16 py-1.5 bg-[#FFFFFF] border border-[#C5BDB0] text-xs text-[#181715] rounded focus:outline-none focus:border-[#9A3412]"
                  />
                  {inTranscriptFilter && (
                    <button
                      type="button"
                      onClick={() => setInTranscriptFilter('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[#57534E] hover:text-[#181715] cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Timestamped Cues Stream */}
              <div className="divide-y divide-[#F0ECE3] overflow-y-auto flex-1 px-5 py-2">
                {filteredCues.length === 0 ? (
                  <div className="py-8 text-center text-xs text-[#78716C]">
                    No transcript lines matched "{inTranscriptFilter}".
                  </div>
                ) : (
                  filteredCues.map((c, idx) => {
                    const isHighlighted =
                      highlightedSec !== null &&
                      Math.abs(c.startSec - highlightedSec) <= 8;
                    return (
                      <div
                        key={`${c.startSec}-${idx}`}
                        ref={(el) => {
                          if (el) cueRefs.current.set(c.startSec, el);
                        }}
                        className={`py-2 flex items-start gap-3 text-xs leading-relaxed ${
                          isHighlighted ? 'bg-[#FEF3C7]/60 -mx-2 px-2 rounded' : ''
                        }`}
                      >
                        <span className="font-mono text-[11px] text-[#78716C] tabular-nums w-14 shrink-0 pt-0.5">
                          {c.timestampLabel}
                        </span>
                        <span className="text-[#181715]">{c.text}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
