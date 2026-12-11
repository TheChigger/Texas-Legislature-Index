import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { sanitizeStoredPlainText } from './textClean.ts';
import type { InfluenceBreakdown } from '../types.ts';

const configuredDbPath = (process.env.CAPITOL_DB_PATH || '').trim();
const configuredDataDir = (process.env.CAPITOL_DATA_DIR || '').trim();

export const DATA_DIR = configuredDbPath
  ? path.dirname(path.resolve(configuredDbPath))
  : configuredDataDir
    ? path.resolve(configuredDataDir)
    : path.resolve(process.cwd(), 'data');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const DB_PATH = configuredDbPath
  ? path.resolve(configuredDbPath)
  : path.join(DATA_DIR, 'capitol_ledger.db');

export const dbExistedBeforeOpen = fs.existsSync(DB_PATH);
export const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('busy_timeout = 5000');
db.pragma('wal_autocheckpoint = 100');
db.pragma('cache_size = -65536');
db.pragma('temp_store = MEMORY');
db.pragma('mmap_size = 268435456');
db.pragma('foreign_keys = ON');

export function initSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      years TEXT NOT NULL,
      synced_at TEXT,
      bill_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bills (
      id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      bill_number TEXT NOT NULL,
      chamber TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      statute_codes TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      stage TEXT NOT NULL,
      primary_author TEXT NOT NULL,
      coauthors_json TEXT NOT NULL DEFAULT '[]',
      sponsors_json TEXT NOT NULL DEFAULT '[]',
      cosponsors_json TEXT NOT NULL DEFAULT '[]',
      committees_json TEXT NOT NULL DEFAULT '[]',
      subjects_json TEXT NOT NULL DEFAULT '[]',
      last_action TEXT NOT NULL DEFAULT '',
      last_action_date TEXT NOT NULL DEFAULT '',
      filed_date TEXT NOT NULL DEFAULT '',
      influence_score REAL NOT NULL DEFAULT 0,
      influence_breakdown_json TEXT NOT NULL DEFAULT '{}',
      momentum_label TEXT NOT NULL DEFAULT 'Active',
      bipartisan_index REAL NOT NULL DEFAULT 0,
      amendment_count INTEGER NOT NULL DEFAULT 0,
      action_count INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'Seeded TLO Record',
      full_text TEXT NOT NULL DEFAULT ''
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS bills_fts USING fts5(
      bill_id UNINDEXED,
      session,
      bill_number,
      title,
      summary,
      subjects,
      statute_codes,
      primary_author,
      full_text,
      tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS amendments (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      version_code TEXT NOT NULL,
      version_label TEXT NOT NULL,
      amendment_number TEXT NOT NULL,
      sponsor TEXT NOT NULL,
      filed_date TEXT NOT NULL,
      disposition TEXT NOT NULL,
      yea_votes INTEGER NOT NULL DEFAULT 0,
      nay_votes INTEGER NOT NULL DEFAULT 0,
      pnv_votes INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      full_text TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 1
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS amendments_fts USING fts5(
      amendment_id UNINDEXED,
      bill_id UNINDEXED,
      version_label,
      sponsor,
      summary,
      full_text,
      tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS bill_actions (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      action_date TEXT NOT NULL,
      action_number TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bill_links (
      id TEXT PRIMARY KEY,
      source_bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      target_bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      link_type TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS politicians (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      short_name TEXT NOT NULL,
      chamber TEXT NOT NULL,
      district TEXT NOT NULL,
      party TEXT NOT NULL,
      tenure_years INTEGER NOT NULL DEFAULT 2,
      leadership_role TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '',
      total_raised INTEGER NOT NULL DEFAULT 0,
      bills_authored INTEGER NOT NULL DEFAULT 0,
      bills_passed INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS committees (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      chamber TEXT NOT NULL,
      session TEXT NOT NULL,
      chair_id TEXT,
      vice_chair_id TEXT,
      jurisdiction TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS committee_memberships (
      id TEXT PRIMARY KEY,
      committee_id TEXT NOT NULL REFERENCES committees(id) ON DELETE CASCADE,
      politician_id TEXT NOT NULL REFERENCES politicians(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      session TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS votes (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      amendment_id TEXT,
      politician_id TEXT NOT NULL REFERENCES politicians(id) ON DELETE CASCADE,
      vote_cast TEXT NOT NULL,
      vote_date TEXT NOT NULL,
      motion TEXT NOT NULL,
      party_line INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS donors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      sector TEXT NOT NULL,
      pac_id TEXT NOT NULL,
      city TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contributions (
      id TEXT PRIMARY KEY,
      donor_id TEXT NOT NULL REFERENCES donors(id) ON DELETE CASCADE,
      politician_id TEXT NOT NULL REFERENCES politicians(id) ON DELETE CASCADE,
      cycle TEXT NOT NULL,
      amount INTEGER NOT NULL,
      filing_date TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      query TEXT NOT NULL,
      session TEXT NOT NULL DEFAULT '',
      chamber TEXT NOT NULL DEFAULT '',
      committee TEXT NOT NULL DEFAULT '',
      politician TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_events (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      amendment_id TEXT,
      match_type TEXT NOT NULL,
      snippet TEXT NOT NULL,
      triggered_at TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_unique
      ON alert_events(rule_id, bill_id, COALESCE(amendment_id, ''));

    CREATE TABLE IF NOT EXISTS witness_registrations (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      chamber TEXT NOT NULL,
      committee_name TEXT NOT NULL,
      hearing_date TEXT NOT NULL DEFAULT '',
      witness_name TEXT NOT NULL,
      affiliation TEXT NOT NULL DEFAULT 'Self',
      is_citizen_self INTEGER NOT NULL DEFAULT 1,
      position TEXT NOT NULL,
      testified INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'TLO Witness List'
    );

    CREATE TABLE IF NOT EXISTS constituent_communications (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      politician_id TEXT REFERENCES politicians(id) ON DELETE SET NULL,
      committee_name TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL,
      stance TEXT NOT NULL,
      volume_count INTEGER NOT NULL DEFAULT 1,
      summary TEXT NOT NULL,
      topic_keywords TEXT NOT NULL DEFAULT '',
      logged_date TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS statutes_codes (
      code TEXT PRIMARY KEY,
      zip_code TEXT NOT NULL,
      code_id INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      chapter_count INTEGER NOT NULL DEFAULT 0,
      section_count INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT
    );

    CREATE TABLE IF NOT EXISTS statute_sections (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      code_name TEXT NOT NULL,
      chapter TEXT NOT NULL,
      chapter_title TEXT NOT NULL DEFAULT '',
      section_number TEXT NOT NULL,
      section_title TEXT NOT NULL,
      full_text TEXT NOT NULL,
      acts_history TEXT NOT NULL DEFAULT '',
      sessions_amended_json TEXT NOT NULL DEFAULT '[]',
      last_amended_session TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'TLO FTP /pub/statutes'
    );

    CREATE INDEX IF NOT EXISTS idx_statute_code_sec ON statute_sections(code, section_number);

    CREATE VIRTUAL TABLE IF NOT EXISTS statutes_fts USING fts5(
      code,
      code_name,
      chapter,
      section_number,
      section_title,
      full_text,
      acts_history,
      content='statute_sections',
      content_rowid='rowid',
      tokenize='porter unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS statute_sections_ai AFTER INSERT ON statute_sections BEGIN
      INSERT INTO statutes_fts(rowid, code, code_name, chapter, section_number, section_title, full_text, acts_history)
      VALUES (new.rowid, new.code, new.code_name, new.chapter, new.section_number, new.section_title, new.full_text, new.acts_history);
    END;

    CREATE TRIGGER IF NOT EXISTS statute_sections_ad AFTER DELETE ON statute_sections BEGIN
      INSERT INTO statutes_fts(statutes_fts, rowid, code, code_name, chapter, section_number, section_title, full_text, acts_history)
      VALUES ('delete', old.rowid, old.code, old.code_name, old.chapter, old.section_number, old.section_title, old.full_text, old.acts_history);
    END;

    CREATE TRIGGER IF NOT EXISTS statute_sections_au AFTER UPDATE ON statute_sections BEGIN
      INSERT INTO statutes_fts(statutes_fts, rowid, code, code_name, chapter, section_number, section_title, full_text, acts_history)
      VALUES ('delete', old.rowid, old.code, old.code_name, old.chapter, old.section_number, old.section_title, old.full_text, old.acts_history);
      INSERT INTO statutes_fts(rowid, code, code_name, chapter, section_number, section_title, full_text, acts_history)
      VALUES (new.rowid, new.code, new.code_name, new.chapter, new.section_number, new.section_title, new.full_text, new.acts_history);
    END;

    CREATE TABLE IF NOT EXISTS statute_snapshots (
      id TEXT PRIMARY KEY,
      section_id TEXT NOT NULL,
      code TEXT NOT NULL,
      section_number TEXT NOT NULL,
      snapshot_date TEXT NOT NULL,
      header_text TEXT NOT NULL DEFAULT '',
      full_text TEXT NOT NULL,
      acts_history TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'tcss.legis.texas.gov',
      fetched_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_statute_snap_sec ON statute_snapshots(section_id, snapshot_date);

    CREATE TABLE IF NOT EXISTS bill_documents (
      id TEXT PRIMARY KEY,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      doc_type TEXT NOT NULL,
      version_code TEXT NOT NULL,
      version_label TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      full_text TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_bill_docs_bill ON bill_documents(bill_id);

    CREATE TABLE IF NOT EXISTS bill_ai_briefs (
      bill_id TEXT PRIMARY KEY,
      brief TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS research_history (
      id TEXT PRIMARY KEY,
      question TEXT NOT NULL,
      session_scope TEXT NOT NULL DEFAULT '',
      answer TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'llm_agent',
      warning TEXT NOT NULL DEFAULT '',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      cited_bills_json TEXT NOT NULL DEFAULT '[]',
      cited_politicians_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agency_rules (
      id TEXT PRIMARY KEY,
      issue_date TEXT NOT NULL,
      volume INTEGER NOT NULL DEFAULT 0,
      issue_number INTEGER NOT NULL DEFAULT 0,
      page_range TEXT NOT NULL DEFAULT '',
      action_type TEXT NOT NULL DEFAULT 'Proposed',
      agency_name TEXT NOT NULL,
      tac_title TEXT NOT NULL DEFAULT '',
      tac_citation TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      statutory_authority TEXT NOT NULL DEFAULT '',
      fiscal_note_text TEXT NOT NULL DEFAULT '',
      fiscal_impact_amount REAL,
      government_growth_note TEXT NOT NULL DEFAULT '',
      cited_bills_json TEXT NOT NULL DEFAULT '[]',
      statute_codes_json TEXT NOT NULL DEFAULT '[]',
      source_url TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'Texas Register',
      full_text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agency_rules_date ON agency_rules(issue_date DESC);
    CREATE INDEX IF NOT EXISTS idx_agency_rules_agency ON agency_rules(agency_name);
    CREATE INDEX IF NOT EXISTS idx_agency_rules_action ON agency_rules(action_type);

    CREATE TABLE IF NOT EXISTS rule_bill_links (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL REFERENCES agency_rules(id) ON DELETE CASCADE,
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      link_basis TEXT NOT NULL,
      matched_ref TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_rule_bill_unique
      ON rule_bill_links(rule_id, bill_id);
    CREATE INDEX IF NOT EXISTS idx_rule_bill_by_bill ON rule_bill_links(bill_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS rules_fts USING fts5(
      rule_id UNINDEXED,
      agency_name,
      tac_citation,
      title,
      summary,
      statutory_authority,
      fiscal_note_text,
      full_text,
      tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS texreg_sync_jobs (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      from_date TEXT NOT NULL DEFAULT '',
      max_issues INTEGER NOT NULL DEFAULT 8,
      issues_discovered INTEGER NOT NULL DEFAULT 0,
      issues_processed INTEGER NOT NULL DEFAULT 0,
      rules_upserted INTEGER NOT NULL DEFAULT 0,
      bill_links_created INTEGER NOT NULL DEFAULT 0,
      current_issue TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS party_platforms (
      id TEXT PRIMARY KEY,
      party TEXT NOT NULL,
      year INTEGER NOT NULL,
      title TEXT NOT NULL,
      source_url TEXT NOT NULL DEFAULT '',
      page_count INTEGER NOT NULL DEFAULT 0,
      word_count INTEGER NOT NULL DEFAULT 0,
      plank_count INTEGER NOT NULL DEFAULT 0,
      rile_score REAL NOT NULL DEFAULT 0,
      rile_logit REAL NOT NULL DEFAULT 0,
      rile_right_count INTEGER NOT NULL DEFAULT 0,
      rile_left_count INTEGER NOT NULL DEFAULT 0,
      rile_neutral_count INTEGER NOT NULL DEFAULT 0,
      rile_breakdown_json TEXT NOT NULL DEFAULT '[]',
      domain_salience_json TEXT NOT NULL DEFAULT '[]',
      top_terms_json TEXT NOT NULL DEFAULT '[]',
      full_text TEXT NOT NULL DEFAULT '',
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS platform_planks (
      id TEXT PRIMARY KEY,
      platform_id TEXT NOT NULL REFERENCES party_platforms(id) ON DELETE CASCADE,
      party TEXT NOT NULL,
      year INTEGER NOT NULL,
      chapter TEXT NOT NULL DEFAULT '',
      plank_number TEXT NOT NULL DEFAULT '',
      heading TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      word_count INTEGER NOT NULL DEFAULT 0,
      rile_code TEXT NOT NULL DEFAULT '',
      rile_label TEXT NOT NULL DEFAULT '',
      rile_direction TEXT NOT NULL DEFAULT 'Neutral',
      texas_domain TEXT NOT NULL DEFAULT 'General Governance',
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_planks_platform ON platform_planks(platform_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_planks_domain ON platform_planks(texas_domain);
    CREATE INDEX IF NOT EXISTS idx_planks_rile ON platform_planks(rile_code);

    CREATE VIRTUAL TABLE IF NOT EXISTS planks_fts USING fts5(
      plank_id UNINDEXED,
      platform_id UNINDEXED,
      party,
      chapter,
      heading,
      body,
      texas_domain,
      tokenize = 'porter unicode61'
    );

    CREATE TABLE IF NOT EXISTS wordscores_vocab (
      term TEXT PRIMARY KEY,
      dem_count INTEGER NOT NULL DEFAULT 0,
      rep_count INTEGER NOT NULL DEFAULT 0,
      dem_rel_freq REAL NOT NULL DEFAULT 0,
      rep_rel_freq REAL NOT NULL DEFAULT 0,
      word_score REAL NOT NULL DEFAULT 0,
      total_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_wordscores_score ON wordscores_vocab(word_score);

    CREATE TABLE IF NOT EXISTS entity_scaling_scores (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      raw_wordscore REAL NOT NULL DEFAULT 0,
      transformed_wordscore REAL NOT NULL DEFAULT 0,
      standard_error REAL NOT NULL DEFAULT 0,
      matched_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      overlap_pct REAL NOT NULL DEFAULT 0,
      confidence_tier TEXT NOT NULL DEFAULT 'Low',
      top_dem_terms_json TEXT NOT NULL DEFAULT '[]',
      top_rep_terms_json TEXT NOT NULL DEFAULT '[]',
      matched_planks_json TEXT NOT NULL DEFAULT '[]',
      computed_at TEXT NOT NULL,
      PRIMARY KEY (entity_type, entity_id)
    );

    CREATE INDEX IF NOT EXISTS idx_entity_scaling_type ON entity_scaling_scores(entity_type, transformed_wordscore);

    -- Normalized FK join tables for bill relationships (Issue #2)
    CREATE TABLE IF NOT EXISTS bill_sponsorships (
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      politician_id TEXT NOT NULL REFERENCES politicians(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK(role IN ('primary_author', 'coauthor', 'sponsor', 'cosponsor')),
      PRIMARY KEY (bill_id, politician_id, role)
    );
    CREATE INDEX IF NOT EXISTS idx_bill_sponsorships_pol ON bill_sponsorships(politician_id, role, bill_id);
    CREATE INDEX IF NOT EXISTS idx_bill_sponsorships_bill ON bill_sponsorships(bill_id);

    CREATE TABLE IF NOT EXISTS bill_committees (
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      committee_name TEXT NOT NULL,
      chamber TEXT NOT NULL,
      committee_id TEXT REFERENCES committees(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      aye_votes INTEGER NOT NULL DEFAULT 0,
      nay_votes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bill_id, committee_name, chamber)
    );
    CREATE INDEX IF NOT EXISTS idx_bill_committees_name ON bill_committees(committee_name, chamber, bill_id);
    CREATE INDEX IF NOT EXISTS idx_bill_committees_id ON bill_committees(committee_id);

    CREATE TABLE IF NOT EXISTS bill_subjects (
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      subject TEXT NOT NULL,
      PRIMARY KEY (bill_id, subject)
    );
    CREATE INDEX IF NOT EXISTS idx_bill_subjects_subject ON bill_subjects(subject, bill_id);

    CREATE TABLE IF NOT EXISTS bill_statute_refs (
      bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      code TEXT NOT NULL,
      PRIMARY KEY (bill_id, code)
    );
    CREATE INDEX IF NOT EXISTS idx_bill_statute_refs_code ON bill_statute_refs(code, bill_id);

    -- Persistent TLO sync & redline backfill job history (Issue #10)
    CREATE TABLE IF NOT EXISTS tlo_sync_jobs (
      id TEXT PRIMARY KEY,
      job_type TEXT NOT NULL DEFAULT 'ftp_sync',
      session TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'full',
      status TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT '',
      started_at TEXT NOT NULL,
      finished_at TEXT,
      total_count INTEGER NOT NULL DEFAULT 0,
      processed_count INTEGER NOT NULL DEFAULT 0,
      ingested_count INTEGER NOT NULL DEFAULT 0,
      skipped_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      details_json TEXT NOT NULL DEFAULT '{}',
      recent_errors_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_tlo_sync_jobs_started ON tlo_sync_jobs(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tlo_sync_jobs_type ON tlo_sync_jobs(job_type, started_at DESC);

    -- Per-page user-saved search terms & filter presets
    CREATE TABLE IF NOT EXISTS saved_searches (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      label TEXT NOT NULL,
      query TEXT NOT NULL,
      filters_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_saved_searches_scope ON saved_searches(scope, created_at DESC);

    -- Archived Texas House & Senate committee hearing recordings + cached bill-mention timestamps
    CREATE TABLE IF NOT EXISTS committee_videos (
      id TEXT PRIMARY KEY,
      session TEXT NOT NULL DEFAULT '',
      legislature_num INTEGER NOT NULL,
      chamber TEXT NOT NULL,
      committee_name TEXT NOT NULL,
      normalized_committee TEXT NOT NULL,
      hearing_date TEXT NOT NULL,
      start_time TEXT NOT NULL DEFAULT '',
      part_label TEXT NOT NULL DEFAULT '',
      duration TEXT NOT NULL DEFAULT '',
      room TEXT NOT NULL DEFAULT '',
      is_audio_only INTEGER NOT NULL DEFAULT 0,
      has_captions INTEGER NOT NULL DEFAULT 0,
      captions_source TEXT,
      video_url TEXT NOT NULL,
      stream_url TEXT NOT NULL DEFAULT '',
      captions_indexed_at TEXT,
      synced_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_committee_videos_lookup
      ON committee_videos(chamber, hearing_date, normalized_committee);
    CREATE INDEX IF NOT EXISTS idx_committee_videos_leg
      ON committee_videos(legislature_num, chamber, session);

    CREATE TABLE IF NOT EXISTS committee_video_mentions (
      video_id TEXT NOT NULL REFERENCES committee_videos(id) ON DELETE CASCADE,
      bill_number TEXT NOT NULL,
      first_timestamp_sec INTEGER NOT NULL DEFAULT 0,
      mention_count INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (video_id, bill_number)
    );

    CREATE INDEX IF NOT EXISTS idx_video_mentions_bill
      ON committee_video_mentions(bill_number);

    CREATE TABLE IF NOT EXISTS video_sync_state (
      sync_key TEXT PRIMARY KEY,
      legislature_num INTEGER NOT NULL,
      session TEXT NOT NULL DEFAULT '',
      chamber TEXT NOT NULL,
      video_count INTEGER NOT NULL DEFAULT 0,
      synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS committee_video_transcripts (
      video_id TEXT PRIMARY KEY REFERENCES committee_videos(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'en',
      cue_count INTEGER NOT NULL DEFAULT 0,
      full_text TEXT NOT NULL DEFAULT '',
      cues_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS hearing_transcripts_fts USING fts5(
      video_id UNINDEXED,
      chamber,
      committee_name,
      hearing_date,
      session,
      bill_numbers,
      full_text,
      tokenize = 'porter unicode61'
    );
  `);

  // Mark any previously interrupted in-flight TLO jobs cleanly on startup
  db.prepare(
    `UPDATE tlo_sync_jobs
     SET status = 'interrupted',
         phase = CASE WHEN phase != '' THEN phase || ' (interrupted by server restart)' ELSE 'Interrupted by server restart' END,
         finished_at = COALESCE(finished_at, ?)
     WHERE status IN ('discovering', 'syncing', 'running')`
  ).run(new Date().toISOString());

  // Safe idempotent column migrations for LBB structured fiscal impact on bills
  const billCols = new Set(
    (db.prepare(`PRAGMA table_info(bills)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  const fiscalMigrations: Array<[string, string]> = [
    ['fiscal_status', `TEXT NOT NULL DEFAULT ''`],
    ['biennial_gr_impact', `REAL`],
    ['five_year_gr_impact', `REAL`],
    ['five_year_all_funds_impact', `REAL`],
    ['fte_change', `REAL`],
    ['local_gov_impact', `TEXT NOT NULL DEFAULT ''`],
    ['fiscal_note_version', `TEXT NOT NULL DEFAULT ''`],
    ['fiscal_summary', `TEXT NOT NULL DEFAULT ''`],
    ['full_text_html', `TEXT NOT NULL DEFAULT ''`],
  ];
  for (const [col, def] of fiscalMigrations) {
    if (!billCols.has(col)) {
      db.exec(`ALTER TABLE bills ADD COLUMN ${col} ${def}`);
    }
  }

  const amendCols = new Set(
    (db.prepare(`PRAGMA table_info(amendments)`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!amendCols.has('full_text_html')) {
    db.exec(`ALTER TABLE amendments ADD COLUMN full_text_html TEXT NOT NULL DEFAULT ''`);
  }

  // Canonicalize symmetric bill_links pairs (min(id), max(id)) and remove any duplicate edges
  // before enforcing composite UNIQUE constraints on join tables.
  db.exec(`
    DELETE FROM bill_links
    WHERE link_type IN ('Companion', 'Related Policy', 'Statutory Conflict')
      AND source_bill_id > target_bill_id
      AND EXISTS (
        SELECT 1 FROM bill_links b2
        WHERE b2.source_bill_id = bill_links.target_bill_id
          AND b2.target_bill_id = bill_links.source_bill_id
          AND b2.link_type = bill_links.link_type
      );

    UPDATE bill_links
    SET source_bill_id = target_bill_id,
        target_bill_id = source_bill_id
    WHERE link_type IN ('Companion', 'Related Policy', 'Statutory Conflict')
      AND source_bill_id > target_bill_id;

    DELETE FROM bill_links
    WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM bill_links GROUP BY source_bill_id, target_bill_id, link_type
    );

    DELETE FROM committee_memberships
    WHERE rowid NOT IN (
      SELECT MIN(rowid) FROM committee_memberships GROUP BY committee_id, politician_id, session
    );

    -- Hot query & foreign-key indexes for bills and high-row child tables
    CREATE INDEX IF NOT EXISTS idx_bills_session_influence ON bills(session, influence_score DESC, amendment_count DESC);
    CREATE INDEX IF NOT EXISTS idx_bills_influence ON bills(influence_score DESC, amendment_count DESC);
    CREATE INDEX IF NOT EXISTS idx_bills_session_stage ON bills(session, stage);
    CREATE INDEX IF NOT EXISTS idx_bills_last_action_date ON bills(last_action_date DESC);
    CREATE INDEX IF NOT EXISTS idx_bills_fiscal_status ON bills(fiscal_status);
    CREATE INDEX IF NOT EXISTS idx_bills_primary_author ON bills(primary_author);

    CREATE INDEX IF NOT EXISTS idx_bill_actions_bill ON bill_actions(bill_id, action_date ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_amendments_bill ON amendments(bill_id, sort_order ASC);
    CREATE INDEX IF NOT EXISTS idx_witnesses_bill ON witness_registrations(bill_id);
    CREATE INDEX IF NOT EXISTS idx_constituent_comm_bill ON constituent_communications(bill_id);
    CREATE INDEX IF NOT EXISTS idx_constituent_comm_pol ON constituent_communications(politician_id);

    CREATE INDEX IF NOT EXISTS idx_bill_links_source ON bill_links(source_bill_id);
    CREATE INDEX IF NOT EXISTS idx_bill_links_target ON bill_links(target_bill_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_links_unique ON bill_links(source_bill_id, target_bill_id, link_type);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_committee_memberships_unique ON committee_memberships(committee_id, politician_id, session);
    CREATE INDEX IF NOT EXISTS idx_committee_memberships_pol ON committee_memberships(politician_id);

    CREATE INDEX IF NOT EXISTS idx_votes_bill ON votes(bill_id);
    CREATE INDEX IF NOT EXISTS idx_votes_pol ON votes(politician_id);
    CREATE INDEX IF NOT EXISTS idx_contributions_pol ON contributions(politician_id);
    CREATE INDEX IF NOT EXISTS idx_contributions_donor ON contributions(donor_id);
    CREATE INDEX IF NOT EXISTS idx_alert_events_bill ON alert_events(bill_id);
    CREATE INDEX IF NOT EXISTS idx_alert_events_unread ON alert_events(is_read);
    CREATE INDEX IF NOT EXISTS idx_politicians_short_chamber ON politicians(LOWER(short_name), chamber);
  `);

  cleanExistingIndexedHtml();
  backfillHearingTranscriptsFts();
}

const SYMMETRIC_BILL_LINK_TYPES = new Set(['Companion', 'Related Policy', 'Statutory Conflict']);

/**
 * Normalizes bill link direction for symmetric link types so A<->B is always stored
 * once as (min(A, B), max(A, B)), preventing mirrored duplicate edges.
 */
export function canonicalizeBillLinkPair(
  sourceBillId: string,
  targetBillId: string,
  linkType: string
): [string, string] {
  if (SYMMETRIC_BILL_LINK_TYPES.has(linkType) && sourceBillId > targetBillId) {
    return [targetBillId, sourceBillId];
  }
  return [sourceBillId, targetBillId];
}

let dbMutationVersion = 0;

export function bumpDbMutationVersion(): void {
  dbMutationVersion += 1;
}

export function getDbMutationVersion(): number {
  return dbMutationVersion;
}

export function syncHearingTranscriptFts(videoId: string): void {
  const row = db
    .prepare(
      `SELECT t.video_id, v.chamber, v.committee_name, v.hearing_date, v.session, t.full_text,
              (SELECT GROUP_CONCAT(m.bill_number, ' · ') FROM committee_video_mentions m WHERE m.video_id = t.video_id) AS bill_numbers
       FROM committee_video_transcripts t
       JOIN committee_videos v ON v.id = t.video_id
       WHERE t.video_id = ?`
    )
    .get(videoId) as
    | {
        video_id: string;
        chamber: string;
        committee_name: string;
        hearing_date: string;
        session: string;
        full_text: string;
        bill_numbers: string | null;
      }
    | undefined;
  if (!row) return;
  db.prepare(`DELETE FROM hearing_transcripts_fts WHERE video_id = ?`).run(videoId);
  db.prepare(
    `INSERT INTO hearing_transcripts_fts (video_id, chamber, committee_name, hearing_date, session, bill_numbers, full_text)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.video_id,
    row.chamber,
    row.committee_name,
    row.hearing_date,
    row.session,
    row.bill_numbers || '',
    row.full_text || ''
  );
}

export function backfillHearingTranscriptsFts(): number {
  const missing = db
    .prepare(
      `SELECT t.video_id
       FROM committee_video_transcripts t
       LEFT JOIN hearing_transcripts_fts f ON f.video_id = t.video_id
       WHERE f.video_id IS NULL`
    )
    .all() as Array<{ video_id: string }>;
  if (missing.length === 0) return 0;

  const tx = db.transaction(() => {
    for (const r of missing) {
      syncHearingTranscriptFts(r.video_id);
    }
  });
  tx();
  return missing.length;
}

export function syncRuleFts(ruleId: string): void {
  const row = db
    .prepare(
      `SELECT id, agency_name, tac_citation, title, summary, statutory_authority, fiscal_note_text, full_text
       FROM agency_rules WHERE id = ?`
    )
    .get(ruleId) as
    | {
        id: string;
        agency_name: string;
        tac_citation: string;
        title: string;
        summary: string;
        statutory_authority: string;
        fiscal_note_text: string;
        full_text: string;
      }
    | undefined;
  if (!row) return;
  db.prepare(`DELETE FROM rules_fts WHERE rule_id = ?`).run(ruleId);
  db.prepare(
    `INSERT INTO rules_fts (rule_id, agency_name, tac_citation, title, summary, statutory_authority, fiscal_note_text, full_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.agency_name,
    row.tac_citation,
    row.title,
    row.summary,
    row.statutory_authority,
    row.fiscal_note_text,
    row.full_text
  );
}

export function normalizeIsoDate(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  }
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (us) {
    return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  }
  return s;
}

export function syncBillFts(billId: string): void {
  const row = db
    .prepare(
      `SELECT id, session, bill_number, title, summary, subjects_json, statute_codes, primary_author, full_text
       FROM bills WHERE id = ?`
    )
    .get(billId) as
    | {
        id: string;
        session: string;
        bill_number: string;
        title: string;
        summary: string;
        subjects_json: string;
        statute_codes: string;
        primary_author: string;
        full_text: string;
      }
    | undefined;

  if (!row) return;

  db.prepare(`DELETE FROM bills_fts WHERE bill_id = ?`).run(billId);
  const subjects = (JSON.parse(row.subjects_json || '[]') as string[]).join(' · ');
  const statutes = (JSON.parse(row.statute_codes || '[]') as string[]).join(' · ');
  db.prepare(
    `INSERT INTO bills_fts (bill_id, session, bill_number, title, summary, subjects, statute_codes, primary_author, full_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.session,
    row.bill_number,
    row.title,
    row.summary,
    subjects,
    statutes,
    row.primary_author,
    row.full_text
  );
}

export function syncAmendmentFts(amendmentId: string): void {
  const row = db
    .prepare(
      `SELECT id, bill_id, version_label, sponsor, summary, full_text
       FROM amendments WHERE id = ?`
    )
    .get(amendmentId) as
    | {
        id: string;
        bill_id: string;
        version_label: string;
        sponsor: string;
        summary: string;
        full_text: string;
      }
    | undefined;

  if (!row) return;

  db.prepare(`DELETE FROM amendments_fts WHERE amendment_id = ?`).run(amendmentId);
  db.prepare(
    `INSERT INTO amendments_fts (amendment_id, bill_id, version_label, sponsor, summary, full_text)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(row.id, row.bill_id, row.version_label, row.sponsor, row.summary, row.full_text);
}

const STAGE_WEIGHTS: Record<string, number> = {
  Signed: 34,
  Enrolled: 32,
  Engrossed: 24,
  'Committee Reported': 18,
  'Committee Hearing': 11,
  Filed: 6,
  'Pre-Filed': 5,
  Vetoed: 20,
  Stalled: 12,
};

const PROCEDURAL_COMMITTEE_PATTERNS: RegExp[] = [
  /\bcalendars?\b/i,
  /^(?:house|senate)?\s*administration$/i,
  /\brules\s*(?:&|and)\s*resolutions\b/i,
];

export function isProceduralCommittee(name: string): boolean {
  const cleaned = String(name || '').trim();
  if (!cleaned) return false;
  return PROCEDURAL_COMMITTEE_PATTERNS.some((re) => re.test(cleaned));
}

function normalizePartyLookupKey(raw: string): string {
  return String(raw || '')
    .replace(/^(?:rep\.|sen\.|representative|senator)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function buildPoliticianPartyLookup(): Map<string, 'R' | 'D'> {
  const rows = db
    .prepare(`SELECT name, short_name, party FROM politicians WHERE party IN ('R', 'D')`)
    .all() as Array<{ name: string; short_name: string; party: 'R' | 'D' }>;

  const map = new Map<string, 'R' | 'D'>();
  const surnameCounts = new Map<string, Set<'R' | 'D'>>();

  for (const r of rows) {
    const shortKey = normalizePartyLookupKey(r.short_name);
    const fullKey = normalizePartyLookupKey(r.name);
    if (shortKey) map.set(shortKey, r.party);
    if (fullKey) map.set(fullKey, r.party);

    // Track surname (before comma or last whitespace token) when party is unambiguous
    const surname = shortKey.includes(',')
      ? shortKey.split(',')[0].trim()
      : fullKey.split(' ').pop()?.trim() || '';
    if (surname && surname.length >= 3) {
      if (!surnameCounts.has(surname)) surnameCounts.set(surname, new Set());
      surnameCounts.get(surname)!.add(r.party);
    }
  }

  for (const [surname, parties] of surnameCounts.entries()) {
    if (parties.size === 1 && !map.has(surname)) {
      map.set(surname, Array.from(parties)[0]);
    }
  }

  return map;
}

function resolveMemberParty(rawName: string, partyMap: Map<string, 'R' | 'D'>): 'R' | 'D' | null {
  const key = normalizePartyLookupKey(rawName);
  if (!key) return null;
  const direct = partyMap.get(key);
  if (direct) return direct;
  if (key.includes(',')) {
    const surname = key.split(',')[0].trim();
    const bySurname = partyMap.get(surname);
    if (bySurname) return bySurname;
  } else {
    const last = key.split(' ').pop()?.trim() || '';
    const byLast = partyMap.get(last);
    if (byLast) return byLast;
  }
  return null;
}

export function computeBillBipartisanIndex(
  members: {
    primaryAuthor?: string;
    coauthors?: string[];
    sponsors?: string[];
    cosponsors?: string[];
  },
  partyMap: Map<string, 'R' | 'D'>
): { score: number; knownMembers: number; rCount: number; dCount: number } {
  const seen = new Set<string>();
  const allNames = [
    members.primaryAuthor || '',
    ...(members.coauthors || []),
    ...(members.sponsors || []),
    ...(members.cosponsors || []),
  ];

  let rCount = 0;
  let dCount = 0;

  for (const raw of allNames) {
    const norm = normalizePartyLookupKey(raw);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const party = resolveMemberParty(raw, partyMap);
    if (party === 'R') rCount += 1;
    else if (party === 'D') dCount += 1;
  }

  const knownMembers = rCount + dCount;
  if (rCount === 0 || dCount === 0) {
    return { score: 0, knownMembers, rCount, dCount };
  }

  // 2 * min(R, D) / total = 1.0 at 50/50 split, 0.67 at 2:1, 0.50 at 3:1, 0.40 at 4:1
  const balance = (2 * Math.min(rCount, dCount)) / knownMembers;
  const coalitionFactor = Math.min(1, knownMembers / 5);
  const score = Number(Math.min(0.98, balance * 0.85 + coalitionFactor * 0.15).toFixed(2));
  return { score, knownMembers, rCount, dCount };
}

export function recomputeBillMetrics(billId: string): void {
  const bill = db
    .prepare(
      `SELECT id, coauthors_json, sponsors_json, cosponsors_json, stage, primary_author, bipartisan_index FROM bills WHERE id = ?`
    )
    .get(billId) as
    | {
        id: string;
        coauthors_json: string;
        sponsors_json: string;
        cosponsors_json: string;
        stage: string;
        primary_author: string;
        bipartisan_index: number;
      }
    | undefined;
  if (!bill) return;

  const coauthors = JSON.parse(bill.coauthors_json || '[]') as string[];
  const sponsors = JSON.parse(bill.sponsors_json || '[]') as string[];
  const cosponsors = JSON.parse(bill.cosponsors_json || '[]') as string[];
  const amendCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM amendments WHERE bill_id = ?`).get(billId) as { c: number }
  ).c;
  const actionCount = (
    db.prepare(`SELECT COUNT(*) AS c FROM bill_actions WHERE bill_id = ?`).get(billId) as { c: number }
  ).c;
  const linkCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM bill_links WHERE source_bill_id = ? OR target_bill_id = ?`
      )
      .get(billId, billId) as { c: number }
  ).c;

  const chairMatch = db
    .prepare(
      `SELECT p.leadership_role,
              (SELECT COUNT(*) FROM committee_memberships cm WHERE cm.politician_id = p.id AND cm.role = 'Chair') AS is_chair
       FROM politicians p
       WHERE p.short_name = ? OR p.name LIKE ?`
    )
    .get(bill.primary_author, `%${bill.primary_author}%`) as
    | { leadership_role: string; is_chair: number }
    | undefined;

  const coauthorWeight = Number(((coauthors.length + cosponsors.length) * 0.6).toFixed(1));
  const amendmentWeight = Number((amendCount * 3.5).toFixed(1));
  const actionWeight = Number((Math.min(actionCount, 25) * 0.8).toFixed(1));
  const stageWeight = STAGE_WEIGHTS[bill.stage] ?? 6;
  const leadershipBonus = chairMatch && (chairMatch.is_chair > 0 || chairMatch.leadership_role) ? 10 : 0;
  const linkWeight = Number((linkCount * 4).toFixed(1));

  const total = Number(
    Math.min(
      100,
      coauthorWeight + amendmentWeight + actionWeight + stageWeight + leadershipBonus + linkWeight
    ).toFixed(1)
  );

  const breakdown: InfluenceBreakdown = {
    coauthorWeight,
    amendmentWeight,
    actionWeight,
    stageWeight,
    leadershipBonus,
    linkWeight,
    total,
  };

  let momentumLabel = 'Early Filing';
  if (bill.stage === 'Signed' || bill.stage === 'Enrolled') {
    momentumLabel = 'Enacted Law';
  } else if (bill.stage === 'Engrossed') {
    momentumLabel = 'Cross-Chamber Active';
  } else if (bill.stage === 'Stalled' || bill.stage === 'Vetoed') {
    momentumLabel = bill.stage;
  } else if (amendCount >= 3 || coauthors.length >= 10) {
    momentumLabel = 'High Floor Activity';
  } else if (bill.stage === 'Committee Reported') {
    momentumLabel = 'Calendar Ready';
  } else if (bill.stage === 'Pre-Filed') {
    momentumLabel = '90th Pre-File';
  }

  const partyMap = buildPoliticianPartyLookup();
  const bp = computeBillBipartisanIndex(
    {
      primaryAuthor: bill.primary_author,
      coauthors,
      sponsors,
      cosponsors,
    },
    partyMap
  );
  // Preserve pre-existing curated bipartisan_index if fewer than 2 members matched our party roster
  const nextBipartisanIndex =
    bp.score > 0
      ? bp.score
      : bp.knownMembers >= 2 && Number(bill.bipartisan_index || 0) === 0
        ? 0
        : Number(bill.bipartisan_index || 0);

  db.prepare(
    `UPDATE bills
     SET influence_score = ?,
         influence_breakdown_json = ?,
         momentum_label = ?,
         amendment_count = ?,
         action_count = ?,
         bipartisan_index = ?
     WHERE id = ?`
  ).run(total, JSON.stringify(breakdown), momentumLabel, amendCount, actionCount, nextBipartisanIndex, billId);
}

export function backfillBipartisanIndices(): number {
  const partyMap = buildPoliticianPartyLookup();
  if (partyMap.size === 0) return 0;

  const candidates = db
    .prepare(
      `SELECT id, primary_author, coauthors_json, sponsors_json, cosponsors_json
       FROM bills
       WHERE bipartisan_index = 0
         AND (coauthors_json != '[]' OR sponsors_json != '[]' OR cosponsors_json != '[]')`
    )
    .all() as Array<{
    id: string;
    primary_author: string;
    coauthors_json: string;
    sponsors_json: string;
    cosponsors_json: string;
  }>;

  if (candidates.length === 0) return 0;

  const updStmt = db.prepare(`UPDATE bills SET bipartisan_index = ? WHERE id = ?`);
  let updated = 0;

  const tx = db.transaction(() => {
    for (const row of candidates) {
      let coauthors: string[] = [];
      let sponsors: string[] = [];
      let cosponsors: string[] = [];
      try {
        coauthors = JSON.parse(row.coauthors_json || '[]');
      } catch {
        coauthors = [];
      }
      try {
        sponsors = JSON.parse(row.sponsors_json || '[]');
      } catch {
        sponsors = [];
      }
      try {
        cosponsors = JSON.parse(row.cosponsors_json || '[]');
      } catch {
        cosponsors = [];
      }

      const bp = computeBillBipartisanIndex(
        {
          primaryAuthor: row.primary_author,
          coauthors,
          sponsors,
          cosponsors,
        },
        partyMap
      );
      if (bp.score > 0) {
        updStmt.run(bp.score, row.id);
        updated += 1;
      }
    }
  });

  tx();
  return updated;
}

export function refreshSessionCounts(): void {
  db.exec(`
    UPDATE sessions
    SET bill_count = (SELECT COUNT(*) FROM bills WHERE bills.session = sessions.code);
  `);
}

/**
 * Sanitizes user input for SQLite FTS5 MATCH while preserving Boolean operators
 * (AND, OR, NOT), exact quoted phrases ("..."), and prefix wildcards (*).
 */
export function buildSafeFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Tokenize keeping quoted phrases intact
  const tokens: string[] = [];
  const regex = /"([^"]+)"|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    if (match[1] !== undefined) {
      const phrase = match[1].replace(/"/g, '').trim();
      if (phrase) tokens.push(`"${phrase}"`);
    } else if (match[2]) {
      const word = match[2];
      if (word === 'AND' || word === 'OR' || word === 'NOT') {
        tokens.push(word);
      } else {
        const hasStar = word.endsWith('*');
        const cleaned = word.replace(/[^\w\d_-]/g, '').replace(/-/g, ' ').trim();
        if (!cleaned) continue;
        if (cleaned.includes(' ')) {
          tokens.push(`"${cleaned}"`);
        } else {
          tokens.push(hasStar ? `${cleaned}*` : cleaned);
        }
      }
    }
  }

  // Ensure operators don't lead/trail invalidly
  while (tokens.length > 0 && (tokens[0] === 'AND' || tokens[0] === 'OR' || tokens[0] === 'NOT')) {
    tokens.shift();
  }
  while (
    tokens.length > 0 &&
    (tokens[tokens.length - 1] === 'AND' ||
      tokens[tokens.length - 1] === 'OR' ||
      tokens[tokens.length - 1] === 'NOT')
  ) {
    tokens.pop();
  }

  return tokens.join(' ');
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildWholeWordRegex(term: string, isPrefix = false): RegExp {
  const parts = term
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(escapeRegexLiteral);
  const body = parts.join('\\s+');
  return new RegExp(`\\b${body}${isPrefix ? '\\w*' : '\\b'}`, 'i');
}

export interface ParsedFtsQuery {
  /** Safe FTS5 MATCH string (with NOT/- exclusions removed so Porter stemming doesn't cancel positive hits) */
  ftsQuery: string;
  /** True when quoted exact terms or NOT/- exclusions require post-verification against raw text */
  needsPostFilter: boolean;
  /** Positive exact-word regexes for ranking exact whole-word matches above stemmed-only matches */
  positiveExactRegexes: RegExp[];
  /** Returns true when haystack satisfies all exact quoted phrase & NOT exclusion rules */
  matchesText: (haystack: string) => boolean;
}

/**
 * Parses a user search query into a fast FTS5 candidate query PLUS exact whole-word
 * verification for quoted terms ("confederate") and NOT/- exclusions (NOT confederation).
 *
 * Why: bills_fts uses `porter unicode61`, which stems both "confederate" and "confederation"
 * to `confeder`. Moving exact quoted verification and NOT exclusions to a fast post-filter
 * keeps normal unquoted search flexible while making quotes and NOT exact.
 */
export function parseExactFtsQuery(raw: string): ParsedFtsQuery {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ftsQuery: '',
      needsPostFilter: false,
      positiveExactRegexes: [],
      matchesText: () => true,
    };
  }

  const ftsTokens: string[] = [];
  const orBranches: Array<Array<{ regex: RegExp; exact: boolean }>> = [[]];
  const excludedRegexes: RegExp[] = [];
  const positiveExactRegexes: RegExp[] = [];
  let hasQuotedExact = false;

  // Match: -"quoted", "quoted", -word, or word
  const tokenRe = /(-?"[^"]+")|(\S+)/g;
  let match: RegExpExecArray | null;
  let nextNegated = false;

  while ((match = tokenRe.exec(trimmed)) !== null) {
    const rawTok = match[1] ?? match[2] ?? '';
    if (!rawTok) continue;

    if (rawTok === 'NOT') {
      nextNegated = true;
      continue;
    }
    if (rawTok === 'AND') {
      nextNegated = false;
      if (ftsTokens.length > 0 && ftsTokens[ftsTokens.length - 1] !== 'AND' && ftsTokens[ftsTokens.length - 1] !== 'OR') {
        ftsTokens.push('AND');
      }
      continue;
    }
    if (rawTok === 'OR') {
      nextNegated = false;
      if (ftsTokens.length > 0 && ftsTokens[ftsTokens.length - 1] !== 'AND' && ftsTokens[ftsTokens.length - 1] !== 'OR') {
        ftsTokens.push('OR');
      }
      if (orBranches[orBranches.length - 1].length > 0) {
        orBranches.push([]);
      }
      continue;
    }

    const startsWithMinus = rawTok.startsWith('-') && rawTok.length > 1;
    const isNegated = nextNegated || startsWithMinus;
    nextNegated = false;

    const body = startsWithMinus ? rawTok.slice(1) : rawTok;
    const isQuoted = body.startsWith('"') && body.endsWith('"') && body.length >= 2;

    if (isQuoted) {
      const phrase = body.slice(1, -1).replace(/"/g, '').trim();
      if (!phrase) continue;
      const re = buildWholeWordRegex(phrase, false);
      if (isNegated) {
        excludedRegexes.push(re);
      } else {
        hasQuotedExact = true;
        ftsTokens.push(`"${phrase}"`);
        orBranches[orBranches.length - 1].push({ regex: re, exact: true });
        positiveExactRegexes.push(re);
      }
    } else {
      const hasStar = body.endsWith('*');
      const cleaned = body.replace(/[^\w\d_-]/g, '').replace(/-/g, ' ').trim();
      if (!cleaned) continue;
      if (isNegated) {
        excludedRegexes.push(buildWholeWordRegex(cleaned, hasStar));
      } else {
        if (cleaned.includes(' ')) {
          ftsTokens.push(`"${cleaned}"`);
        } else {
          ftsTokens.push(hasStar ? `${cleaned}*` : cleaned);
        }
        const re = buildWholeWordRegex(cleaned, hasStar);
        orBranches[orBranches.length - 1].push({ regex: re, exact: false });
        positiveExactRegexes.push(re);
      }
    }
  }

  while (ftsTokens.length > 0 && (ftsTokens[0] === 'AND' || ftsTokens[0] === 'OR')) {
    ftsTokens.shift();
  }
  while (
    ftsTokens.length > 0 &&
    (ftsTokens[ftsTokens.length - 1] === 'AND' || ftsTokens[ftsTokens.length - 1] === 'OR')
  ) {
    ftsTokens.pop();
  }

  const activeBranches = orBranches.filter((b) => b.length > 0);
  const needsPostFilter = hasQuotedExact || excludedRegexes.length > 0;

  const matchesText = (haystack: string): boolean => {
    for (const ex of excludedRegexes) {
      if (ex.test(haystack)) return false;
    }
    if (!hasQuotedExact || activeBranches.length === 0) return true;
    // At least one OR-branch must satisfy all of its exact quoted terms
    return activeBranches.some((branch) => {
      const exactItems = branch.filter((item) => item.exact);
      if (exactItems.length === 0) {
        // Unquoted OR-branch: passes if at least one of its terms appears (FTS5 already matched it,
        // or check stem-friendly prefix so quoted branch isn't bypassed by an unrelated OR term)
        return branch.every((item) => item.regex.test(haystack));
      }
      return exactItems.every((item) => item.regex.test(haystack));
    });
  };

  return {
    ftsQuery: ftsTokens.join(' '),
    needsPostFilter,
    positiveExactRegexes,
    matchesText,
  };
}

/**
 * Evaluates active keyword alert rules deterministically using FTS5 MATCH.
 */
export function evaluateAlertRules(targetBillId?: string): number {
  const rules = db
    .prepare(`SELECT * FROM alert_rules WHERE is_active = 1`)
    .all() as Array<{
    id: string;
    name: string;
    query: string;
    session: string;
    chamber: string;
    committee: string;
    politician: string;
  }>;

  let inserted = 0;
  const now = new Date().toISOString();

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO alert_events (id, rule_id, bill_id, amendment_id, match_type, snippet, triggered_at, is_read)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0)
  `);

  for (const rule of rules) {
    const parsed = parseExactFtsQuery(rule.query);
    const ftsQuery = parsed.ftsQuery;
    if (!ftsQuery) continue;

    try {
      const billSql = `
        SELECT b.id, b.session, b.chamber, b.committees_json, b.primary_author, b.coauthors_json,
               ${parsed.needsPostFilter ? 'b.title, b.summary, b.subjects_json, b.full_text,' : ''}
               snippet(bills_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 18) AS hit_snippet
        FROM bills_fts
        JOIN bills b ON b.id = bills_fts.bill_id
        WHERE bills_fts MATCH ?
        ${targetBillId ? 'AND b.id = ?' : ''}
        LIMIT ${parsed.needsPostFilter ? 200 : 40}
      `;
      const params = targetBillId ? [ftsQuery, targetBillId] : [ftsQuery];
      const billHits = db.prepare(billSql).all(...params) as Array<{
        id: string;
        session: string;
        chamber: string;
        committees_json: string;
        primary_author: string;
        coauthors_json: string;
        title?: string;
        summary?: string;
        subjects_json?: string;
        full_text?: string;
        hit_snippet: string;
      }>;

      let matchedBillsForRule = 0;
      for (const hit of billHits) {
        if (matchedBillsForRule >= 40) break;
        if (parsed.needsPostFilter) {
          const hay = `${hit.title ?? ''} ${hit.summary ?? ''} ${hit.subjects_json ?? ''} ${hit.full_text ?? ''}`;
          if (!parsed.matchesText(hay)) continue;
        }
        if (rule.session && hit.session !== rule.session) continue;
        if (rule.chamber && hit.chamber !== rule.chamber) continue;
        if (rule.committee && !hit.committees_json.toLowerCase().includes(rule.committee.toLowerCase())) {
          continue;
        }
        if (
          rule.politician &&
          !hit.primary_author.toLowerCase().includes(rule.politician.toLowerCase()) &&
          !hit.coauthors_json.toLowerCase().includes(rule.politician.toLowerCase())
        ) {
          continue;
        }
        matchedBillsForRule++;
        const eventId = `evt-${rule.id}-${hit.id}`;
        const info = insertStmt.run(eventId, rule.id, hit.id, null, 'bill', hit.hit_snippet, now);
        inserted += info.changes;
      }

      const amendSql = `
        SELECT a.id AS amendment_id, a.bill_id, b.session, b.chamber, b.committees_json, a.sponsor,
               snippet(amendments_fts, -1, '<mark class="fts-hit">', '</mark>', ' … ', 18) AS hit_snippet
        FROM amendments_fts
        JOIN amendments a ON a.id = amendments_fts.amendment_id
        JOIN bills b ON b.id = a.bill_id
        WHERE amendments_fts MATCH ?
        ${targetBillId ? 'AND a.bill_id = ?' : ''}
        LIMIT 30
      `;
      const amendHits = db.prepare(amendSql).all(...params) as Array<{
        amendment_id: string;
        bill_id: string;
        session: string;
        chamber: string;
        committees_json: string;
        sponsor: string;
        hit_snippet: string;
      }>;

      for (const hit of amendHits) {
        if (rule.session && hit.session !== rule.session) continue;
        if (rule.chamber && hit.chamber !== rule.chamber) continue;
        if (rule.committee && !hit.committees_json.toLowerCase().includes(rule.committee.toLowerCase())) {
          continue;
        }
        if (rule.politician && !hit.sponsor.toLowerCase().includes(rule.politician.toLowerCase())) {
          continue;
        }
        const eventId = `evt-${rule.id}-${hit.bill_id}-${hit.amendment_id}`;
        const info = insertStmt.run(
          eventId,
          rule.id,
          hit.bill_id,
          hit.amendment_id,
          'amendment',
          hit.hit_snippet,
          now
        );
        inserted += info.changes;
      }
    } catch {
      // Skip malformed user rule queries gracefully
    }
  }

  return inserted;
}

export function slugifyLegislatorName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface UpsertLegislatorInput {
  shortName: string;
  chamber: 'House' | 'Senate';
  fullName?: string;
  session?: string;
  billsAuthored?: number;
  billsPassed?: number;
  bio?: string;
}

export function upsertLegislatorRecord(input: UpsertLegislatorInput): boolean {
  const shortName = input.shortName.replace(/\s+/g, ' ').trim();
  if (!shortName || /^(unassigned|et al\.?|committee|unknown)$/i.test(shortName)) {
    return false;
  }

  const chamber = input.chamber === 'Senate' ? 'Senate' : 'House';
  const titlePrefix = chamber === 'Senate' ? 'Sen.' : 'Rep.';
  const cleanFull = input.fullName ? input.fullName.replace(/\s+/g, ' ').trim() : '';
  const displayName = cleanFull ? `${titlePrefix} ${cleanFull}` : `${titlePrefix} ${shortName}`;

  const existing = db
    .prepare(
      `SELECT id, name, short_name, bills_authored, bills_passed, leadership_role
       FROM politicians
       WHERE LOWER(short_name) = LOWER(?) AND chamber = ?`
    )
    .get(shortName, chamber) as
    | {
        id: string;
        name: string;
        short_name: string;
        bills_authored: number;
        bills_passed: number;
        leadership_role: string;
      }
    | undefined;

  if (existing) {
    const nextAuthored = Math.max(existing.bills_authored || 0, input.billsAuthored ?? 0);
    const nextPassed = Math.max(existing.bills_passed || 0, input.billsPassed ?? 0);
    // Only replace auto-generated short placeholder name (e.g. "Rep. Capriglione") if we now have full first+last name
    const isAutoPlaceholder =
      existing.name.toLowerCase() === `${titlePrefix.toLowerCase()} ${existing.short_name.toLowerCase()}`;
    const nextName = cleanFull && isAutoPlaceholder ? displayName : existing.name;
    const nextRole =
      existing.leadership_role || (input.session ? `Member (${input.session})` : '');

    if (
      nextName !== existing.name ||
      nextAuthored !== existing.bills_authored ||
      nextPassed !== existing.bills_passed ||
      nextRole !== existing.leadership_role
    ) {
      db.prepare(
        `UPDATE politicians
         SET name = ?, bills_authored = ?, bills_passed = ?, leadership_role = ?
         WHERE id = ?`
      ).run(nextName, nextAuthored, nextPassed, nextRole, existing.id);
    }
    return false;
  }

  const slug = slugifyLegislatorName(shortName) || `member-${Date.now()}`;
  const baseId = `pol-${chamber === 'Senate' ? 's' : 'h'}-${slug}`;
  const idCollision = db.prepare(`SELECT id FROM politicians WHERE id = ?`).get(baseId);
  const id = idCollision ? `${baseId}-${Math.random().toString(36).slice(2, 6)}` : baseId;

  db.prepare(
    `INSERT OR IGNORE INTO politicians
     (id, name, short_name, chamber, district, party, tenure_years, leadership_role, bio, total_raised, bills_authored, bills_passed)
     VALUES (?, ?, ?, ?, '', '—', 0, ?, ?, 0, ?, ?)`
  ).run(
    id,
    displayName,
    shortName,
    chamber,
    input.session ? `Member (${input.session})` : '',
    input.bio || `Texas ${chamber} legislator indexed from Texas Legislature Online (TLO).`,
    input.billsAuthored ?? 0,
    input.billsPassed ?? 0
  );
  return true;
}

export function backfillPoliticiansFromBills(): number {
  const rows = db
    .prepare(
      `SELECT session, chamber, stage, primary_author, coauthors_json, sponsors_json, cosponsors_json
       FROM bills`
    )
    .all() as Array<{
    session: string;
    chamber: 'House' | 'Senate';
    stage: string;
    primary_author: string;
    coauthors_json: string;
    sponsors_json: string;
    cosponsors_json: string;
  }>;

  const stats = new Map<
    string,
    { shortName: string; chamber: 'House' | 'Senate'; authored: number; passed: number; latestSession: string }
  >();

  const bump = (rawName: string, ch: 'House' | 'Senate', isPrimary: boolean, isPassed: boolean, sess: string) => {
    const clean = (rawName || '').replace(/\s+/g, ' ').trim();
    if (!clean || /^(unassigned|et al\.?|committee|unknown)$/i.test(clean)) return;
    const key = `${ch}::${clean.toLowerCase()}`;
    const cur = stats.get(key) ?? {
      shortName: clean,
      chamber: ch,
      authored: 0,
      passed: 0,
      latestSession: sess,
    };
    if (isPrimary) {
      cur.authored++;
      if (isPassed) cur.passed++;
    }
    if (sess > cur.latestSession) cur.latestSession = sess;
    stats.set(key, cur);
  };

  for (const r of rows) {
    const billChamber: 'House' | 'Senate' = r.chamber === 'Senate' ? 'Senate' : 'House';
    const oppChamber: 'House' | 'Senate' = billChamber === 'House' ? 'Senate' : 'House';
    const passed = r.stage === 'Signed' || r.stage === 'Enrolled';

    bump(r.primary_author, billChamber, true, passed, r.session);
    for (const ca of JSON.parse(r.coauthors_json || '[]') as string[]) {
      bump(ca, billChamber, false, false, r.session);
    }
    for (const sp of JSON.parse(r.sponsors_json || '[]') as string[]) {
      bump(sp, oppChamber, false, false, r.session);
    }
    for (const csp of JSON.parse(r.cosponsors_json || '[]') as string[]) {
      bump(csp, oppChamber, false, false, r.session);
    }
  }

  let created = 0;
  const runTx = db.transaction(() => {
    for (const entry of stats.values()) {
      if (
        upsertLegislatorRecord({
          shortName: entry.shortName,
          chamber: entry.chamber,
          session: entry.latestSession,
          billsAuthored: entry.authored,
          billsPassed: entry.passed,
        })
      ) {
        created++;
      }
    }
  });
  runTx();
  return created;
}

const ENTITY_OR_TAG_WHERE = `(
  full_text LIKE '%&#%'
  OR full_text LIKE '%&nbsp;%'
  OR full_text LIKE '%&mdash;%'
  OR full_text LIKE '%&ndash;%'
  OR full_text LIKE '%&rsquo;%'
  OR full_text LIKE '%&lsquo;%'
  OR full_text LIKE '%&ldquo;%'
  OR full_text LIKE '%&rdquo;%'
  OR full_text LIKE '%&sect;%'
  OR full_text LIKE '%&hellip;%'
  OR full_text LIKE '%&lt;%'
  OR full_text LIKE '%&gt;%'
  OR full_text LIKE '%&quot;%'
  OR full_text LIKE '%</%'
  OR full_text LIKE '%<p>%'
  OR full_text LIKE '%<p %'
  OR full_text LIKE '%<br%'
  OR full_text LIKE '%<div%'
  OR full_text LIKE '%<span%'
  OR full_text LIKE '%<table%'
  OR full_text LIKE '%<tr%'
  OR full_text LIKE '%<td%'
  OR full_text LIKE '%<style%'
)`;

export function cleanExistingIndexedHtml(): number {
  let cleanedCount = 0;

  const billRows = db
    .prepare(`SELECT id, title, summary, full_text FROM bills WHERE ${ENTITY_OR_TAG_WHERE}`)
    .all() as Array<{ id: string; title: string; summary: string; full_text: string }>;

  const amendRows = db
    .prepare(`SELECT id, summary, full_text FROM amendments WHERE ${ENTITY_OR_TAG_WHERE}`)
    .all() as Array<{ id: string; summary: string; full_text: string }>;

  const docRows = db
    .prepare(`SELECT id, title, summary, full_text FROM bill_documents WHERE ${ENTITY_OR_TAG_WHERE}`)
    .all() as Array<{ id: string; title: string; summary: string; full_text: string }>;

  const statRows = db
    .prepare(`SELECT id, full_text, acts_history FROM statute_sections WHERE ${ENTITY_OR_TAG_WHERE}`)
    .all() as Array<{ id: string; full_text: string; acts_history: string }>;

  const snapRows = db
    .prepare(`SELECT id, full_text, acts_history FROM statute_snapshots WHERE ${ENTITY_OR_TAG_WHERE}`)
    .all() as Array<{ id: string; full_text: string; acts_history: string }>;

  if (
    billRows.length === 0 &&
    amendRows.length === 0 &&
    docRows.length === 0 &&
    statRows.length === 0 &&
    snapRows.length === 0
  ) {
    return 0;
  }

  const updBill = db.prepare(`UPDATE bills SET title = ?, summary = ?, full_text = ? WHERE id = ?`);
  const updAmend = db.prepare(`UPDATE amendments SET summary = ?, full_text = ? WHERE id = ?`);
  const updDoc = db.prepare(`UPDATE bill_documents SET title = ?, summary = ?, full_text = ? WHERE id = ?`);
  const updStat = db.prepare(`UPDATE statute_sections SET full_text = ?, acts_history = ? WHERE id = ?`);
  const updSnap = db.prepare(`UPDATE statute_snapshots SET full_text = ?, acts_history = ? WHERE id = ?`);

  const runTx = db.transaction(() => {
    for (const r of billRows) {
      const nextTitle = sanitizeStoredPlainText(r.title);
      const nextSummary = sanitizeStoredPlainText(r.summary);
      const nextFull = sanitizeStoredPlainText(r.full_text);
      if (nextTitle !== r.title || nextSummary !== r.summary || nextFull !== r.full_text) {
        updBill.run(nextTitle, nextSummary, nextFull, r.id);
        syncBillFts(r.id);
        cleanedCount++;
      }
    }

    for (const r of amendRows) {
      const nextSummary = sanitizeStoredPlainText(r.summary);
      const nextFull = sanitizeStoredPlainText(r.full_text);
      if (nextSummary !== r.summary || nextFull !== r.full_text) {
        updAmend.run(nextSummary, nextFull, r.id);
        syncAmendmentFts(r.id);
        cleanedCount++;
      }
    }

    for (const r of docRows) {
      const nextTitle = sanitizeStoredPlainText(r.title);
      const nextSummary = sanitizeStoredPlainText(r.summary);
      const nextFull = sanitizeStoredPlainText(r.full_text);
      if (nextTitle !== r.title || nextSummary !== r.summary || nextFull !== r.full_text) {
        updDoc.run(nextTitle, nextSummary, nextFull, r.id);
        cleanedCount++;
      }
    }

    for (const r of statRows) {
      const nextFull = sanitizeStoredPlainText(r.full_text);
      const nextActs = sanitizeStoredPlainText(r.acts_history);
      if (nextFull !== r.full_text || nextActs !== r.acts_history) {
        updStat.run(nextFull, nextActs, r.id);
        cleanedCount++;
      }
    }

    for (const r of snapRows) {
      const nextFull = sanitizeStoredPlainText(r.full_text);
      const nextActs = sanitizeStoredPlainText(r.acts_history);
      if (nextFull !== r.full_text || nextActs !== r.acts_history) {
        updSnap.run(nextFull, nextActs, r.id);
        cleanedCount++;
      }
    }
  });

  runTx();
  return cleanedCount;
}

interface NormalizedLookupMaps {
  polByChamberAndShort: Map<string, string>;
  polByShortAnyChamber: Map<string, string>;
  polByChamberAndFull: Map<string, string>;
  comByChamberAndName: Map<string, string>;
}

function buildNormalizedLookupMaps(): NormalizedLookupMaps {
  const polRows = db
    .prepare(`SELECT id, name, short_name, chamber FROM politicians`)
    .all() as Array<{ id: string; name: string; short_name: string; chamber: string }>;

  const polByChamberAndShort = new Map<string, string>();
  const polByShortAnyChamber = new Map<string, string>();
  const polByChamberAndFull = new Map<string, string>();

  for (const p of polRows) {
    const ch = (p.chamber || '').toLowerCase();
    const sn = (p.short_name || '').trim().toLowerCase();
    const fn = (p.name || '').replace(/^(rep\.|sen\.)\s*/i, '').trim().toLowerCase();
    if (sn) {
      polByChamberAndShort.set(`${ch}::${sn}`, p.id);
      if (!polByShortAnyChamber.has(sn)) {
        polByShortAnyChamber.set(sn, p.id);
      }
    }
    if (fn) {
      polByChamberAndFull.set(`${ch}::${fn}`, p.id);
    }
  }

  const comRows = db
    .prepare(`SELECT id, name, chamber FROM committees`)
    .all() as Array<{ id: string; name: string; chamber: string }>;
  const comByChamberAndName = new Map<string, string>();
  for (const c of comRows) {
    comByChamberAndName.set(`${(c.chamber || '').toLowerCase()}::${(c.name || '').trim().toLowerCase()}`, c.id);
  }

  return { polByChamberAndShort, polByShortAnyChamber, polByChamberAndFull, comByChamberAndName };
}

function resolvePoliticianId(
  rawName: string,
  preferredChamber: 'House' | 'Senate',
  maps: NormalizedLookupMaps
): string | null {
  const clean = (rawName || '').replace(/\s+/g, ' ').trim();
  if (!clean || /^(unassigned|et al\.?|committee|unknown)$/i.test(clean)) return null;
  const lower = clean.toLowerCase();
  const ch = preferredChamber.toLowerCase();

  // 1. Exact (chamber, short_name)
  const exact = maps.polByChamberAndShort.get(`${ch}::${lower}`);
  if (exact) return exact;

  // 2. Exact (chamber, full name without title)
  const byFull = maps.polByChamberAndFull.get(`${ch}::${lower}`);
  if (byFull) return byFull;

  // 3. Fallback: strip comma-disambiguator (e.g. "Johnson, Jarvis" -> check exact short_name in other chamber)
  const anyCh = maps.polByShortAnyChamber.get(lower);
  if (anyCh) return anyCh;

  return null;
}

interface BillRelSourceRow {
  id: string;
  chamber: string;
  primary_author: string;
  coauthors_json: string;
  sponsors_json: string;
  cosponsors_json: string;
  committees_json: string;
  subjects_json: string;
  statute_codes: string;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonCommittees(
  raw: string
): Array<{ name: string; chamber?: string; status?: string; ayeVotes?: number; nayVotes?: number }> {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeBillNormalizedRelations(
  row: BillRelSourceRow,
  maps: NormalizedLookupMaps,
  stmts: ReturnType<typeof prepareNormalizedRelationStatements>
): { sponsorships: number; committees: number; subjects: number; statutes: number } {
  const billChamber: 'House' | 'Senate' = row.chamber === 'Senate' ? 'Senate' : 'House';
  const oppChamber: 'House' | 'Senate' = billChamber === 'House' ? 'Senate' : 'House';

  stmts.delSpon.run(row.id);
  stmts.delCom.run(row.id);
  stmts.delSubj.run(row.id);
  stmts.delStat.run(row.id);

  let sponsorships = 0;
  let committees = 0;
  let subjects = 0;
  let statutes = 0;

  const addSpon = (name: string, chamber: 'House' | 'Senate', role: string) => {
    const polId = resolvePoliticianId(name, chamber, maps);
    if (polId) {
      const info = stmts.insSpon.run(row.id, polId, role);
      if (info.changes > 0) sponsorships++;
    }
  };

  addSpon(row.primary_author, billChamber, 'primary_author');
  for (const ca of parseJsonStringArray(row.coauthors_json)) addSpon(ca, billChamber, 'coauthor');
  for (const sp of parseJsonStringArray(row.sponsors_json)) addSpon(sp, oppChamber, 'sponsor');
  for (const csp of parseJsonStringArray(row.cosponsors_json)) addSpon(csp, oppChamber, 'cosponsor');

  for (const c of parseJsonCommittees(row.committees_json)) {
    const cName = (c.name || '').trim();
    if (!cName) continue;
    const cChamber = c.chamber === 'Senate' ? 'Senate' : c.chamber === 'House' ? 'House' : billChamber;
    const comId = maps.comByChamberAndName.get(`${cChamber.toLowerCase()}::${cName.toLowerCase()}`) ?? null;
    const info = stmts.insCom.run(
      row.id,
      cName,
      cChamber,
      comId,
      (c.status || 'Pending').trim(),
      Number(c.ayeVotes ?? 0) || 0,
      Number(c.nayVotes ?? 0) || 0
    );
    if (info.changes > 0) committees++;
  }

  for (const subj of parseJsonStringArray(row.subjects_json)) {
    const clean = subj.trim();
    if (!clean) continue;
    const info = stmts.insSubj.run(row.id, clean);
    if (info.changes > 0) subjects++;
  }

  for (const code of parseJsonStringArray(row.statute_codes)) {
    const clean = code.trim();
    if (!clean) continue;
    const info = stmts.insStat.run(row.id, clean);
    if (info.changes > 0) statutes++;
  }

  return { sponsorships, committees, subjects, statutes };
}

function prepareNormalizedRelationStatements() {
  return {
    delSpon: db.prepare(`DELETE FROM bill_sponsorships WHERE bill_id = ?`),
    insSpon: db.prepare(
      `INSERT OR IGNORE INTO bill_sponsorships (bill_id, politician_id, role) VALUES (?, ?, ?)`
    ),
    delCom: db.prepare(`DELETE FROM bill_committees WHERE bill_id = ?`),
    insCom: db.prepare(
      `INSERT OR REPLACE INTO bill_committees (bill_id, committee_name, chamber, committee_id, status, aye_votes, nay_votes)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    delSubj: db.prepare(`DELETE FROM bill_subjects WHERE bill_id = ?`),
    insSubj: db.prepare(`INSERT OR IGNORE INTO bill_subjects (bill_id, subject) VALUES (?, ?)`),
    delStat: db.prepare(`DELETE FROM bill_statute_refs WHERE bill_id = ?`),
    insStat: db.prepare(`INSERT OR IGNORE INTO bill_statute_refs (bill_id, code) VALUES (?, ?)`),
  };
}

export function syncBillNormalizedRelations(billId: string): void {
  const row = db
    .prepare(
      `SELECT id, chamber, primary_author, coauthors_json, sponsors_json, cosponsors_json,
              committees_json, subjects_json, statute_codes
       FROM bills WHERE id = ?`
    )
    .get(billId) as BillRelSourceRow | undefined;
  if (!row) return;
  const maps = buildNormalizedLookupMaps();
  const stmts = prepareNormalizedRelationStatements();
  const tx = db.transaction(() => {
    writeBillNormalizedRelations(row, maps, stmts);
  });
  tx();
}

export function backfillNormalizedBillRelations(): {
  billsProcessed: number;
  sponsorships: number;
  committees: number;
  subjects: number;
  statutes: number;
} {
  // Ensure every author/sponsor appearing on bills exists in politicians before linking
  backfillPoliticiansFromBills();

  const maps = buildNormalizedLookupMaps();
  const stmts = prepareNormalizedRelationStatements();
  const rows = db
    .prepare(
      `SELECT id, chamber, primary_author, coauthors_json, sponsors_json, cosponsors_json,
              committees_json, subjects_json, statute_codes
       FROM bills`
    )
    .all() as BillRelSourceRow[];

  let sponsorships = 0;
  let committees = 0;
  let subjects = 0;
  let statutes = 0;

  const tx = db.transaction(() => {
    for (const row of rows) {
      const counts = writeBillNormalizedRelations(row, maps, stmts);
      sponsorships += counts.sponsorships;
      committees += counts.committees;
      subjects += counts.subjects;
      statutes += counts.statutes;
    }
  });
  tx();
  bumpDbMutationVersion();

  return {
    billsProcessed: rows.length,
    sponsorships,
    committees,
    subjects,
    statutes,
  };
}



