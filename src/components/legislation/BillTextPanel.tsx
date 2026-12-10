import React, { useEffect, useState } from 'react';
import { Download, Plus, RefreshCw } from 'lucide-react';
import type { BillDetail } from '../../types.ts';
import { RedlineDiffPane } from '../RedlineDiffPane.tsx';
import { CommitteeHearingsPanel } from './CommitteeHearingsPanel.tsx';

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

/**
 * Fallback formatter for plain text bills that haven't fetched TLO HTML yet:
 * highlights literal Texas Legislature bracketed deletions `[ ... ]`.
 */
function renderPlainTextWithBrackets(text: string): React.ReactNode {
  const parts = text.split(/(\[[^\]]+\])/g);
  return parts.map((part, idx) => {
    if (part.startsWith('[') && part.endsWith(']')) {
      return (
        <s
          key={idx}
          className="text-[#991B1B] bg-[#FEF2F2] line-through px-0.5 rounded-sm"
        >
          {part}
        </s>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

interface BillTextPanelProps {
  detail: BillDetail;
  resolvingHearings?: boolean;
  refreshingVideos?: boolean;
  onRefreshSessionVideos?: () => void;
  onRefreshDetail: () => void;
  onDataMutated: () => void;
}

export const BillTextPanel: React.FC<BillTextPanelProps> = ({
  detail,
  resolvingHearings = false,
  refreshingVideos = false,
  onRefreshSessionVideos,
  onRefreshDetail,
  onDataMutated,
}) => {
  const [selectedVersionId, setSelectedVersionId] = useState<string>('latest');
  const [fetchingRedline, setFetchingRedline] = useState(false);
  const [redlineError, setRedlineError] = useState('');
  const [showVersionDiff, setShowVersionDiff] = useState(false);

  const [showAmendForm, setShowAmendForm] = useState(false);
  const [amLabel, setAmLabel] = useState('');
  const [amNumber, setAmNumber] = useState('');
  const [amSponsor, setAmSponsor] = useState('');
  const [amDisposition, setAmDisposition] = useState('Adopted');
  const [amYea, setAmYea] = useState(0);
  const [amNay, setAmNay] = useState(0);
  const [amSummary, setAmSummary] = useState('');
  const [amFullText, setAmFullText] = useState('');
  const [savingAmend, setSavingAmend] = useState(false);

  useEffect(() => {
    setSelectedVersionId('latest');
    setRedlineError('');
    setShowVersionDiff(false);
    setShowAmendForm(false);
  }, [detail.id]);

  const activeAmendment =
    selectedVersionId === 'latest'
      ? null
      : detail.amendments.find((a) => a.id === selectedVersionId) ?? null;

  const displayedHtml = activeAmendment
    ? activeAmendment.fullTextHtml || ''
    : detail.fullTextHtml || '';
  const displayedPlain = activeAmendment ? activeAmendment.fullText : detail.fullText;

  const handleFetchRedline = async () => {
    setFetchingRedline(true);
    setRedlineError('');
    try {
      const res = await fetch(`/api/bills/${encodeURIComponent(detail.id)}/fetch-redline`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        setRedlineError(data.error || 'Could not fetch TLO redline HTML.');
      } else {
        onRefreshDetail();
      }
    } catch {
      setRedlineError('Network error while contacting TLO FTP.');
    } finally {
      setFetchingRedline(false);
    }
  };

  const handleArchiveAmendment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amLabel.trim() || !amFullText.trim()) return;
    setSavingAmend(true);
    try {
      const res = await fetch(`/api/bills/${encodeURIComponent(detail.id)}/amendments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          versionLabel: amLabel,
          amendmentNumber: amNumber || amLabel,
          sponsor: amSponsor || detail.primaryAuthor,
          disposition: amDisposition,
          yeaVotes: amYea,
          nayVotes: amNay,
          summary: amSummary || amLabel,
          fullText: amFullText,
        }),
      });
      if (res.ok) {
        setShowAmendForm(false);
        setAmLabel('');
        setAmNumber('');
        setAmSponsor('');
        setAmSummary('');
        setAmFullText('');
        onRefreshDetail();
        onDataMutated();
      }
    } finally {
      setSavingAmend(false);
    }
  };

  const hasRedlineHtml = Boolean(displayedHtml && displayedHtml.trim().length > 0);
  const summaryIsTloBoilerplate = detail.summary.trim().startsWith('TLO FTP Record');

  return (
    <div className="space-y-6">
      {/* Primary Section: Proposed Bill Text with TLO Redlines */}
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
              Proposed Bill Text
            </h3>
            {hasRedlineHtml ? (
              <span className="text-[11px] font-mono text-[#57534E] inline-flex items-center gap-2">
                <span className="text-[#14532D] bg-[#ECFDF5] underline px-1 rounded-sm">
                  Proposed addition
                </span>
                <span className="text-[#991B1B] bg-[#FEF2F2] line-through px-1 rounded-sm">
                  Proposed deletion
                </span>
              </span>
            ) : (
              <span className="text-[11px] font-mono text-[#78716C]">
                Plain text (brackets mark deletions; load TLO redline to show underlined additions)
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {detail.amendments.length > 0 && (
              <select
                value={selectedVersionId}
                onChange={(e) => setSelectedVersionId(e.target.value)}
                aria-label="Select bill version"
                className="px-2.5 py-1 text-xs font-mono bg-[#FFFFFF] border border-[#C5BDB0] rounded text-[#181715]"
              >
                <option value="latest">Latest Text ({detail.amendments[detail.amendments.length - 1]?.versionLabel || 'Current'})</option>
                {detail.amendments.map((am) => (
                  <option key={am.id} value={am.id}>
                    {am.versionLabel} ({am.filedDate})
                  </option>
                ))}
              </select>
            )}

            {!hasRedlineHtml && (
              <button
                type="button"
                onClick={handleFetchRedline}
                disabled={fetchingRedline}
                className="px-2.5 py-1 text-xs font-medium bg-[#9A3412] text-[#FBF9F5] rounded hover:bg-[#7C2D12] disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer"
              >
                {fetchingRedline ? (
                  <RefreshCw className="w-3 h-3 animate-spin" />
                ) : (
                  <Download className="w-3 h-3" />
                )}
                {fetchingRedline ? 'Loading TLO Redline...' : 'Load Official Redline'}
              </button>
            )}
          </div>
        </div>

        {redlineError && (
          <p className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 rounded">
            {redlineError}
          </p>
        )}

        {hasRedlineHtml ? (
          <div
            className="bill-redline p-4 bg-[#FBF9F5] border border-[#DFD9CE] text-xs font-mono text-[#181715] whitespace-pre-wrap leading-relaxed max-h-[30rem] overflow-y-auto"
            dangerouslySetInnerHTML={{ __html: displayedHtml }}
          />
        ) : (
          <pre className="p-4 bg-[#FBF9F5] border border-[#DFD9CE] text-xs font-mono text-[#181715] whitespace-pre-wrap leading-relaxed max-h-[30rem] overflow-y-auto">
            {renderPlainTextWithBrackets(displayedPlain)}
          </pre>
        )}
      </div>

      {/* Version Comparison & Amendment Archive */}
      <div className="border-t border-[#DFD9CE] pt-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            Bill Versions &amp; Amendments ({detail.amendments.length})
          </h3>
          <div className="flex items-center gap-2">
            {detail.amendments.length >= 2 && (
              <button
                type="button"
                onClick={() => setShowVersionDiff((v) => !v)}
                className="px-2.5 py-1 text-xs font-medium border border-[#C5BDB0] bg-[#FFFFFF] hover:border-[#9A3412] rounded cursor-pointer"
              >
                {showVersionDiff ? 'Hide Version Diff' : 'Compare Versions'}
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowAmendForm((v) => !v)}
              className="px-2.5 py-1 text-xs font-medium border border-[#C5BDB0] bg-[#FBF9F5] hover:border-[#9A3412] rounded inline-flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3 h-3" />
              Archive Amendment
            </button>
          </div>
        </div>

        {showAmendForm && (
          <form
            onSubmit={handleArchiveAmendment}
            className="p-4 bg-[#F4F0E8] border border-[#C5BDB0] space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                placeholder="Label (e.g. Floor Amend. #8)"
                value={amLabel}
                onChange={(e) => setAmLabel(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded"
                required
              />
              <input
                type="text"
                placeholder="Short # (e.g. FA #8)"
                value={amNumber}
                onChange={(e) => setAmNumber(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded font-mono"
              />
              <input
                type="text"
                placeholder="Sponsor (e.g. Bernal)"
                value={amSponsor}
                onChange={(e) => setAmSponsor(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded"
              />
            </div>
            <div className="grid grid-cols-3 gap-2">
              <select
                value={amDisposition}
                onChange={(e) => setAmDisposition(e.target.value)}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded"
              >
                <option value="Adopted">Adopted</option>
                <option value="Substituted">Substituted</option>
                <option value="Tabled">Tabled</option>
                <option value="Failed">Failed</option>
                <option value="Withdrawn">Withdrawn</option>
              </select>
              <input
                type="number"
                placeholder="Yeas"
                value={amYea}
                onChange={(e) => setAmYea(Number(e.target.value))}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded font-mono"
              />
              <input
                type="number"
                placeholder="Nays"
                value={amNay}
                onChange={(e) => setAmNay(Number(e.target.value))}
                className="px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded font-mono"
              />
            </div>
            <input
              type="text"
              placeholder="Amendment summary"
              value={amSummary}
              onChange={(e) => setAmSummary(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs bg-[#FFFFFF] border border-[#C5BDB0] rounded"
            />
            <textarea
              rows={3}
              placeholder="Full bill text of this version or amendment..."
              value={amFullText}
              onChange={(e) => setAmFullText(e.target.value)}
              className="w-full px-2.5 py-1.5 text-xs font-mono bg-[#FFFFFF] border border-[#C5BDB0] rounded"
              required
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAmendForm(false)}
                className="px-3 py-1.5 text-xs border border-[#C5BDB0] rounded cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingAmend}
                className="px-3 py-1.5 text-xs bg-[#9A3412] text-[#FBF9F5] rounded cursor-pointer"
              >
                {savingAmend ? 'Archiving...' : 'Save & Update FTS5'}
              </button>
            </div>
          </form>
        )}

        {showVersionDiff && detail.amendments.length >= 2 && (
          <RedlineDiffPane billId={detail.id} amendments={detail.amendments} />
        )}

        {detail.amendments.length > 0 && (
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE]">
            {detail.amendments.map((am) => (
              <div
                key={am.id}
                className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs bg-[#FBF9F5]"
              >
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <button
                    type="button"
                    onClick={() => setSelectedVersionId(am.id)}
                    className={`font-semibold cursor-pointer hover:underline ${
                      selectedVersionId === am.id ? 'text-[#9A3412]' : 'text-[#181715]'
                    }`}
                  >
                    {am.versionLabel}
                  </button>
                  <span className="text-[#78716C]">· {am.filedDate}</span>
                  <span className="text-[#57534E]">· {am.sponsor}</span>
                </div>
                <span
                  className={`font-mono font-medium ${
                    am.disposition === 'Adopted' || am.disposition === 'Enacted'
                      ? 'text-[#14532D]'
                      : am.disposition === 'Tabled' || am.disposition === 'Failed'
                        ? 'text-[#991B1B]'
                        : 'text-[#57534E]'
                  }`}
                >
                  {am.disposition}
                  {am.yeaVotes + am.nayVotes > 0 && ` · ${am.yeaVotes}-${am.nayVotes}`}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Structured LBB Fiscal Impact */}
      {detail.fiscalImpact?.status && (
        <div className="border-t border-[#DFD9CE] pt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
              LBB Fiscal Note Impact ({detail.fiscalImpact.status})
            </h3>
            {detail.fiscalImpact.versionLabel && (
              <span className="text-[11px] font-mono text-[#78716C]">
                Basis: {detail.fiscalImpact.versionLabel}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono tabular-nums">
            <div className="p-2.5 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">2-Year GR Impact</div>
              <div
                className={`text-sm font-semibold mt-0.5 ${
                  detail.fiscalImpact.biennialGrImpact != null && detail.fiscalImpact.biennialGrImpact < 0
                    ? 'text-[#991B1B]'
                    : detail.fiscalImpact.biennialGrImpact != null && detail.fiscalImpact.biennialGrImpact > 0
                      ? 'text-[#14532D]'
                      : 'text-[#181715]'
                }`}
              >
                {formatFiscalDollars(detail.fiscalImpact.biennialGrImpact)}
              </div>
            </div>
            <div className="p-2.5 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">5-Year GR Impact</div>
              <div className="text-sm font-semibold text-[#181715] mt-0.5">
                {formatFiscalDollars(detail.fiscalImpact.fiveYearGrImpact)}
              </div>
            </div>
            <div className="p-2.5 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">All Funds Impact</div>
              <div className="text-sm font-semibold text-[#181715] mt-0.5">
                {formatFiscalDollars(detail.fiscalImpact.fiveYearAllFundsImpact)}
              </div>
            </div>
            <div className="p-2.5 bg-[#FBF9F5] border border-[#DFD9CE]">
              <div className="text-[#78716C]">FTE Staffing Delta</div>
              <div className="text-sm font-semibold text-[#181715] mt-0.5">
                {detail.fiscalImpact.fteChange != null
                  ? `${detail.fiscalImpact.fteChange > 0 ? '+' : ''}${detail.fiscalImpact.fteChange.toFixed(1)} FTEs`
                  : '—'}
              </div>
            </div>
          </div>
          {detail.fiscalImpact.summary && (
            <p className="text-xs text-[#57534E] leading-relaxed">{detail.fiscalImpact.summary}</p>
          )}
          {detail.fiscalImpact.localGovImpact && (
            <p className="text-xs text-[#57534E] leading-relaxed">
              <span className="font-medium text-[#181715]">Local Government Impact:</span>{' '}
              {detail.fiscalImpact.localGovImpact}
            </p>
          )}
        </div>
      )}

      {/* Bill Analyses & LBB Fiscal Notes */}
      {detail.documents && detail.documents.length > 0 && (
        <div className="border-t border-[#DFD9CE] pt-4 space-y-2.5">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            Bill Analyses &amp; LBB Fiscal Notes ({detail.documents.length})
          </h3>
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE] bg-[#FBF9F5]">
            {detail.documents.map((doc) => (
              <div key={doc.id} className="p-3 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-[#181715]">{doc.title}</span>
                  <span className="font-mono text-[11px] text-[#78716C]">
                    {doc.docType === 'analysis' ? 'Analysis' : 'Fiscal Note'} · {doc.versionLabel}
                  </span>
                </div>
                <p className="text-xs text-[#57534E] leading-relaxed">{doc.summary}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Committee Hearings & Archived Video Recordings */}
      {((detail.hearingVideos && detail.hearingVideos.length > 0) || resolvingHearings) && (
        <div className="border-t border-[#DFD9CE] pt-4">
          <CommitteeHearingsPanel
            detail={detail}
            resolvingHearings={resolvingHearings}
            refreshingVideos={refreshingVideos}
            onRefreshSessionVideos={onRefreshSessionVideos}
            onRefreshDetail={onRefreshDetail}
          />
        </div>
      )}

      {/* Metadata: Statutes, Subjects, Committees & Co-Authors */}
      <div className="border-t border-[#DFD9CE] pt-4 space-y-3 text-xs">
        {!summaryIsTloBoilerplate && detail.summary && (
          <p className="text-sm text-[#181715] leading-relaxed">{detail.summary}</p>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-2">
            <div>
              <span className="font-medium text-[#57534E]">Texas Codes Referenced: </span>
              <span className="font-mono text-[#181715]">
                {detail.statuteCodes.length ? detail.statuteCodes.join(' · ') : 'General / Uncodified'}
              </span>
            </div>
            <div>
              <span className="font-medium text-[#57534E]">TLO Subjects: </span>
              <span className="text-[#181715]">
                {detail.subjects.length ? detail.subjects.join(' · ') : 'Uncategorized'}
              </span>
            </div>
          </div>

          <div className="space-y-2">
            <div>
              <span className="font-medium text-[#57534E]">Committee Referrals: </span>
              {detail.committees.length === 0 ? (
                <span className="text-[#78716C]">None recorded yet</span>
              ) : (
                <span className="font-mono text-[#181715]">
                  {detail.committees
                    .map(
                      (c) =>
                        `${c.chamber} ${c.name} (${c.status}${
                          c.ayeVotes + c.nayVotes > 0 ? `, ${c.ayeVotes}-${c.nayVotes}` : ''
                        })`
                    )
                    .join(' · ')}
                </span>
              )}
            </div>
            <div>
              <span className="font-medium text-[#57534E]">Co-Authors &amp; Co-Sponsors: </span>
              <span className="text-[#181715]">
                {[...detail.coauthors, ...detail.cosponsors].join(' · ') || 'None recorded'}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
