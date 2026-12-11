import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, BookmarkPlus, Check, X } from 'lucide-react';

export type SavedSearchScope =
  | 'legislation'
  | 'politicians'
  | 'network'
  | 'amendments'
  | 'statutes'
  | 'rules'
  | 'platforms'
  | 'hearings';

export interface SavedSearchItem {
  id: string;
  scope: SavedSearchScope;
  label: string;
  query: string;
  filters: Record<string, string>;
  createdAt: string;
}

interface SavedSearchesBarProps {
  scope: SavedSearchScope;
  currentQuery: string;
  currentFilters?: Record<string, string>;
  onApply: (query: string, filters: Record<string, string>) => void;
  className?: string;
}

function normalizeFilters(filters?: Record<string, string>): Record<string, string> {
  if (!filters) return {};
  const entries = Object.entries(filters)
    .filter(([, v]) => typeof v === 'string' && v.trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

export const SavedSearchesBar: React.FC<SavedSearchesBarProps> = ({
  scope,
  currentQuery,
  currentFilters,
  onApply,
  className = '',
}) => {
  const [items, setItems] = useState<SavedSearchItem[]>([]);
  const [isNaming, setIsNaming] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const cleanQuery = currentQuery.trim();
  const cleanFilters = useMemo(() => normalizeFilters(currentFilters), [currentFilters]);
  const cleanFiltersKey = useMemo(() => JSON.stringify(cleanFilters), [cleanFilters]);
  const hasActiveSearch = cleanQuery.length > 0 || Object.keys(cleanFilters).length > 0;

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/saved-searches?scope=${encodeURIComponent(scope)}`)
      .then((r) => (r.ok ? r.json() : { items: [] }))
      .then((data) => {
        if (!cancelled && Array.isArray(data.items)) {
          setItems(data.items as SavedSearchItem[]);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [scope]);

  useEffect(() => {
    if (isNaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isNaming]);

  const matchingSavedId = useMemo(() => {
    const found = items.find(
      (item) =>
        item.query === cleanQuery &&
        JSON.stringify(normalizeFilters(item.filters)) === cleanFiltersKey
    );
    return found?.id ?? '';
  }, [items, cleanQuery, cleanFiltersKey]);

  const handleOpenSave = () => {
    setError('');
    const fallback = cleanQuery || Object.values(cleanFilters).join(' · ');
    setLabelDraft(fallback.slice(0, 60));
    setIsNaming(true);
  };

  const handleConfirmSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasActiveSearch || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/saved-searches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          label: labelDraft.trim() || cleanQuery,
          query: cleanQuery,
          filters: cleanFilters,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not save search');
      }
      const saved = data.item as SavedSearchItem;
      setItems((prev) => [saved, ...prev.filter((x) => x.id !== saved.id)]);
      setIsNaming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const res = await fetch(`/api/saved-searches/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setItems((prev) => prev.filter((x) => x.id !== id));
      }
    } catch {
      // ignore transient delete errors
    }
  };

  if (items.length === 0 && !hasActiveSearch && !isNaming) {
    return null;
  }

  return (
    <div className={`flex flex-wrap items-center justify-between gap-2 text-xs ${className}`}>
      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[#78716C] mr-0.5 shrink-0">
          <Bookmark className="w-3 h-3" />
          Saved:
        </span>

        {items.length === 0 ? (
          <span className="text-[11px] text-[#78716C] italic">None yet</span>
        ) : (
          items.map((item) => {
            const isActive = item.id === matchingSavedId;
            const filterSummary = Object.entries(item.filters)
              .map(([k, v]) => `${k}: ${v}`)
              .join(', ');
            const tooltip = [item.query ? `Query: ${item.query}` : '', filterSummary]
              .filter(Boolean)
              .join(' · ');

            return (
              <span
                key={item.id}
                title={tooltip}
                className={`inline-flex items-center rounded border text-[11px] transition-colors ${
                  isActive
                    ? 'bg-[#181715] text-[#FBF9F5] border-[#181715]'
                    : 'bg-[#F4F0E8] text-[#181715] border-[#DFD9CE] hover:border-[#9A3412]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onApply(item.query, item.filters)}
                  className="px-2 py-0.5 cursor-pointer max-w-[190px] truncate"
                >
                  {item.label}
                </button>
                <button
                  type="button"
                  onClick={(e) => handleDelete(item.id, e)}
                  className={`pr-1.5 pl-0.5 py-0.5 cursor-pointer ${
                    isActive
                      ? 'text-[#D6D3D1] hover:text-[#FFFFFF]'
                      : 'text-[#78716C] hover:text-[#991B1B]'
                  }`}
                  aria-label={`Remove saved search ${item.label}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            );
          })
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {error && <span className="text-[11px] text-[#991B1B]">{error}</span>}
        {isNaming ? (
          <form onSubmit={handleConfirmSave} className="inline-flex items-center gap-1.5">
            <input
              ref={inputRef}
              type="text"
              value={labelDraft}
              onChange={(e) => setLabelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setIsNaming(false);
              }}
              placeholder="Label (optional)"
              className="px-2 py-0.5 text-xs border border-[#9A3412] bg-[#FFFFFF] text-[#181715] rounded w-40 focus:outline-none"
            />
            <button
              type="submit"
              disabled={saving}
              className="px-2 py-0.5 text-[11px] font-medium bg-[#9A3412] text-[#FBF9F5] rounded hover:bg-[#7C2D12] disabled:opacity-60 inline-flex items-center gap-1 cursor-pointer"
            >
              <Check className="w-3 h-3" />
              Save
            </button>
            <button
              type="button"
              onClick={() => setIsNaming(false)}
              className="p-0.5 text-[#78716C] hover:text-[#181715] cursor-pointer"
              aria-label="Cancel saving search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </form>
        ) : hasActiveSearch ? (
          <button
            type="button"
            onClick={handleOpenSave}
            className="px-2.5 py-1 text-[11px] font-medium border border-[#C5BDB0] bg-[#FFFFFF] text-[#181715] hover:border-[#9A3412] hover:text-[#9A3412] rounded inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <BookmarkPlus className="w-3.5 h-3.5" />
            {matchingSavedId ? 'Rename Saved' : 'Save Search'}
          </button>
        ) : null}
      </div>
    </div>
  );
};
