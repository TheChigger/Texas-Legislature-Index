import React from 'react';
import { ArrowUpRight, Trash2 } from 'lucide-react';
import type { BillDetail } from '../../types.ts';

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

interface RelatedBillsPanelProps {
  detail: BillDetail;
  onSelectBill: (billId: string) => void;
  onOpenRule: (ruleId: string) => void;
  onDeleteLink: (linkId: string) => void;
}

export const RelatedBillsPanel: React.FC<RelatedBillsPanelProps> = ({
  detail,
  onSelectBill,
  onOpenRule,
  onDeleteLink,
}) => {
  const companionLinks = detail.links.filter((l) => l.linkType === 'Companion');

  return (
    <div className="space-y-6">
      {/* TLO Official Companion Bills */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            TLO Companion Bills ({companionLinks.length})
          </h3>
          <span className="text-[11px] font-mono text-[#78716C]">
            Imported from official TLO &lt;companions&gt; XML
          </span>
        </div>

        {companionLinks.length === 0 ? (
          <p className="text-xs text-[#78716C] p-3.5 border border-[#DFD9CE] bg-[#FBF9F5]">
            No official companion bill recorded in TLO metadata for {detail.session} {detail.billNumber}.
          </p>
        ) : (
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE]">
            {companionLinks.map((lnk) => (
              <div key={lnk.id} className="p-3.5 flex items-start justify-between gap-3 bg-[#FFFFFF]">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                    <span className="font-semibold text-[#9A3412]">Companion</span>
                    <span aria-hidden="true">·</span>
                    <button
                      type="button"
                      onClick={() => onSelectBill(lnk.targetBillId)}
                      className="font-semibold text-[#1E3A5F] hover:underline cursor-pointer"
                    >
                      {lnk.targetSession} {lnk.targetBillNumber}
                    </button>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#57534E]">{lnk.targetStage}</span>
                  </div>
                  <p className="text-xs text-[#181715] mt-1">{lnk.targetTitle}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onDeleteLink(lnk.id)}
                  className="p-1.5 text-[#78716C] hover:text-[#991B1B] cursor-pointer shrink-0"
                  aria-label="Remove companion link"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Weighted Cross-Bill Matches */}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
          <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
            Similar &amp; Related Bills Across Sessions ({detail.keywordOverlaps.length})
          </h3>
          <span className="text-[11px] font-mono text-[#78716C]">
            Weighted by shared statute sections, copied clauses, phrases &amp; author
          </span>
        </div>

        {detail.keywordOverlaps.length === 0 ? (
          <p className="text-xs text-[#78716C] p-3.5 border border-[#DFD9CE] bg-[#FBF9F5]">
            No high-confidence related bills matched shared statute sections, phrases, or clauses.
          </p>
        ) : (
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE]">
            {detail.keywordOverlaps.map((ov) => (
              <div
                key={ov.billId}
                className="p-3.5 flex items-start justify-between gap-3 bg-[#FFFFFF] hover:bg-[#FBF9F5] transition-colors"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                    <button
                      type="button"
                      onClick={() => onSelectBill(ov.billId)}
                      className="font-semibold text-[#181715] hover:text-[#9A3412] hover:underline cursor-pointer"
                    >
                      {ov.session} {ov.billNumber}
                    </button>
                    {ov.primaryAuthor && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#1E3A5F]">{ov.primaryAuthor}</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="text-[#57534E]">{ov.stage}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#14532D] font-medium tabular-nums">
                      Score {ov.weightedScore ?? ov.overlapScore}
                    </span>
                  </div>
                  <p className="text-xs text-[#181715]">{ov.title}</p>
                  {ov.matchReasons && ov.matchReasons.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {ov.matchReasons.map((reason, idx) => (
                        <span
                          key={idx}
                          className="text-[11px] font-mono px-1.5 py-0.5 bg-[#F4F0E8] border border-[#DFD9CE] text-[#57534E] rounded-sm"
                        >
                          {reason}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onSelectBill(ov.billId)}
                  className="p-1.5 text-[#78716C] hover:text-[#9A3412] cursor-pointer shrink-0"
                  aria-label={`Open ${ov.session} ${ov.billNumber}`}
                >
                  <ArrowUpRight className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Linked Texas Register Agency Rules */}
      {detail.relatedRules && detail.relatedRules.length > 0 && (
        <div className="border-t border-[#DFD9CE] pt-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-condensed uppercase tracking-wider text-[#57534E]">
              Linked Texas Register Agency Rules ({detail.relatedRules.length})
            </h3>
            <span className="text-[11px] font-mono text-[#78716C]">
              Matched via bill citations &amp; statutory authority
            </span>
          </div>
          <div className="divide-y divide-[#DFD9CE] border border-[#DFD9CE] bg-[#FBF9F5]">
            {detail.relatedRules.map((rr) => (
              <button
                key={rr.ruleId}
                type="button"
                onClick={() => onOpenRule(rr.ruleId)}
                className="w-full p-3.5 text-left hover:bg-[#F4F0E8] transition-colors cursor-pointer flex items-start justify-between gap-3"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
                    <span className="font-semibold text-[#9A3412]">{rr.actionType}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-[#181715]">{rr.tacCitation}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#57534E]">{rr.issueDate}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[#1E3A5F]">{rr.linkBasis}</span>
                  </div>
                  <div className="text-xs font-medium text-[#181715]">
                    {rr.agencyName} — {rr.title}
                  </div>
                  {rr.fiscalImpactAmount !== null && (
                    <div className="text-[11px] font-mono text-[#57534E]">
                      Rule Fiscal Estimate: {formatFiscalDollars(rr.fiscalImpactAmount)}
                    </div>
                  )}
                </div>
                <ArrowUpRight className="w-4 h-4 text-[#78716C] shrink-0 mt-0.5" />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
