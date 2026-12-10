export type Chamber = 'House' | 'Senate';

export type BillStage =
  | 'Pre-Filed'
  | 'Filed'
  | 'Committee Hearing'
  | 'Committee Reported'
  | 'Engrossed'
  | 'Enrolled'
  | 'Signed'
  | 'Vetoed'
  | 'Stalled';

export type BillOutcome = 'Passed' | 'Failed' | 'Vetoed' | 'Active';

export type LinkType =
  | 'Companion'
  | 'Omnibus Vehicle'
  | 'Statutory Conflict'
  | 'Budget Rider'
  | 'Supersedes'
  | 'Related Policy';

export interface InfluenceBreakdown {
  coauthorWeight: number;
  amendmentWeight: number;
  actionWeight: number;
  stageWeight: number;
  leadershipBonus: number;
  linkWeight: number;
  total: number;
}

export type FiscalStatus =
  | 'Significant Impact'
  | 'No Significant Impact'
  | 'Indeterminate'
  | '';

export interface BillFiscalImpact {
  status: FiscalStatus;
  biennialGrImpact: number | null;
  fiveYearGrImpact: number | null;
  fiveYearAllFundsImpact: number | null;
  fteChange: number | null;
  localGovImpact: string;
  versionLabel: string;
  summary: string;
}

export interface BillSummary {
  id: string;
  session: string;
  billNumber: string;
  chamber: Chamber;
  title: string;
  summary: string;
  statuteCodes: string[];
  status: string;
  stage: BillStage;
  outcome: BillOutcome;
  outcomeDetail: string;
  primaryAuthor: string;
  coauthors: string[];
  sponsors: string[];
  cosponsors: string[];
  committees: Array<{
    name: string;
    chamber: Chamber;
    status: string;
    ayeVotes: number;
    nayVotes: number;
    subcommitteeName?: string;
  }>;
  subjects: string[];
  lastAction: string;
  lastActionDate: string;
  filedDate: string;
  influenceScore: number;
  influenceBreakdown: InfluenceBreakdown;
  momentumLabel: string;
  bipartisanIndex: number;
  amendmentCount: number;
  actionCount: number;
  linkCount: number;
  fiscalImpact: BillFiscalImpact;
  source: string;
  snippet?: string;
  rank?: number;
}

export interface BillAmendment {
  id: string;
  billId: string;
  billNumber?: string;
  session?: string;
  billTitle?: string;
  versionCode: string;
  versionLabel: string;
  amendmentNumber: string;
  sponsor: string;
  filedDate: string;
  disposition: 'Adopted' | 'Tabled' | 'Failed' | 'Withdrawn' | 'Substituted' | 'Enacted' | 'Filed';
  yeaVotes: number;
  nayVotes: number;
  pnvVotes: number;
  summary: string;
  fullText: string;
  fullTextHtml?: string;
  sortOrder: number;
  snippet?: string;
}

export interface BillAction {
  id: string;
  billId: string;
  actionDate: string;
  actionNumber: string;
  description: string;
}

export interface BillLink {
  id: string;
  sourceBillId: string;
  targetBillId: string;
  targetBillNumber: string;
  targetSession: string;
  targetTitle: string;
  targetStage: string;
  linkType: LinkType;
  notes: string;
  createdAt: string;
}

export interface KeywordOverlapMatch {
  billId: string;
  billNumber: string;
  session: string;
  title: string;
  stage: string;
  primaryAuthor?: string;
  sharedKeywords: string[];
  overlapScore: number;
  weightedScore?: number;
  matchReasons?: string[];
}

export interface WitnessRegistration {
  id: string;
  billId: string;
  chamber: Chamber;
  committeeName: string;
  hearingDate: string;
  witnessName: string;
  affiliation: string;
  isCitizenSelf: boolean;
  position: 'For' | 'Against' | 'On';
  testified: boolean;
  source: string;
}

export interface ConstituentCommunication {
  id: string;
  billId: string;
  billNumber?: string;
  session?: string;
  politicianId?: string | null;
  politicianName?: string | null;
  committeeName: string;
  channel: 'Email Campaign' | 'District Call Log' | 'Town Hall' | 'Public Comment Portal';
  stance: 'Support' | 'Oppose' | 'Amend / Concern';
  volumeCount: number;
  summary: string;
  topicKeywords: string;
  loggedDate: string;
}

export interface PublicSentimentSummary {
  forCount: number;
  againstCount: number;
  onCount: number;
  citizenSelfCount: number;
  orgCount: number;
  constituentSupportVolume: number;
  constituentOpposeVolume: number;
  constituentAmendVolume: number;
}

export interface BillDocument {
  id: string;
  billId: string;
  docType: 'analysis' | 'fiscal_note';
  versionCode: string;
  versionLabel: string;
  title: string;
  summary: string;
  fullText: string;
  source: string;
}

export interface BillRelatedRule {
  ruleId: string;
  issueDate: string;
  volume: number;
  issueNumber: number;
  actionType: AgencyRuleActionType;
  agencyName: string;
  tacCitation: string;
  title: string;
  linkBasis: 'Explicit Bill Citation' | 'Shared Statutory Authority';
  matchedRef: string;
  fiscalNoteText: string;
  fiscalImpactAmount: number | null;
  sourceUrl: string;
}

export type CaptionsSource = 'house_vtt' | 'generated_stt' | null;

export type HearingTranscriptionStatus =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'transcribing'
  | 'indexing'
  | 'completed'
  | 'cancelled'
  | 'error';

export interface HearingTranscriptionJob {
  videoId: string;
  chamber: Chamber;
  committeeName: string;
  hearingDate: string;
  status: HearingTranscriptionStatus;
  phase: string;
  totalChunks: number;
  completedChunks: number;
  mentionsFound: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface CommitteeVideoRecording {
  id: string;
  chamber: Chamber;
  committeeName: string;
  hearingDate: string;
  startTime: string;
  partLabel: string;
  duration: string;
  room: string;
  isAudioOnly: boolean;
  hasCaptions: boolean;
  captionsSource: CaptionsSource;
  captionsIndexed: boolean;
  videoUrl: string;
  streamUrl: string;
  captionMatched: boolean;
  firstTimestampSec: number | null;
  mentionCount: number;
}

export interface BillHearingMatch {
  actionId: string;
  actionDate: string;
  actionNumber: string;
  actionDescription: string;
  chamber: Chamber;
  committeeName: string;
  isFormalMeeting: boolean;
  captionFiltered: boolean;
  recordings: CommitteeVideoRecording[];
  fallbackArchiveUrl?: string;
}

export interface BillDetail extends BillSummary {
  fullText: string;
  fullTextHtml?: string;
  amendments: BillAmendment[];
  actions: BillAction[];
  links: BillLink[];
  keywordOverlaps: KeywordOverlapMatch[];
  witnesses: WitnessRegistration[];
  constituentLogs: ConstituentCommunication[];
  publicSentiment: PublicSentimentSummary;
  documents?: BillDocument[];
  relatedRules?: BillRelatedRule[];
  hearingVideos?: BillHearingMatch[];
  needsVideoSync?: boolean;
  pendingCaptionScanIds?: string[];
  sttConfigured?: boolean;
  transcriptionJobs?: HearingTranscriptionJob[];
  platformAlignment?: BillPlatformAlignment | null;
  aiBrief?: string;
  aiBriefModel?: string;
  aiBriefUpdatedAt?: string;
}

export interface DiffLine {
  type: 'unchanged' | 'added' | 'removed';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffWordscoresShift {
  fromScore: number;
  toScore: number;
  delta: number;
  fromRaw: number;
  toRaw: number;
  fromOverlapPct: number;
  toOverlapPct: number;
  confidenceTier: ScalingConfidenceTier;
  addedTermsDem: Array<{ term: string; wordScore: number; count: number }>;
  addedTermsRep: Array<{ term: string; wordScore: number; count: number }>;
}

export interface DiffResult {
  fromVersion: { id: string; label: string; amendmentNumber: string; filedDate: string };
  toVersion: { id: string; label: string; amendmentNumber: string; filedDate: string };
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
  lines: DiffLine[];
  wordscoresShift?: DiffWordscoresShift | null;
}

export interface PoliticianSummary {
  id: string;
  name: string;
  shortName: string;
  chamber: Chamber;
  district: string;
  party: 'R' | 'D' | '—';
  tenureYears: number;
  leadershipRole: string;
  bio: string;
  totalRaised: number;
  billsAuthored: number;
  billsPassed: number;
  committeesCount: number;
  votesCount: number;
}

export interface PoliticianDetail extends PoliticianSummary {
  committees: Array<{
    committeeId: string;
    name: string;
    chamber: Chamber;
    role: 'Chair' | 'Vice-Chair' | 'Member';
    session: string;
    jurisdiction: string;
    referredBillsCount: number;
  }>;
  sponsorships: Array<{
    billId: string;
    billNumber: string;
    session: string;
    title: string;
    stage: string;
    outcome: BillOutcome;
    outcomeDetail: string;
    role: string;
    influenceScore: number;
  }>;
  votes: Array<{
    id: string;
    billId: string;
    billNumber: string;
    session: string;
    billTitle: string;
    amendmentId?: string | null;
    motion: string;
    voteCast: 'Yea' | 'Nay' | 'PNV' | 'Absent';
    voteDate: string;
    partyLine: boolean;
  }>;
  contributions: Array<{
    id: string;
    donorId: string;
    donorName: string;
    sector: string;
    pacId: string;
    city: string;
    cycle: string;
    amount: number;
    filingDate: string;
  }>;
  sectorTotals: Array<{
    sector: string;
    total: number;
    count: number;
  }>;
  constituentLogs: ConstituentCommunication[];
}

export interface AlertRule {
  id: string;
  name: string;
  query: string;
  session: string;
  chamber: string;
  committee: string;
  politician: string;
  isActive: boolean;
  createdAt: string;
  matchCount: number;
}

export interface AlertEvent {
  id: string;
  ruleId: string;
  ruleName: string;
  billId: string;
  billNumber: string;
  session: string;
  billTitle: string;
  amendmentId?: string | null;
  matchType: 'bill' | 'amendment';
  snippet: string;
  triggeredAt: string;
  isRead: boolean;
}

export type NetworkLayer = 'sponsorship' | 'companion' | 'committee' | 'public';

export interface NetworkNode {
  id: string;
  kind: 'politician' | 'bill' | 'committee' | 'public_bloc';
  label: string;
  subtitle: string;
  party?: 'R' | 'D';
  chamber?: Chamber;
  session?: string;
  weight: number;
  entityId: string;
}

export interface NetworkEdge {
  id: string;
  source: string;
  target: string;
  layer: NetworkLayer;
  label: string;
  weight: number;
  meta?: string;
}

export interface NetworkGraph {
  nodes: NetworkNode[];
  edges: NetworkEdge[];
  focusLabel: string;
  totalMatchingBills: number;
  stats: {
    sponsorshipEdges: number;
    companionEdges: number;
    committeeEdges: number;
    publicEdges: number;
  };
}

export interface CommitteeReceptivityRow {
  committeeId: string;
  name: string;
  chamber: Chamber;
  chairName: string;
  referredBills: number;
  revisedAfterHearing: number;
  stalledWithOpposition: number;
  citizenSelfWitnesses: number;
  orgWitnesses: number;
  constituentVolume: number;
  receptivityScore: number;
  postureLabel: string;
}

export interface RepresentativeResponsivenessRow {
  politicianId: string;
  name: string;
  chamber: Chamber;
  party: 'R' | 'D';
  district: string;
  leadershipRole: string;
  crossAisleVotes: number;
  totalVotes: number;
  crossAislePct: number;
  citizenWitnessExposure: number;
  constituentContacts: number;
  topDonorSector: string;
  topSectorSharePct: number;
  responsivenessScore: number;
  responsivenessSignal: string;
}

export interface PolicyMalleabilityRow {
  domain: string;
  query: string;
  billCount: number;
  amendedRatePct: number;
  citizenForPct: number;
  citizenAgainstPct: number;
  constituentVolume: number;
  malleabilityLabel: string;
}

export interface ReceptivityReport {
  totals: {
    witnessRegistrations: number;
    citizenSelfCount: number;
    orgWitnessCount: number;
    constituentContacts: number;
  };
  committees: CommitteeReceptivityRow[];
  representatives: RepresentativeResponsivenessRow[];
  policies: PolicyMalleabilityRow[];
  recentCommunications: ConstituentCommunication[];
}

export interface SessionTrendPoint {
  session: string;
  label: string;
  years: string;
  totalBills: number;
}

export interface KeywordTrendSeries {
  keyword: string;
  query: string;
  totalHits: number;
  changeLabel: string;
  bySession: Array<{
    session: string;
    count: number;
  }>;
}

export interface OverviewResponse {
  totals: {
    bills: number;
    amendments: number;
    politicians: number;
    contributionsTotal: number;
    unreadAlerts: number;
    linksCount: number;
    rulesCount?: number;
    fiscalNotesParsed?: number;
    platformsCount?: number;
    planksCount?: number;
  };
  sessions: Array<{
    code: string;
    label: string;
    years: string;
    billCount: number;
    syncedAt: string | null;
  }>;
  influentialBills: BillSummary[];
  keywordTrends: KeywordTrendSeries[];
  committeeBottlenecks: Array<{
    name: string;
    chamber: Chamber;
    referredCount: number;
    reportedCount: number;
    passageRate: number;
  }>;
  topKeywords: Array<{ term: string; billCount: number }>;
}

export interface StatuteCodeInfo {
  code: string;
  zipCode: string;
  codeId: number;
  name: string;
  chapterCount: number;
  sectionCount: number;
  syncedAt: string | null;
}

export interface StatuteSectionSummary {
  id: string;
  code: string;
  codeName: string;
  chapter: string;
  chapterTitle: string;
  sectionNumber: string;
  sectionTitle: string;
  actsHistory: string;
  sessionsAmended: string[];
  lastAmendedSession: string;
  source: string;
  snippet?: string;
}

export interface StatuteSnapshot {
  id: string;
  sectionId: string;
  code: string;
  sectionNumber: string;
  snapshotDate: string;
  headerText: string;
  fullText: string;
  actsHistory: string;
  source: string;
  fetchedAt: string;
}

export interface StatuteSectionDetail extends StatuteSectionSummary {
  fullText: string;
  snapshots: StatuteSnapshot[];
  relatedBills: Array<{
    id: string;
    session: string;
    billNumber: string;
    title: string;
    stage: string;
  }>;
}

export interface TimelineCohortBill {
  id: string;
  billNumber: string;
  session: string;
  chamber: Chamber;
  title: string;
  stage: BillStage;
  outcome: BillOutcome;
  outcomeDetail: string;
  filedDate: string;
  lastActionDate: string;
  primaryAuthor: string;
  amendmentCount: number;
  roleInCohort: 'Vehicle / Enacted' | 'Advancing' | 'Stalled / Pending' | 'Pre-Filed';
}

export interface TimelineCohort {
  id: string;
  topicLabel: string;
  sharedBasis: string;
  earliestFiled: string;
  latestAction: string;
  bills: TimelineCohortBill[];
}

export interface TimelineConsolidation {
  id: string;
  stalledBillId: string;
  stalledBillNumber: string;
  stalledTitle: string;
  stalledDate: string;
  stalledStage: string;
  vehicleBillId: string;
  vehicleBillNumber: string;
  vehicleTitle: string;
  vehicleDate: string;
  vehicleStage: string;
  committee: string;
  basis: string;
  sharedStatutes: string[];
  addedLinePreviews: string[];
  addedCount: number;
  removedCount: number;
  analysisNote: string;
}

export interface TimelineEventItem {
  id: string;
  date: string;
  billId: string;
  billNumber: string;
  session: string;
  billTitle: string;
  stage: BillStage;
  committee: string;
  kind: 'filing' | 'hearing' | 'substitute' | 'stalled' | 'enacted' | 'action';
  track: 'focus' | 'cohort' | 'session';
  title: string;
  detail: string;
  witnessCount?: number;
  citizenSelfCount?: number;
  diffMeta?: {
    fromLabel: string;
    toLabel: string;
    addedCount: number;
    removedCount: number;
    addedLines: string[];
    removedLines: string[];
  };
  documentNote?: {
    docType: 'analysis' | 'fiscal_note';
    versionLabel: string;
    summary: string;
  };
  concurrentEventsCount: number;
}

export interface SessionTimelineResponse {
  session: string;
  focusBillId: string;
  totals: {
    billsEvaluated: number;
    cohortsDetected: number;
    consolidationsDetected: number;
    timelineEvents: number;
    concurrentWindows: number;
  };
  cohorts: TimelineCohort[];
  consolidations: TimelineConsolidation[];
  events: TimelineEventItem[];
  availableBills: Array<{ id: string; billNumber: string; session: string; title: string }>;
  availableCommittees: string[];
}

export interface ResearchToolTrace {
  id: string;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  durationMs: number;
  resultCount?: number;
}

export interface ResearchCitedBill {
  id: string;
  session: string;
  billNumber: string;
  title: string;
  chamber: Chamber;
  stage: string;
  outcome: BillOutcome;
  outcomeDetail: string;
  primaryAuthor: string;
  influenceScore: number;
}

export interface ResearchCitedPolitician {
  id: string;
  name: string;
  shortName: string;
  chamber: Chamber;
  party: 'R' | 'D' | '—';
  district: string;
  leadershipRole: string;
  score?: number;
  reason?: string;
}

export interface ResearchQueryRecord {
  id: string;
  question: string;
  sessionScope: string;
  answer: string;
  model: string;
  mode: 'llm_agent' | 'llm_grounded' | 'deterministic_fallback';
  warning?: string;
  toolCalls: ResearchToolTrace[];
  citedBills: ResearchCitedBill[];
  citedPoliticians: ResearchCitedPolitician[];
  createdAt: string;
}

export type AgencyRuleActionType =
  | 'Proposed'
  | 'Adopted'
  | 'Withdrawn'
  | 'Emergency'
  | 'Rule Review';

export interface RuleLinkedBill {
  billId: string;
  session: string;
  billNumber: string;
  title: string;
  stage: string;
  outcome: BillOutcome;
  outcomeDetail: string;
  primaryAuthor: string;
  biennialGrImpact: number | null;
  fiscalStatus: FiscalStatus;
  linkBasis: 'Explicit Bill Citation' | 'Shared Statutory Authority';
  matchedRef: string;
  confidence: number;
}

export interface AgencyRuleSummary {
  id: string;
  issueDate: string;
  volume: number;
  issueNumber: number;
  pageRange: string;
  actionType: AgencyRuleActionType;
  agencyName: string;
  tacTitle: string;
  tacCitation: string;
  title: string;
  summary: string;
  statutoryAuthority: string;
  fiscalNoteText: string;
  fiscalImpactAmount: number | null;
  governmentGrowthNote: string;
  citedBills: string[];
  statuteCodes: string[];
  sourceUrl: string;
  source: string;
  linkedBillsCount: number;
  linkedBillsPreview: Array<{
    billId: string;
    session: string;
    billNumber: string;
    linkBasis: 'Explicit Bill Citation' | 'Shared Statutory Authority';
  }>;
  snippet?: string;
}

export interface AgencyRuleDetail extends AgencyRuleSummary {
  fullText: string;
  createdAt: string;
  linkedBills: RuleLinkedBill[];
}

export interface TexRegSyncJob {
  id: string;
  status: 'running' | 'completed' | 'failed';
  fromDate: string;
  maxIssues: number;
  issuesDiscovered: number;
  issuesProcessed: number;
  rulesUpserted: number;
  billLinksCreated: number;
  currentIssue: string;
  message: string;
  startedAt: string;
  completedAt: string | null;
}

// ============================================================================
// PARTY PLATFORMS & POLITICAL TEXT SCALING (Wordscores, MARPOR RILE, Wordfish)
// ============================================================================

export type PlatformParty = 'Democratic' | 'Republican' | 'Other';
export type RileDirection = 'Right' | 'Left' | 'Neutral';
export type ScalingConfidenceTier = 'High' | 'Moderate' | 'Low';

export interface RileCategoryBreakdown {
  code: string;
  label: string;
  direction: 'Right' | 'Left';
  count: number;
  sharePct: number;
}

export interface DomainSalienceItem {
  domain: string;
  count: number;
  sharePct: number;
}

export interface WordscoreTermContribution {
  term: string;
  wordScore: number;
  count: number;
  contribution: number;
}

export interface MatchedPlatformPlank {
  plankId: string;
  platformId: string;
  party: PlatformParty;
  year: number;
  chapter: string;
  plankNumber: string;
  heading: string;
  excerpt: string;
  rileCode: string;
  texasDomain: string;
  similarityScore: number;
  sharedTerms: string[];
}

export interface WordscoresTextResult {
  rawWordscore: number;
  transformedWordscore: number;
  standardError: number;
  matchedTokens: number;
  totalTokens: number;
  overlapPct: number;
  confidenceTier: ScalingConfidenceTier;
  topDemTerms: WordscoreTermContribution[];
  topRepTerms: WordscoreTermContribution[];
}

export interface BillPlatformAlignment {
  entityType: 'bill' | 'rule';
  entityId: string;
  rawWordscore: number;
  transformedWordscore: number;
  standardError: number;
  matchedTokens: number;
  totalTokens: number;
  overlapPct: number;
  confidenceTier: ScalingConfidenceTier;
  topDemTerms: WordscoreTermContribution[];
  topRepTerms: WordscoreTermContribution[];
  matchedPlanks: MatchedPlatformPlank[];
  computedAt: string;
}

export interface PartyPlatformSummary {
  id: string;
  party: PlatformParty;
  year: number;
  title: string;
  sourceUrl: string;
  pageCount: number;
  wordCount: number;
  plankCount: number;
  rileScore: number;
  rileLogit: number;
  rileRightCount: number;
  rileLeftCount: number;
  rileNeutralCount: number;
  rileBreakdown: RileCategoryBreakdown[];
  domainSalience: DomainSalienceItem[];
  topTerms: Array<{ term: string; count: number; wordScore: number }>;
  syncedAt: string;
}

export interface PlatformPlank {
  id: string;
  platformId: string;
  party: PlatformParty;
  year: number;
  chapter: string;
  plankNumber: string;
  heading: string;
  body: string;
  wordCount: number;
  rileCode: string;
  rileLabel: string;
  rileDirection: RileDirection;
  texasDomain: string;
  sortOrder: number;
  snippet?: string;
}

export interface WordscoresEntityRow {
  entityType: 'bill' | 'rule';
  entityId: string;
  label: string;
  sessionOrDate: string;
  chamberOrAgency: string;
  title: string;
  authorOrCitation: string;
  stageOrAction: string;
  rawWordscore: number;
  transformedWordscore: number;
  standardError: number;
  matchedTokens: number;
  totalTokens: number;
  overlapPct: number;
  confidenceTier: ScalingConfidenceTier;
  topDemTerms: WordscoreTermContribution[];
  topRepTerms: WordscoreTermContribution[];
}

export interface WordscoresVocabEntry {
  term: string;
  demCount: number;
  repCount: number;
  demRelFreq: number;
  repRelFreq: number;
  wordScore: number;
  totalCount: number;
}

export interface WordfishDocumentEstimate {
  id: string;
  label: string;
  kind: 'platform_dem' | 'platform_rep' | 'platform_other' | 'bill' | 'rule';
  subtitle: string;
  omega: number;
  omegaSe: number;
  alpha: number;
  wordCount: number;
  entityId?: string;
}

export interface WordfishWordEstimate {
  term: string;
  beta: number;
  psi: number;
  totalCount: number;
}

export interface WordfishResult {
  mode: 'topic_corpus' | 'historical_platforms';
  domain: string;
  available: boolean;
  reason?: string;
  converged: boolean;
  iterations: number;
  docCount: number;
  vocabSize: number;
  documents: WordfishDocumentEstimate[];
  words: WordfishWordEstimate[];
  computedAt: string;
}

export interface PlatformsOverviewResponse {
  platforms: PartyPlatformSummary[];
  vocabStats: {
    totalTerms: number;
    scoredBillsCount: number;
    scoredRulesCount: number;
    highConfidenceBillsCount: number;
    demRawMean: number;
    repRawMean: number;
  };
  topDemTerms: WordscoresVocabEntry[];
  topRepTerms: WordscoresVocabEntry[];
  syncInProgress: boolean;
  availableDomains: string[];
  rileCategories: Array<{ code: string; label: string; direction: 'Right' | 'Left' }>;
}

