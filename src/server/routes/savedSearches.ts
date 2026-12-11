import crypto from 'crypto';
import { Router } from 'express';
import { db } from '../db.ts';

export const savedSearchesRouter = Router();

const ALLOWED_SCOPES = new Set([
  'legislation',
  'politicians',
  'network',
  'amendments',
  'statutes',
  'rules',
  'platforms',
  'hearings',
]);

interface SavedSearchRow {
  id: string;
  scope: string;
  label: string;
  query: string;
  filters_json: string;
  created_at: string;
}

function mapSavedSearch(r: SavedSearchRow) {
  let filters: Record<string, string> = {};
  try {
    const parsed = JSON.parse(r.filters_json || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      filters = Object.fromEntries(
        Object.entries(parsed).filter(([, v]) => typeof v === 'string' && v.trim() !== '')
      ) as Record<string, string>;
    }
  } catch {
    filters = {};
  }
  return {
    id: r.id,
    scope: r.scope,
    label: r.label,
    query: r.query,
    filters,
    createdAt: r.created_at,
  };
}

savedSearchesRouter.get('/saved-searches', (req, res) => {
  const scope = String(req.query.scope ?? '').trim();
  const rows = scope
    ? (db
        .prepare(`SELECT * FROM saved_searches WHERE scope = ? ORDER BY created_at DESC`)
        .all(scope) as SavedSearchRow[])
    : (db
        .prepare(`SELECT * FROM saved_searches ORDER BY scope ASC, created_at DESC`)
        .all() as SavedSearchRow[]);
  res.json({ items: rows.map(mapSavedSearch) });
});

savedSearchesRouter.post('/saved-searches', (req, res) => {
  const rawScope = String(req.body?.scope ?? '').trim();
  const rawQuery = String(req.body?.query ?? '').trim();
  const rawLabel = String(req.body?.label ?? '').trim();
  const rawFilters = req.body?.filters;

  if (!ALLOWED_SCOPES.has(rawScope)) {
    return res.status(400).json({ error: 'Invalid saved search scope.' });
  }

  const cleanFilters: Record<string, string> = {};
  if (rawFilters && typeof rawFilters === 'object' && !Array.isArray(rawFilters)) {
    for (const [k, v] of Object.entries(rawFilters)) {
      if (typeof v === 'string' && v.trim() !== '') {
        cleanFilters[k] = v.trim();
      }
    }
  }

  if (!rawQuery && Object.keys(cleanFilters).length === 0) {
    return res.status(400).json({ error: 'Enter a search term or filter before saving.' });
  }

  const filterLabelFallback = Object.values(cleanFilters).join(' · ');
  const label = (rawLabel || rawQuery || filterLabelFallback).slice(0, 80);
  const filtersJson = JSON.stringify(cleanFilters);
  const now = new Date().toISOString();

  // Avoid duplicate entries for the exact same scope + query + filters
  const existing = db
    .prepare(
      `SELECT * FROM saved_searches WHERE scope = ? AND query = ? AND filters_json = ? LIMIT 1`
    )
    .get(rawScope, rawQuery, filtersJson) as SavedSearchRow | undefined;

  if (existing) {
    db.prepare(`UPDATE saved_searches SET label = ?, created_at = ? WHERE id = ?`).run(
      label,
      now,
      existing.id
    );
    const updated = db
      .prepare(`SELECT * FROM saved_searches WHERE id = ?`)
      .get(existing.id) as SavedSearchRow;
    return res.json({ item: mapSavedSearch(updated) });
  }

  const id = `ss-${rawScope}-${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(
    `INSERT INTO saved_searches (id, scope, label, query, filters_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(id, rawScope, label, rawQuery, filtersJson, now);

  const created = db
    .prepare(`SELECT * FROM saved_searches WHERE id = ?`)
    .get(id) as SavedSearchRow;
  res.status(201).json({ item: mapSavedSearch(created) });
});

savedSearchesRouter.delete('/saved-searches/:id', (req, res) => {
  const info = db.prepare(`DELETE FROM saved_searches WHERE id = ?`).run(req.params.id);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'Saved search not found.' });
  }
  res.json({ deleted: true });
});
