import React, { useEffect, useState } from 'react';
import { RefreshCw, Search, ExternalLink, FileText, Trash2 } from 'lucide-react';
import type {
  PlatformPlank,
  PlatformsOverviewResponse,
} from '../types.ts';
import { SavedSearchesBar } from './SavedSearchesBar.tsx';

interface PlatformsViewProps {
  activeSession: string;
  onOpenBill: (billId: string) => void;
  onOpenRule: (ruleId: string) => void;
  refreshSignal: number;
  onDataMutated: () => void;
}

export const PlatformsView: React.FC<PlatformsViewProps> = ({
  refreshSignal,
  onDataMutated,
}) => {
  const [overview, setOverview] = useState<PlatformsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [partyFilter, setPartyFilter] = useState<'' | 'Democratic' | 'Republican'>('');
  const [domainFilter, setDomainFilter] = useState('');
  const [plankQuery, setPlankQuery] = useState('');
  const [planks, setPlanks] = useState<PlatformPlank[]>([]);
  const [loadingPlanks, setLoadingPlanks] = useState(false);

  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState('');

  const loadOverview = () => {
    setLoading(true);
    setError('');
    fetch('/api/platforms')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data: PlatformsOverviewResponse) => setOverview(data))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load party platforms'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadOverview();
  }, [refreshSignal]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoadingPlanks(true);
      const params = new URLSearchParams();
      if (plankQuery.trim()) params.set('q', plankQuery.trim());
      if (partyFilter) params.set('party', partyFilter);
      if (domainFilter) params.set('domain', domainFilter);
      params.set('limit', '80');

      fetch(`/api/platforms/planks?${params.toString()}`, { signal: controller.signal })
        .then((r) => r.json())
        .then((data) => setPlanks(data.planks ?? []))
        .catch(() => {})
        .finally(() => setLoadingPlanks(false));
    }, 150);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [plankQuery, partyFilter, domainFilter, refreshSignal]);

  const handleSyncOfficial = async () => {
    setSyncing(true);
    setSyncMessage('');
    try {
      const res = await fetch('/api/platforms/sync', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Sync failed');
      setSyncMessage('Synced official 2026 Democratic & Republican platforms.');
      loadOverview();
      onDataMutated();
    } catch (err) {
      setSyncMessage(err instanceof Error ? err.message : 'Platform sync failed.');
    } finally {
      setSyncing(false);
    }
  };

  const handleDeletePlatform = async (id: string) => {
    await fetch(`/api/platforms/${encodeURIComponent(id)}`, { method: 'DELETE' });
    loadOverview();
    onDataMutated();
  };

  const platforms = overview?.platforms ?? [];
  const domains = overview?.availableDomains ?? [];

  return (
    <div className="space-y-6">
      {/* Masthead */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#DFD9CE] pb-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#181715]">
            Texas Party Platforms &amp; Plank Index
          </h1>
          <p className="text-xs text-[#57534E] mt-1">
            Full-text searchable planks from the official Texas Democratic and Texas Republican party platforms.
          </p>
        </div>

        <button
          type="button"
          onClick={handleSyncOfficial}
          disabled={syncing}
          className="px-3.5 py-2 text-xs font-medium bg-[#9A3412] text-[#FBF9F5] rounded hover:bg-[#7C2D12] disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
          {syncing ? 'Syncing 2026 Platforms...' : 'Sync Official 2026 Platforms'}
        </button>
      </div>

      {error && (
        <div className="p-3 bg-[#FEF2F2] border border-[#FECACA] text-xs text-[#991B1B] flex items-center justify-between">
          <span>Could not load party platforms ({error}).</span>
          <button type="button" onClick={loadOverview} className="underline font-medium cursor-pointer">
            Retry
          </button>
        </div>
      )}

      {syncMessage && (
        <div className="p-3 bg-[#F4F0E8] border border-[#DFD9CE] text-xs text-[#181715]">
          {syncMessage}
        </div>
      )}

      {/* Indexed Platform Summary Cards */}
      {loading ? (
        <div className="p-6 border border-[#DFD9CE] bg-[#FFFFFF] text-xs text-[#57534E]">
          Loading indexed party platforms...
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {platforms.map((p) => {
            const isDem = p.party === 'Democratic';
            return (
              <div
                key={p.id}
                className="p-5 bg-[#FFFFFF] border border-[#DFD9CE] space-y-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div
                      className={`text-xs font-mono font-semibold uppercase tracking-wider ${
                        isDem ? 'text-[#1E3A5F]' : 'text-[#991B1B]'
                      }`}
                    >
                      {p.party} Party · {p.year}
                    </div>
                    <h2 className="font-display text-lg font-bold text-[#181715] mt-0.5">
                      {p.title}
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeletePlatform(p.id)}
                    className="p-1.5 text-[#78716C] hover:text-[#991B1B] cursor-pointer"
                    aria-label={`Delete ${p.title}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-3 text-xs font-mono text-[#57534E] tabular-nums">
                  <span>{p.plankCount} planks</span>
                  <span aria-hidden="true">·</span>
                  <span>{p.wordCount.toLocaleString()} words</span>
                  <span aria-hidden="true">·</span>
                  <span>{p.pageCount} pages</span>
                </div>

                {p.sourceUrl && (
                  <a
                    href={p.sourceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-xs text-[#9A3412] hover:underline inline-flex items-center gap-1"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    Official PDF source
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Searchable Plank Explorer */}
      <div className="border border-[#DFD9CE] bg-[#FFFFFF]">
        <div className="p-4 border-b border-[#DFD9CE] bg-[#F4F0E8] space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[240px]">
              <Search className="w-4 h-4 text-[#78716C] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                data-global-search="true"
                value={plankQuery}
                onChange={(e) => setPlankQuery(e.target.value)}
                placeholder='Search platform planks (e.g. "property tax", voucher, ERCOT, election)...'
                className="w-full pl-9 pr-3 py-2 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded text-[#181715]"
              />
            </div>

            <select
              value={partyFilter}
              onChange={(e) => setPartyFilter(e.target.value as typeof partyFilter)}
              className="px-3 py-2 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded text-[#181715]"
            >
              <option value="">Both Parties</option>
              <option value="Democratic">Democratic</option>
              <option value="Republican">Republican</option>
            </select>

            <select
              value={domainFilter}
              onChange={(e) => setDomainFilter(e.target.value)}
              className="px-3 py-2 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded text-[#181715]"
            >
              <option value="">All Policy Domains</option>
              {domains.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>

          <SavedSearchesBar
            scope="platforms"
            currentQuery={plankQuery}
            currentFilters={{ party: partyFilter, domain: domainFilter }}
            onApply={(q, f) => {
              setPlankQuery(q);
              setPartyFilter((f.party as typeof partyFilter) ?? '');
              setDomainFilter(f.domain ?? '');
            }}
          />

          <div className="text-[11px] font-mono text-[#57534E] tabular-nums">
            {loadingPlanks ? 'Searching FTS5 plank index...' : `${planks.length} matching planks`}
          </div>
        </div>

        <div className="divide-y divide-[#DFD9CE] max-h-[42rem] overflow-y-auto">
          {planks.length === 0 && !loadingPlanks ? (
            <div className="p-6 text-xs text-[#78716C]">
              No platform planks matched your query or filters.
            </div>
          ) : (
            planks.map((pl) => (
              <div key={pl.id} className="p-4 space-y-1.5 hover:bg-[#FBF9F5]">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`font-semibold ${
                        pl.party === 'Democratic' ? 'text-[#1E3A5F]' : 'text-[#991B1B]'
                      }`}
                    >
                      {pl.party} {pl.year}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#181715] font-medium">{pl.plankNumber || pl.chapter}</span>
                    {pl.texasDomain && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#57534E]">{pl.texasDomain}</span>
                      </>
                    )}
                  </div>
                  <span className="text-[11px] text-[#78716C]">{pl.chapter}</span>
                </div>

                {pl.heading && (
                  <h3 className="text-sm font-display font-semibold text-[#181715]">
                    {pl.heading}
                  </h3>
                )}

                {pl.snippet ? (
                  <p
                    className="text-xs text-[#181715] leading-relaxed"
                    dangerouslySetInnerHTML={{ __html: pl.snippet }}
                  />
                ) : (
                  <p className="text-xs text-[#57534E] leading-relaxed whitespace-pre-wrap">
                    {pl.body}
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
