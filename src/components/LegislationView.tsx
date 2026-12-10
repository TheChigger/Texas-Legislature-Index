import React, { useEffect, useRef, useState } from 'react';
import {
  Search,
  Share2,
  FilePlus2,
  Download,
  TrendingUp,
  ChevronDown,
  ChevronUp,
  Sparkles,
  RefreshCw,
  FileSpreadsheet,
} from 'lucide-react';
import type {
  BillDetail,
  BillOutcome,
  BillSummary,
  OverviewResponse,
} from '../types.ts';
import { OutcomeIndicator } from './OutcomeIndicator.tsx';
import { BillTextPanel } from './legislation/BillTextPanel.tsx';
import { formatTimestampSec } from './legislation/CommitteeHearingsPanel.tsx';
import { RelatedBillsPanel } from './legislation/RelatedBillsPanel.tsx';
import { TestimonyHistoryPanel } from './legislation/TestimonyHistoryPanel.tsx';
import { csvDateStamp, downloadCsv } from '../utils/csv.ts';
import { SavedSearchesBar } from './SavedSearchesBar.tsx';

function formatFiscalDollars(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  if (amount === 0) return '$0';
  const sign = amount < 0 ? '-' : '+';
  const abs = Math.abs(amount);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${Math.round(abs / 1_000).toLocaleString()}K`;
  return `${sign}$${Math.round(abs).toLocaleString()}`;
}

interface LegislationViewProps {
  overview: OverviewResponse | null;
  activeSession: string;
  selectedBillId: string;
  onSelectBill: (billId: string) => void;
  onInspectPoliticianName: (shortName: string) => void;
  onInspectInNetwork: (billId: string) => void;
  onOpenRule: (ruleId: string) => void;
  onOpenPlatforms?: () => void;
  onOpenTloSync: () => void;
  onOpenNewBill: () => void;
  refreshSignal: number;
  onDataMutated: () => void;
}

export const LegislationView: React.FC<LegislationViewProps> = ({
  overview,
  activeSession,
  selectedBillId,
  onSelectBill,
  onInspectPoliticianName,
  onInspectInNetwork,
  onOpenRule,
  onOpenTloSync,
  onOpenNewBill,
  refreshSignal,
  onDataMutated,
}) => {
  const [query, setQuery] = useState('');
  const [chamber, setChamber] = useState('');
  const [stage, setStage] = useState('');
  const [outcome, setOutcome] = useState<'' | BillOutcome>('');
  const [fiscalFilter, setFiscalFilter] = useState<'' | 'significant' | 'none' | 'parsed'>('');
  const [sort, setSort] = useState<'influence' | 'relevance' | 'cost_desc' | 'cost_asc' | 'amendments' | 'recent'>('influence');

  const [bills, setBills] = useState<BillSummary[]>([]);
  const [outcomeSummary, setOutcomeSummary] = useState<{
    passed: number;
    failed: number;
    vetoed: number;
    active: number;
    totalPrevious: number;
  } | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState('');

  const [detail, setDetail] = useState<BillDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [dossierTab, setDossierTab] = useState<'text' | 'related' | 'history'>('text');

  // Saved / on-demand local LLM AI brief state
  const [showAiDrawer, setShowAiDrawer] = useState(false);
  const [aiBrief, setAiBrief] = useState<string>('');
  const [aiBriefModel, setAiBriefModel] = useState<string>('');
  const [aiBriefUpdatedAt, setAiBriefUpdatedAt] = useState<string>('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');

  // Progressive committee video sync & House WebVTT caption resolution state
  const [resolvingHearings, setResolvingHearings] = useState(false);
  const [refreshingVideos, setRefreshingVideos] = useState(false);
  const selectedBillIdRef = useRef(selectedBillId);
  selectedBillIdRef.current = selectedBillId;
  const detailAbortRef = useRef<AbortController | null>(null);

  // Fetch filtered FTS5 bills
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoadingList(true);
      const params = new URLSearchParams();
      if (query.trim()) params.set('q', query.trim());
      if (activeSession) params.set('session', activeSession);
      if (chamber) params.set('chamber', chamber);
      if (stage) params.set('stage', stage);
      if (outcome) params.set('outcome', outcome);
      if (fiscalFilter) params.set('fiscal', fiscalFilter);
      params.set('sort', query.trim() && sort === 'influence' ? 'relevance' : sort);

      fetch(`/api/bills?${params.toString()}`, { signal: controller.signal })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((data) => {
          setListError('');
          const list: BillSummary[] = data.bills ?? [];
          setBills(list);
          setOutcomeSummary(data.outcomeSummary ?? null);
          if (list.length > 0 && !selectedBillIdRef.current) {
            onSelectBill(list[0].id);
          }
        })
        .catch((err) => {
          if (err instanceof Error && err.name === 'AbortError') return;
          setListError(err instanceof Error ? err.message : 'Failed to load bills');
        })
        .finally(() => setLoadingList(false));
    }, 140);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, activeSession, chamber, stage, outcome, fiscalFilter, sort, refreshSignal]);

  // Fetch active bill dossier
  const loadBillDetail = (billId: string) => {
    detailAbortRef.current?.abort();
    if (!billId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setLoadingDetail(true);
    setDetailError('');
    setAiBrief('');
    setAiBriefModel('');
    setAiBriefUpdatedAt('');
    setAiError('');
    setShowAiDrawer(false);
    fetch(`/api/bills/${encodeURIComponent(billId)}`, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: BillDetail) => {
        if (controller.signal.aborted) return;
        setDetail(data);
        if (data.aiBrief) {
          setAiBrief(data.aiBrief);
          setAiBriefModel(data.aiBriefModel || '');
          setAiBriefUpdatedAt(data.aiBriefUpdatedAt || '');
          setShowAiDrawer(true);
        }
      })
      .catch((err) => {
        if (err instanceof Error && err.name === 'AbortError') return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : 'Failed to load bill dossier');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingDetail(false);
      });
  };

  useEffect(() => {
    loadBillDetail(selectedBillId);
  }, [selectedBillId, refreshSignal]);

  // Non-blocking background sync & House WebVTT caption scan when a dossier has unindexed hearings
  const pendingCaptionKey = (detail?.pendingCaptionScanIds ?? []).join(',');
  useEffect(() => {
    if (!detail) return;
    if (!detail.needsVideoSync && !pendingCaptionKey) return;

    const controller = new AbortController();
    const targetBillId = detail.id;
    setResolvingHearings(true);

    fetch(`/api/bills/${encodeURIComponent(targetBillId)}/resolve-hearing-captions`, {
      method: 'POST',
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || controller.signal.aborted) return;
        setDetail((prev) =>
          prev && prev.id === targetBillId
            ? {
                ...prev,
                hearingVideos: data.hearingVideos ?? prev.hearingVideos,
                needsVideoSync: Boolean(data.needsVideoSync),
                pendingCaptionScanIds: data.pendingCaptionScanIds ?? [],
              }
            : prev
        );
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) {
          setResolvingHearings(false);
        }
      });

    return () => {
      controller.abort();
      setResolvingHearings(false);
    };
  }, [detail?.id, detail?.needsVideoSync, pendingCaptionKey]);

  const handleRefreshSessionVideos = async () => {
    if (!detail || refreshingVideos) return;
    setRefreshingVideos(true);
    try {
      await fetch('/api/tlo/sync-videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: detail.session, force: true }),
      });
      loadBillDetail(detail.id);
    } catch {
      // ignore refresh error
    } finally {
      setRefreshingVideos(false);
    }
  };

  const handleDeleteLink = async (linkId: string) => {
    await fetch(`/api/links/${encodeURIComponent(linkId)}`, { method: 'DELETE' });
    if (detail) loadBillDetail(detail.id);
    onDataMutated();
  };

  const handleGenerateOptionalAiBrief = async () => {
    if (!detail) return;
    setAiLoading(true);
    setAiError('');
    setShowAiDrawer(true);
    try {
      const res = await fetch(`/api/bills/${encodeURIComponent(detail.id)}/ai-brief`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not generate AI brief');
      setAiBrief(data.brief);
      setAiBriefModel(data.model || '');
      setAiBriefUpdatedAt(data.updatedAt || new Date().toISOString());
      setDetail((prev) =>
        prev && prev.id === detail.id
          ? {
              ...prev,
              aiBrief: data.brief,
              aiBriefModel: data.model || '',
              aiBriefUpdatedAt: data.updatedAt || new Date().toISOString(),
            }
          : prev
      );
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI brief failed');
    } finally {
      setAiLoading(false);
    }
  };

  const [exportingCsv, setExportingCsv] = useState(false);

  const handleExportBillsCsv = async () => {
    setExportingCsv(true);
    try {
      let rowsToExport = bills;
      if (bills.length >= 100) {
        const params = new URLSearchParams();
        if (query.trim()) params.set('q', query.trim());
        if (activeSession) params.set('session', activeSession);
        if (chamber) params.set('chamber', chamber);
        if (stage) params.set('stage', stage);
          if (outcome) params.set('outcome', outcome);
          if (fiscalFilter) params.set('fiscal', fiscalFilter);
          params.set('sort', query.trim() && sort === 'influence' ? 'relevance' : sort);
          params.set('limit', '10000');
          const res = await fetch(`/api/bills?${params.toString()}`);
          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.bills)) rowsToExport = data.bills;
          }
        }

        downloadCsv(
          `texas-bills-${activeSession || 'all'}-${csvDateStamp()}.csv`,
          [
            'Session',
            'Bill Number',
            'Chamber',
            'Stage',
            'Outcome',
            'Outcome Detail',
            'LBB Fiscal Status',
            '2-Yr GR Impact ($)',
            '5-Yr All Funds ($)',
            'FTE Change',
            'Title',
            'Primary Author',
            'Co-Authors',
            'Sponsors',
            'Committees',
            'Subjects',
            'Statute Codes',
            'Influence Score',
            'Momentum',
            'Versions',
            'Actions',
            'Links',
            'Filed Date',
            'Last Action Date',
            'Last Action',
            'Source',
          ],
          rowsToExport.map((b) => [
            b.session,
            b.billNumber,
            b.chamber,
            b.stage,
            b.outcome,
            b.outcomeDetail,
            b.fiscalImpact?.status || '',
            b.fiscalImpact?.biennialGrImpact ?? '',
            b.fiscalImpact?.fiveYearAllFundsImpact ?? '',
            b.fiscalImpact?.fteChange ?? '',
            b.title,
            b.primaryAuthor,
            b.coauthors,
            b.sponsors,
            b.committees.map((c) => `${c.chamber} ${c.name} (${c.status})`),
            b.subjects,
            b.statuteCodes,
            b.influenceScore.toFixed(1),
            b.momentumLabel,
            b.amendmentCount,
            b.actionCount,
            b.linkCount,
            b.filedDate,
            b.lastActionDate,
            b.lastAction,
            b.source,
          ])
        );
    } finally {
      setExportingCsv(false);
    }
  };

  const handleExportDossierCsv = () => {
    if (!detail) return;
    const rows: Array<Array<unknown>> = [
      ...detail.actions.map((a) => [
        'Action',
        a.actionDate,
        a.actionNumber,
        a.description,
        '',
        '',
      ]),
      ...detail.amendments.map((am) => [
        'Version / Amendment',
        am.filedDate,
        am.amendmentNumber,
        `${am.versionLabel} (${am.disposition})`,
        am.sponsor,
        `${am.yeaVotes}-${am.nayVotes}`,
      ]),
      ...detail.witnesses.map((w) => [
        'Committee Witness',
        w.hearingDate,
        w.position,
        `${w.witnessName} (${w.affiliation})`,
        w.committeeName,
        w.testified ? 'Testified' : 'Registered',
      ]),
      ...(detail.hearingVideos ?? []).flatMap((h) =>
        h.recordings.length > 0
          ? h.recordings.map((rec) => [
              'Committee Hearing Video',
              h.actionDate,
              `${rec.chamber} ${rec.isAudioOnly ? 'Audio' : 'Video'}`,
              [
                rec.partLabel || rec.startTime || 'Archived Recording',
                rec.duration,
                rec.captionMatched && rec.firstTimestampSec !== null
                  ? `Mentioned ~${formatTimestampSec(rec.firstTimestampSec)}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · '),
              `${rec.chamber} ${rec.committeeName}`,
              rec.videoUrl,
            ])
          : h.fallbackArchiveUrl
            ? [
                [
                  'Committee Hearing Video',
                  h.actionDate,
                  `${h.chamber} Archive`,
                  h.actionDescription,
                  `${h.chamber} ${h.committeeName}`,
                  h.fallbackArchiveUrl,
                ],
              ]
            : []
      ),
    ];

    downloadCsv(
      `dossier-${detail.session}-${detail.billNumber.replace(/\s+/g, '')}-${csvDateStamp()}.csv`,
      ['Record Type', 'Date', 'Code / Position', 'Detail', 'Actor / Committee', 'Outcome / Notes'],
      rows
    );
  };

  useEffect(() => {
    const onExport = () => {
      void handleExportBillsCsv();
    };
    const onStep = (ev: Event) => {
      const delta = (ev as CustomEvent<{ delta?: number }>).detail?.delta ?? 1;
      if (bills.length === 0) return;
      const curIdx = bills.findIndex((b) => b.id === selectedBillId);
      const nextIdx =
        curIdx === -1
          ? 0
          : Math.max(0, Math.min(bills.length - 1, curIdx + delta));
      if (bills[nextIdx]) onSelectBill(bills[nextIdx].id);
    };
    window.addEventListener('capitol:export-csv', onExport);
    window.addEventListener('capitol:step-item', onStep);
    return () => {
      window.removeEventListener('capitol:export-csv', onExport);
      window.removeEventListener('capitol:step-item', onStep);
    };
  }, [bills, selectedBillId, detail, query, activeSession, chamber, stage, outcome, sort]);

  return (
    <div className="space-y-6">
      {/* Section 1: Influential Legislation & Multi-Session Keyword Trends */}
      {overview && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 border-b border-[#DFD9CE] pb-6">
          {/* Left 7 cols: Cross-Session Keyword Trends (87R -> 88R -> 89R -> 891 -> 90R) */}
          <div className="lg:col-span-7 border border-[#DFD9CE] bg-[#FFFFFF] p-5">
            <div className="flex items-center justify-between gap-4 mb-3">
              <div>
                <h2 className="font-display text-base font-bold text-[#181715]">
                  Cross-Session Policy Keyword Trends
                </h2>
                <p className="text-xs text-[#57534E]">
                  Deterministic FTS5 volume across 87th–90th Texas Legislatures — click any topic to query
                </p>
              </div>
              <span className="text-xs font-mono text-[#78716C] tabular-nums whitespace-nowrap">
                87R · 88R · 89R · 89-1 · 90R
              </span>
            </div>

            <div className="divide-y divide-[#F4F0E8]">
              {overview.keywordTrends.map((trend) => {
                const maxVal = Math.max(1, ...trend.bySession.map((s) => s.count));
                return (
                  <button
                    key={trend.keyword}
                    type="button"
                    onClick={() => setQuery(trend.query)}
                    className="w-full py-2.5 flex items-center justify-between gap-4 text-left hover:bg-[#FBF9F5] transition-colors px-2 -mx-2 cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-[#181715] truncate">
                        {trend.keyword}
                      </div>
                      <div className="text-xs text-[#78716C] font-mono truncate">
                        {trend.changeLabel} · {trend.totalHits} indexed bills
                      </div>
                    </div>

                    <div className="flex items-end gap-1.5 shrink-0 h-7">
                      {trend.bySession.map((pt) => {
                        const heightPct = pt.count > 0 ? Math.max(22, Math.round((pt.count / maxVal) * 100)) : 8;
                        const isLatest = pt.session === '90R' || pt.session === '89R';
                        return (
                          <div key={pt.session} className="flex flex-col items-center gap-0.5 w-7">
                            <div
                              className="w-full flex items-end justify-center h-5"
                              title={`${pt.session}: ${pt.count} bills`}
                            >
                              <div
                                style={{ height: `${heightPct}%` }}
                                className={`w-4 ${
                                  pt.count === 0
                                    ? 'bg-[#DFD9CE]'
                                    : isLatest
                                      ? 'bg-[#9A3412]'
                                      : 'bg-[#1E3A5F]'
                                }`}
                              />
                            </div>
                            <span className="text-[10px] font-mono text-[#78716C] tabular-nums leading-none">
                              {pt.session}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right 5 cols: Influential Legislation Ranking */}
          <div className="lg:col-span-5 border border-[#DFD9CE] bg-[#FFFFFF] p-5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="font-display text-base font-bold text-[#181715] flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-[#9A3412]" />
                  Highest-Influence Legislation
                </h2>
                <p className="text-xs text-[#57534E]">
                  Ranked by co-authors, amendments, stage progression & cross-bill links
                </p>
              </div>
            </div>

            <div className="divide-y divide-[#F4F0E8]">
              {overview.influentialBills.slice(0, 5).map((ib, idx) => (
                <button
                  key={ib.id}
                  type="button"
                  onClick={() => onSelectBill(ib.id)}
                  className={`w-full py-2 px-2 -mx-2 flex items-start justify-between gap-3 text-left cursor-pointer transition-colors ${
                    selectedBillId === ib.id ? 'bg-[#F4F0E8]' : 'hover:bg-[#FBF9F5]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono text-[#57534E]">
                      <span className="text-[#9A3412] font-semibold tabular-nums">
                        0{idx + 1}.
                      </span>
                      <span className="font-semibold text-[#181715]">
                        {ib.session} {ib.billNumber}
                      </span>
                      <OutcomeIndicator outcome={ib.outcome} detail={ib.outcomeDetail} />
                      {ib.outcome === 'Active' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{ib.stage}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{ib.primaryAuthor}</span>
                    </div>
                    <p className="text-xs text-[#181715] truncate mt-0.5">{ib.title}</p>
                  </div>
                  <div className="shrink-0 text-right font-mono tabular-nums">
                    <div className="text-sm font-semibold text-[#181715]">
                      {ib.influenceScore.toFixed(1)}
                    </div>
                    <div className="text-[10px] text-[#78716C]">{ib.amendmentCount} ver.</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </section>
      )}

      {/* Section 2: FTS5 Boolean Keyword Search & Action Bar */}
      <section className="border border-[#DFD9CE] bg-[#F4F0E8] p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-[#57534E] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              data-global-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder='Search Texas bills, statutory text & subjects (supports AND, OR, NOT, "exact phrase", prefix*)'
              className="w-full pl-9 pr-20 py-2.5 bg-[#FFFFFF] border border-[#C5BDB0] text-sm text-[#181715] rounded focus:outline-none focus:border-[#9A3412]"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[#57534E] hover:text-[#181715] cursor-pointer"
              >
                Clear
              </button>
            ) : (
              <kbd className="hidden sm:inline-block absolute right-3 top-1/2 -translate-y-1/2 px-1.5 py-0.5 text-[10px] font-mono text-[#78716C] bg-[#FBF9F5] border border-[#DFD9CE] rounded pointer-events-none">
                /
              </kbd>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleExportBillsCsv}
              disabled={exportingCsv || bills.length === 0}
              className="px-3.5 py-2.5 text-xs font-medium bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded hover:border-[#181715] disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              title="Export matching bills to CSV (Shortcut: e)"
            >
              <FileSpreadsheet className="w-3.5 h-3.5 text-[#14532D]" />
              {exportingCsv ? 'Exporting...' : 'Export CSV'}
            </button>
            <button
              type="button"
              onClick={onOpenTloSync}
              className="px-3.5 py-2.5 text-xs font-medium bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded hover:border-[#181715] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              title="Sync TLO FTP Archive (Shortcut: t)"
            >
              <Download className="w-3.5 h-3.5 text-[#9A3412]" />
              Sync TLO FTP
            </button>
            <button
              type="button"
              onClick={onOpenNewBill}
              className="px-3.5 py-2.5 text-xs font-medium bg-[#181715] text-[#FBF9F5] rounded hover:bg-[#292524] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              title="Index New Bill (Shortcut: n)"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              Index Bill
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex border border-[#C5BDB0] bg-[#FFFFFF] rounded overflow-hidden">
              {['', 'House', 'Senate'].map((ch) => (
                <button
                  key={ch || 'all'}
                  type="button"
                  onClick={() => setChamber(ch)}
                  className={`px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors whitespace-nowrap ${
                    chamber === ch
                      ? 'bg-[#181715] text-[#FBF9F5]'
                      : 'text-[#57534E] hover:text-[#181715]'
                  }`}
                >
                  {ch || 'All Chambers'}
                </button>
              ))}
            </div>

            <select
              value={stage}
              onChange={(e) => setStage(e.target.value)}
              className="px-3 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded"
            >
              <option value="">All Legislative Stages</option>
              <option value="Pre-Filed">Pre-Filed (90th)</option>
              <option value="Filed">Filed</option>
              <option value="Committee Hearing">Committee Hearing</option>
              <option value="Committee Reported">Committee Reported</option>
              <option value="Engrossed">Engrossed</option>
              <option value="Enrolled">Enrolled</option>
              <option value="Signed">Signed into Law</option>
              <option value="Stalled">Stalled</option>
            </select>

            <select
              value={outcome}
              onChange={(e) => setOutcome(e.target.value as '' | BillOutcome)}
              aria-label="Filter by bill outcome"
              className="px-3 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded"
            >
              <option value="">All Outcomes</option>
              <option value="Passed">Passed (Previous)</option>
              <option value="Failed">Failed (Previous)</option>
              <option value="Vetoed">Vetoed (Previous)</option>
              <option value="Active">In Progress (90th)</option>
            </select>

            <select
              value={fiscalFilter}
              onChange={(e) => setFiscalFilter(e.target.value as typeof fiscalFilter)}
              aria-label="Filter by LBB fiscal impact"
              className="px-3 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded"
            >
              <option value="">All Fiscal Notes</option>
              <option value="significant">LBB: Significant Cost / Impact</option>
              <option value="none">LBB: No Significant Impact</option>
              <option value="parsed">Has Parsed Fiscal Note</option>
            </select>

            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="px-3 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] text-[#181715] rounded"
            >
              <option value="influence">Sort: Influence Index</option>
              <option value="cost_desc">Sort: Highest Fiscal Cost</option>
              <option value="cost_asc">Sort: Lowest Cost / Savings</option>
              <option value="relevance">Sort: Keyword Relevance (BM25)</option>
              <option value="amendments">Sort: Most Amended</option>
              <option value="recent">Sort: Latest Action Date</option>
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-[#57534E]">
            <span>Quick operators:</span>
            {['AND', 'OR', 'NOT', '"basic allotment"', 'nuclear*'].map((op) => (
              <button
                key={op}
                type="button"
                onClick={() => setQuery((prev) => (prev ? `${prev} ${op}` : op))}
                className="font-mono px-2 py-0.5 bg-[#FFFFFF] border border-[#DFD9CE] hover:border-[#9A3412] text-[#181715] rounded cursor-pointer"
              >
                {op}
              </button>
            ))}
          </div>

          <SavedSearchesBar
            scope="legislation"
            currentQuery={query}
            currentFilters={{
              chamber,
              stage,
              outcome,
              fiscal: fiscalFilter,
              sort: sort === 'influence' ? '' : sort,
            }}
            onApply={(q, f) => {
              setQuery(q);
              setChamber(f.chamber ?? '');
              setStage(f.stage ?? '');
              setOutcome((f.outcome as '' | BillOutcome) ?? '');
              setFiscalFilter((f.fiscal as '' | 'significant' | 'none' | 'parsed') ?? '');
              setSort((f.sort as typeof sort) || 'influence');
            }}
            className="pt-2 border-t border-[#DFD9CE]"
          />
        </div>
      </section>

      {/* Section 3: Two-Column Research Split (Bill Index + Broadsheet Dossier) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:items-stretch">
        {/* Left 5 cols: Ranked Bill Ledger (matches right dossier height on desktop) */}
        <div className="lg:col-span-5 lg:relative">
          <div className="border border-[#DFD9CE] bg-[#FFFFFF] flex flex-col lg:absolute lg:inset-0">
          <div className="px-4 py-3 border-b border-[#DFD9CE] bg-[#F4F0E8] flex items-center justify-between text-xs font-medium text-[#57534E] shrink-0">
            <span className="font-mono tabular-nums">
              {loadingList ? 'Querying FTS5 index...' : `${bills.length} matching bills`}
            </span>
            <span>Click record to open dossier</span>
          </div>

          {outcomeSummary && outcomeSummary.totalPrevious > 0 && (() => {
            const totalPrev = outcomeSummary.totalPrevious;
            const passedPct = Math.round((outcomeSummary.passed / totalPrev) * 100);
            const failedPct = Math.round((outcomeSummary.failed / totalPrev) * 100);
            const vetoedPct = Math.round((outcomeSummary.vetoed / totalPrev) * 100);
            return (
              <div className="px-4 py-2.5 border-b border-[#DFD9CE] bg-[#FBF9F5] space-y-1.5 shrink-0">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[#78716C] uppercase text-[10px]">Prior Sessions:</span>
                    <button
                      type="button"
                      onClick={() => setOutcome((prev) => (prev === 'Passed' ? '' : 'Passed'))}
                      className={`cursor-pointer hover:underline ${
                        outcome === 'Passed' ? 'font-bold text-[#14532D] underline' : 'text-[#14532D]'
                      }`}
                    >
                      Passed {outcomeSummary.passed} ({passedPct}%)
                    </button>
                    <span aria-hidden="true" className="text-[#C5BDB0]">·</span>
                    <button
                      type="button"
                      onClick={() => setOutcome((prev) => (prev === 'Failed' ? '' : 'Failed'))}
                      className={`cursor-pointer hover:underline ${
                        outcome === 'Failed' ? 'font-bold text-[#991B1B] underline' : 'text-[#991B1B]'
                      }`}
                    >
                      Failed {outcomeSummary.failed} ({failedPct}%)
                    </button>
                    {outcomeSummary.vetoed > 0 && (
                      <>
                        <span aria-hidden="true" className="text-[#C5BDB0]">·</span>
                        <button
                          type="button"
                          onClick={() => setOutcome((prev) => (prev === 'Vetoed' ? '' : 'Vetoed'))}
                          className={`cursor-pointer hover:underline ${
                            outcome === 'Vetoed' ? 'font-bold text-[#9A3412] underline' : 'text-[#9A3412]'
                          }`}
                        >
                          Vetoed {outcomeSummary.vetoed} ({vetoedPct}%)
                        </button>
                      </>
                    )}
                  </div>
                  {outcome && (
                    <button
                      type="button"
                      onClick={() => setOutcome('')}
                      className="text-[10px] text-[#57534E] hover:text-[#181715] underline cursor-pointer"
                    >
                      Show all
                    </button>
                  )}
                </div>
                <div className="h-1.5 w-full bg-[#EAE4D9] flex overflow-hidden">
                  {outcomeSummary.passed > 0 && (
                    <div
                      style={{ width: `${(outcomeSummary.passed / totalPrev) * 100}%` }}
                      className="bg-[#14532D]"
                      title={`Passed: ${outcomeSummary.passed} (${passedPct}%)`}
                    />
                  )}
                  {outcomeSummary.failed > 0 && (
                    <div
                      style={{ width: `${(outcomeSummary.failed / totalPrev) * 100}%` }}
                      className="bg-[#991B1B]"
                      title={`Failed: ${outcomeSummary.failed} (${failedPct}%)`}
                    />
                  )}
                  {outcomeSummary.vetoed > 0 && (
                    <div
                      style={{ width: `${(outcomeSummary.vetoed / totalPrev) * 100}%` }}
                      className="bg-[#9A3412]"
                      title={`Vetoed: ${outcomeSummary.vetoed} (${vetoedPct}%)`}
                    />
                  )}
                </div>
              </div>
            );
          })()}

          {listError ? (
            <div className="p-6 text-center space-y-2.5 flex-1 flex flex-col items-center justify-center">
              <p className="text-xs text-[#991B1B]">Could not load bills ({listError}).</p>
              <button
                type="button"
                onClick={onDataMutated}
                className="px-3 py-1.5 text-xs font-medium border border-[#FECACA] bg-[#FEF2F2] text-[#991B1B] rounded cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : bills.length === 0 && !loadingList ? (
            <div className="p-8 text-center space-y-3 flex-1 flex flex-col items-center justify-center">
              <p className="text-sm text-[#57534E]">
                No Texas bills matched your keyword expression or chamber filter.
              </p>
              <button
                type="button"
                onClick={() => {
                  setQuery('');
                  setChamber('');
                  setStage('');
                  setOutcome('');
                  setFiscalFilter('');
                }}
                className="px-3 py-1.5 text-xs font-medium border border-[#C5BDB0] rounded hover:border-[#181715] cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          ) : (
            <div className="divide-y divide-[#DFD9CE] flex-1 min-h-0 max-h-[640px] lg:max-h-none overflow-y-auto">
              {bills.map((b) => {
                const active = b.id === selectedBillId;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => onSelectBill(b.id)}
                    className={`w-full p-4 text-left transition-colors cursor-pointer block ${
                      active ? 'bg-[#F4F0E8]' : 'hover:bg-[#FBF9F5]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-mono text-[#57534E]">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span className="font-semibold text-[#9A3412]">{b.session}</span>
                        <span className="font-semibold text-[#181715]">{b.billNumber}</span>
                        <OutcomeIndicator outcome={b.outcome} detail={b.outcomeDetail} />
                        <span aria-hidden="true">·</span>
                        <span>{b.chamber}</span>
                        {(b.outcome === 'Active' ||
                          (b.outcome === 'Failed' && b.stage !== 'Stalled')) && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{b.stage}</span>
                          </>
                        )}
                      </div>
                      <span className="tabular-nums font-medium text-[#181715] shrink-0">
                        IDX {b.influenceScore.toFixed(1)}
                      </span>
                    </div>

                    <h3 className="font-display text-sm font-semibold text-[#181715] mt-1 leading-snug">
                      {b.title}
                    </h3>

                    {b.snippet ? (
                      <p
                        className="text-xs text-[#57534E] mt-1.5 leading-relaxed line-clamp-2"
                        dangerouslySetInnerHTML={{ __html: b.snippet }}
                      />
                    ) : (
                      <p className="text-xs text-[#57534E] mt-1.5 line-clamp-2 leading-relaxed">
                        {b.summary}
                      </p>
                    )}

                    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[#78716C] font-mono tabular-nums">
                      <span>Author: {b.primaryAuthor}</span>
                      {b.fiscalImpact?.status && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              b.fiscalImpact.biennialGrImpact != null && b.fiscalImpact.biennialGrImpact < 0
                                ? 'text-[#991B1B] font-semibold'
                                : b.fiscalImpact.biennialGrImpact != null && b.fiscalImpact.biennialGrImpact > 0
                                  ? 'text-[#14532D] font-semibold'
                                  : 'text-[#57534E]'
                            }
                          >
                            {b.fiscalImpact.biennialGrImpact != null
                              ? `${formatFiscalDollars(b.fiscalImpact.biennialGrImpact)} GR`
                              : b.fiscalImpact.fiveYearAllFundsImpact != null
                                ? `${formatFiscalDollars(b.fiscalImpact.fiveYearAllFundsImpact)} All Funds`
                                : b.fiscalImpact.status === 'No Significant Impact'
                                  ? 'No Sig. Cost'
                                  : b.fiscalImpact.status}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{b.amendmentCount} versions</span>
                      <span aria-hidden="true">·</span>
                      <span>{b.linkCount} linked</span>
                      <span aria-hidden="true">·</span>
                      <span>{b.lastActionDate || b.filedDate}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
          </div>
        </div>

        {/* Right 7 cols: Full Broadsheet Bill Dossier */}
        <div className="lg:col-span-7 border border-[#DFD9CE] bg-[#FFFFFF] lg:min-h-[640px]">
          {detailError ? (
            <div className="p-8 bg-[#FEF2F2] text-xs text-[#991B1B] flex items-center justify-between gap-3">
              <span>Could not load bill dossier ({detailError}).</span>
              <button
                type="button"
                onClick={() => loadBillDetail(selectedBillId)}
                className="px-3 py-1 bg-[#FFFFFF] border border-[#FECACA] rounded font-medium cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : loadingDetail ? (
            <div className="p-8 text-sm text-[#57534E]">Loading legislative dossier...</div>
          ) : !detail ? (
            <div className="p-8 text-sm text-[#57534E]">
              Select a bill from the keyword ledger to inspect its proposed bill text, versions, and related bills.
            </div>
          ) : (
            <div>
              {/* Dossier Masthead */}
              <div className="p-6 border-b border-[#DFD9CE] bg-[#FBF9F5]">
                <div className="flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-[#57534E]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[#9A3412]">{detail.session}</span>
                    <span className="font-semibold text-[#181715]">{detail.billNumber}</span>
                    <OutcomeIndicator outcome={detail.outcome} detail={detail.outcomeDetail} showDetail />
                    <span aria-hidden="true">·</span>
                    <span>Texas {detail.chamber}</span>
                    {detail.outcome === 'Active' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{detail.stage}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">Influence {detail.influenceScore.toFixed(1)}</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={handleExportDossierCsv}
                      className="inline-flex items-center gap-1.5 text-xs font-sans font-medium text-[#14532D] hover:underline cursor-pointer whitespace-nowrap"
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                      Dossier CSV
                    </button>
                    <button
                      type="button"
                      onClick={() => onInspectInNetwork(detail.id)}
                      className="inline-flex items-center gap-1.5 text-xs font-sans font-medium text-[#1E3A5F] hover:text-[#9A3412] cursor-pointer whitespace-nowrap"
                    >
                      <Share2 className="w-3.5 h-3.5" />
                      Map in Network
                    </button>
                  </div>
                </div>

                <h2 className="font-display text-2xl font-bold text-[#181715] mt-2 leading-tight">
                  {detail.title}
                </h2>

                <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#57534E]">
                  <span>
                    Primary Author:{' '}
                    <button
                      type="button"
                      onClick={() => onInspectPoliticianName(detail.primaryAuthor)}
                      className="font-medium text-[#9A3412] hover:underline cursor-pointer"
                    >
                      {detail.primaryAuthor}
                    </button>
                  </span>
                  {detail.sponsors.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        Sponsor:{' '}
                        <button
                          type="button"
                          onClick={() => onInspectPoliticianName(detail.sponsors[0])}
                          className="font-medium text-[#1E3A5F] hover:underline cursor-pointer"
                        >
                          {detail.sponsors.join(', ')}
                        </button>
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>Status: {detail.status}</span>
                </div>

                {/* Top AI Policy Brief Panel (Saved with Bill in SQLite) */}
                <div className="mt-4 p-3.5 bg-[#FFFFFF] border border-[#DFD9CE]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[#181715]">
                        <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
                        AI Clerk Policy Brief
                      </span>
                      {aiBrief ? (
                        <span className="font-mono text-[11px] text-[#14532D]">
                          Saved
                          {aiBriefModel ? ` · ${aiBriefModel}` : ''}
                          {aiBriefUpdatedAt ? ` · ${aiBriefUpdatedAt.slice(0, 10)}` : ''}
                        </span>
                      ) : (
                        <span className="text-[#78716C]">
                          Generate &amp; save a 3-bullet summary grounded in indexed bill text
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {aiBrief && (
                        <button
                          type="button"
                          onClick={() => setShowAiDrawer((v) => !v)}
                          className="px-2 py-1 text-[11px] font-medium text-[#57534E] hover:text-[#181715] inline-flex items-center gap-1 cursor-pointer"
                        >
                          {showAiDrawer ? (
                            <>
                              Hide <ChevronUp className="w-3.5 h-3.5" />
                            </>
                          ) : (
                            <>
                              Show <ChevronDown className="w-3.5 h-3.5" />
                            </>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleGenerateOptionalAiBrief}
                        disabled={aiLoading}
                        className="px-3 py-1.5 text-xs font-medium bg-[#181715] text-[#FBF9F5] hover:bg-[#9A3412] disabled:opacity-60 rounded inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${aiLoading ? 'animate-spin' : ''}`} />
                        {aiLoading
                          ? 'Generating Brief…'
                          : aiBrief
                            ? 'Regenerate Brief'
                            : 'Generate AI Brief'}
                      </button>
                    </div>
                  </div>
                  {aiError && <p className="text-xs text-[#991B1B] mt-2">{aiError}</p>}
                  {aiBrief && showAiDrawer && (
                    <div className="text-xs text-[#181715] whitespace-pre-wrap leading-relaxed mt-3 pt-3 border-t border-[#DFD9CE]">
                      {aiBrief}
                    </div>
                  )}
                </div>

                {/* Consolidated 3-Tab Dossier Navigation */}
                <div className="mt-5 flex items-center gap-6 border-t border-[#DFD9CE] pt-3 overflow-x-auto">
                  {(() => {
                    const companionCount = detail.links.filter((l) => l.linkType === 'Companion').length;
                    const relatedCount =
                      companionCount +
                      detail.keywordOverlaps.length +
                      (detail.relatedRules?.length ?? 0);
                    return [
                      {
                        id: 'text',
                        label: `Proposed Text & Versions (${detail.amendments.length})`,
                      },
                      {
                        id: 'related',
                        label: `Related Bills & Rules (${relatedCount})`,
                      },
                      {
                        id: 'history',
                        label: `Testimony & History (${detail.witnesses.length} witnesses · ${detail.actions.length} actions)`,
                      },
                    ];
                  })().map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setDossierTab(t.id as typeof dossierTab)}
                      className={`text-xs font-medium whitespace-nowrap pb-1 border-b-2 cursor-pointer transition-colors ${
                        dossierTab === t.id
                          ? 'border-[#9A3412] text-[#9A3412]'
                          : 'border-transparent text-[#57534E] hover:text-[#181715]'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Dossier Body */}
              <div className="p-6">
                {dossierTab === 'text' && (
                  <BillTextPanel
                    detail={detail}
                    resolvingHearings={resolvingHearings}
                    refreshingVideos={refreshingVideos}
                    onRefreshSessionVideos={handleRefreshSessionVideos}
                    onRefreshDetail={() => loadBillDetail(detail.id)}
                    onDataMutated={onDataMutated}
                  />
                )}

                {dossierTab === 'related' && (
                  <RelatedBillsPanel
                    detail={detail}
                    onSelectBill={onSelectBill}
                    onOpenRule={onOpenRule}
                    onDeleteLink={handleDeleteLink}
                  />
                )}

                {dossierTab === 'history' && (
                  <TestimonyHistoryPanel
                    detail={detail}
                    resolvingHearings={resolvingHearings}
                    refreshingVideos={refreshingVideos}
                    onRefreshSessionVideos={handleRefreshSessionVideos}
                    onRefreshDetail={() => loadBillDetail(detail.id)}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
