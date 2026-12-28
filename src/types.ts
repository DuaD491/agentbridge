export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type AstraEffort = 'low' | 'medium' | 'high';
export type AstraThrottleMode = 'alternate_model' | 'lower_effort';
export type ReviewerEffort = 'low' | 'medium' | 'high';
export type ReviewerEffortMode = 'exact' | 'downgraded' | 'higher_only' | 'fixed';

export interface AstraPlanTargetDecision {
  modelId: string;
  displayLabel: string;
  effort: AstraEffort;
  requestedModelId: string;
  requestedEffort: AstraEffort;
  throttleMode: AstraThrottleMode;
  throttleModelId: string;
  throttleEffort: AstraEffort;
  reserveActive: boolean;
  usedAlternateModel: boolean;
  usedLowerEffort: boolean;
  fallbackToPrimaryLow: boolean;
  fallbackReason: string | null;
  reason: string | null;
}

export type ReviewerStrategy = 'auto' | 'sonnet' | 'neon' | 'sol';
export type ReviewerFamily = 'sonnet' | 'neon' | 'sol';
export type QuotaPoolId = 'codex' | 'antigravity_claude' | 'antigravity_gemini';

export type IssueGravity = 'low' | 'medium' | 'high' | 'critical';
export type MaxGravity = 'none' | IssueGravity;

export type IssueCategory = 'task_inconsistency' | 'future_landmine';

export type IssueSubcategory =
  | 'spec_mismatch'
  | 'logic_bug'
  | 'concurrency_bug'
  | 'security'
  | 'error_handling'
  | 'regression'
  | 'missing_test'
  | 'style_or_nit';

export interface HeliumInstructions {
  objective: string;
  target_files: string[];
  invariants_to_preserve: string[];
  verification_commands: string[];
}

export interface SolVerificationSpec {
  effort?: ReasoningEffort;
  must_verify: string[];
  summary_instructions: string;
}

export type ReviewSkipSource = 'setting' | 'astra';

export interface EffectiveReviewDecision {
  runReview: boolean;
  skipSource: ReviewSkipSource | null;
  reason: string;
}

export interface AstraDelegation {
  task_title: string;
  review_needed?: boolean;
  review_reason?: string;
  helium_instructions: HeliumInstructions;
  sol_verification: SolVerificationSpec;
}

export interface AstraTurnOutput {
  mode: 'chat_only' | 'delegate_to_helium';
  chat_response: string;
  delegation: AstraDelegation | null;
}

export interface SolIssue {
  id: string;
  gravity: IssueGravity;
  category: IssueCategory;
  subcategory: IssueSubcategory;
  file: string;
  start_line: number;
  end_line: number;
  why_it_matters: string;
  suggested_fix: string;
}

export interface UpdatedDocEntry {
  file: string;
  summary: string;
  location_source: 'agents_md' | 'inferred';
}

export interface SolVerdictOutput {
  approved: boolean;
  max_gravity: MaxGravity;
  final_user_response: string | null;
  docs_updated: UpdatedDocEntry[];
  optional_low_notes: string[];
  rejection_headline: string | null;
  issues: SolIssue[];
}

export interface DiscoveredModel {
  id: string;
  displayName: string;
  provider: 'codex' | 'antigravity';
  description?: string;
  efforts?: string[];
  inputModalities?: Array<'text' | 'image' | 'audio'>;
  isDefault?: boolean;
}

export type AllowedImageMimeType = 'image/jpeg' | 'image/png';

export interface ImageAttachmentMetadata {
  id: string;
  name: string;
  mimeType: AllowedImageMimeType;
  byteLength: number;
  width: number;
  height: number;
}

export interface TransientImageAttachment extends ImageAttachmentMetadata {
  base64Data: string;
}

export interface GitWorkspaceDelta {
  changedFiles: string[];
  statusShort: string;
  diffText: string;
  untrackedSnapshots: Array<{ file: string; contentPreview: string }>;
  hadPreExistingDirtyFiles: boolean;
}

export interface QuotaExhaustionInfo {
  poolId: QuotaPoolId;
  provider: 'codex' | 'antigravity';
  reason: string;
  resetsAtIso: string | null;
  retryAfterMs: number | null;
  statusCode?: number | string | null;
}

export interface BlockedPoolState {
  poolId: QuotaPoolId;
  blockedAtMs: number;
  blockedUntilMs: number;
  resetsAtIso: string | null;
  retryAfterMs: number | null;
  reason: string;
  attemptCount: number;
}

export type QuotaWaitStage =
  | 'astra_planning'
  | 'astra_escalation'
  | 'helium_coding'
  | 'sol_reviewing'
  | 'sol_followup';

export interface QuotaWaitState {
  waitId: string;
  stage: QuotaWaitStage;
  affectedAgent: string;
  affectedPools: QuotaPoolId[];
  reason: string;
  nextRetryAtIso: string;
  resetsAtIso: string | null;
  attemptCount: number;
  sessionId: string;
  workspacePath: string;
  taskId: string | null;
  attachmentCount?: number;
}

export interface HeliumRunResult {
  conversationId: string | null;
  status: 'SUCCESS' | 'FAILED' | 'INTERRUPTED';
  responseText: string;
  durationSeconds: number;
  stepsSummary: string[];
  totalTokens?: number;
  rawError?: string;
  quotaExhausted?: QuotaExhaustionInfo;
}

export interface QuotaWindowStatus {
  window: '5h' | 'weekly';
  remainingPct: number;
  usedPct: number;
  resetsAtIso: string | null;
  windowDurationMins: number;
  burnRatio: number | null; // >1.0 means burning faster than linear reset pace
}

export interface PoolQuotaStatus {
  poolId: QuotaPoolId;
  label: string;
  sharedAccountPriority: boolean;
  modelsCovered: string;
  fiveHour: QuotaWindowStatus;
  weekly: QuotaWindowStatus;
  effectiveHeadroomPct: number;
  health: 'healthy' | 'conserving' | 'tight' | 'depleted' | 'unknown';
  available: boolean;
  lastUpdatedIso: string;
  error?: string;
}

export interface LiveQuotaSnapshot {
  fetchedAtIso: string;
  codex: PoolQuotaStatus;
  claude: PoolQuotaStatus;
  gemini: PoolQuotaStatus;
  bottleneckPool: QuotaPoolId;
  bottleneckWindow: '5h' | 'weekly';
  bottleneckSummary: string;
}

export interface UsagePolicyThresholds {
  codexSharedReserve5hPct: number;
  codexSharedReserveWeeklyPct: number;
  codexPriorityMarginPct: number;
  sonnetMin5hPct: number;
  sonnetMinWeeklyPct: number;
  neonMin5hForHeliumReservePct: number;
  neonMinWeeklyPct: number;
}

export interface ReviewerRoutingDecision {
  strategy: ReviewerStrategy;
  family: ReviewerFamily;
  provider: 'antigravity' | 'codex';
  modelId: string;
  displayLabel: string;
  effort: ReasoningEffort;
  requestedEffort?: ReviewerEffort;
  effortMode?: ReviewerEffortMode;
  effortNote?: string;
  reason: string;
  bottleneckPool: QuotaPoolId;
  quotaAtDecision: {
    codex5h: number;
    codexWeekly: number;
    claude5h: number;
    claudeWeekly: number;
    gemini5h: number;
    geminiWeekly: number;
  };
}

export type OrchestratorPhase =
  | 'idle'
  | 'astra_planning'
  | 'helium_coding'
  | 'sol_reviewing'
  | 'waiting_for_quota'
  | 'awaiting_intervention'
  | 'sol_followup';

export interface ChatTimelineEntry {
  id: string;
  timestamp: string;
  role: 'user' | 'astra' | 'helium' | 'sol' | 'system';
  kind:
    | 'message'
    | 'plan_handoff'
    | 'helium_report'
    | 'helium_final'
    | 'sol_approved'
    | 'sol_rejected'
    | 'status';
  title?: string;
  markdown: string;
  model?: string;
  reviewerLabel?: string;
  routingReason?: string;
  effort?: string;
  planningEffort?: string;
  taskId?: string;
  optionalNotes?: string[];
  docsUpdated?: UpdatedDocEntry[];
  verdict?: SolVerdictOutput;
  diffPreview?: string;
  reviewSkipped?: boolean;
  reviewSkipSource?: ReviewSkipSource;
  reviewSkipReason?: string;
  attachments?: ImageAttachmentMetadata[];
}

export type InterventionTarget = 'helium' | 'astra' | 'sol' | 'override';

export interface ActiveTaskContext {
  taskId: string;
  workspacePath: string;
  originalUserPrompt: string;
  delegation: AstraDelegation;
  reviewDecision: EffectiveReviewDecision;
  heliumConversationId: string | null;
  lastHeliumResult: HeliumRunResult | null;
  lastGitDelta: GitWorkspaceDelta | null;
  reviewerProvider: 'codex' | 'antigravity';
  reviewerFamily: ReviewerFamily;
  reviewerModelId: string;
  reviewerDisplayLabel: string;
  solThreadId: string | null;
  agyReviewConversationId: string | null;
  lastSolVerdict: SolVerdictOutput | null;
  revisionCount: number;
}

export type ProjectMemoryCategory =
  | 'requirement'
  | 'decision'
  | 'convention'
  | 'verification_command';

export interface ProjectMemoryEntry {
  id: string;
  category: ProjectMemoryCategory;
  text: string;
  source: 'user' | 'proposal_confirmed';
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMemoryWorkspaceRecord {
  workspaceKey: string;
  workspacePath: string;
  entries: ProjectMemoryEntry[];
  updatedAt: string;
}

export interface PendingMemoryProposal {
  id: string;
  workspacePath: string;
  action: 'add' | 'replace';
  category: ProjectMemoryCategory;
  text: string;
  targetEntryId?: string;
  reason?: string;
  proposedBy: 'astra' | 'reviewer' | 'helium';
  createdAt: string;
}

export type TaskLifecycleStatus =
  | 'planning'
  | 'implementing'
  | 'reviewing'
  | 'awaiting_intervention'
  | 'approved_first_pass'
  | 'approved_after_revisions'
  | 'completed_no_review'
  | 'overridden'
  | 'aborted'
  | 'interrupted';

export type FindingStatus = 'open' | 'addressed_claimed' | 'resolved' | 'overridden' | 'superseded';

export interface TaskDecisionEntry {
  at: string;
  source: 'astra' | 'user' | 'reviewer' | 'system';
  summary: string;
}

export interface TaskTestEvidenceEntry {
  at: string;
  attemptNumber: number;
  provenance: 'helium_reported' | 'reviewer_verified' | 'not_run' | 'unknown';
  commandOrSummary: string;
  outcome: 'passed' | 'failed' | 'unverified';
}

export interface TaskReviewFindingRecord {
  id: string;
  attemptNumber: number;
  reviewerLabel: string;
  gravity: IssueGravity;
  category: IssueCategory;
  subcategory: IssueSubcategory;
  file: string;
  startLine: number;
  endLine: number;
  whyItMatters: string;
  suggestedFix: string;
  status: FindingStatus;
  resolutionNote?: string;
}

export interface TaskFixEntry {
  at: string;
  attemptNumber: number;
  modelId: string;
  status: 'SUCCESS' | 'FAILED' | 'INTERRUPTED';
  provenance: 'helium_reported';
  summary: string;
  changedFiles: string[];
  hadQuotaFallback?: boolean;
}

export interface TaskReviewPassSummary {
  attemptNumber: number;
  at: string;
  reviewerFamily: ReviewerFamily;
  reviewerModelId: string;
  reviewerLabel: string;
  effort: string;
  approved: boolean;
  maxGravity: MaxGravity;
  headline: string | null;
  diffTruncated?: boolean;
  changedFiles: string[];
  usedQuotaFallback?: boolean;
  provenance: 'reviewer_verified';
}

export interface TaskRecord {
  taskId: string;
  workspacePath: string;
  title: string;
  status: TaskLifecycleStatus;
  createdAt: string;
  updatedAt: string;
  originalUserPrompt: string;
  currentRequest: string;
  objective: string;
  targetFiles: string[];
  invariants: string[];
  verificationCommands: string[];
  acceptanceCriteria: string[];
  reviewDecision: EffectiveReviewDecision;
  revisionCount: number;
  decisions: TaskDecisionEntry[];
  changedFiles: string[];
  testEvidence: TaskTestEvidenceEntry[];
  findings: TaskReviewFindingRecord[];
  fixes: TaskFixEntry[];
  reviewPasses: TaskReviewPassSummary[];
  lastVerdictSummary: string | null;
  lastDiffPreview: string | null;
  evidenceFreshness: 'fresh_diff_attached' | 'prior_session_snapshot' | 'no_diff_yet';
  heliumConversationId: string | null;
  lastReviewerProvider: 'codex' | 'antigravity' | null;
  lastReviewerFamily: ReviewerFamily | null;
  lastReviewerModelId: string | null;
  lastReviewerDisplayLabel: string | null;
  lastSolThreadId: string | null;
  lastAgyReviewConversationId: string | null;
  interruptedByReload?: boolean;
}

export interface TaskHistorySummaryItem {
  taskId: string;
  title: string;
  status: TaskLifecycleStatus;
  revisionCount: number;
  changedFilesCount: number;
  openFindingsCount: number;
  updatedAt: string;
  interruptedByReload: boolean;
}

export interface SessionUsageRecord {
  id: string;
  workspacePath: string;
  startedAt: string;
  lastActiveAt: string;
  promptCount: number;
  delegatedTasksCount: number;
  codexAstraTurns: number;
  heliumRuns: number;
  sonnetReviews: number;
  neonReviews: number;
  solReviews: number;
  codexReviewsOffloaded: number;
  startCodex5hPct: number | null;
  latestCodex5hPct: number | null;
  dominantBottleneck: string;
}

export interface RoutingDecisionLogRecord {
  id: string;
  sessionId: string;
  taskId: string | null;
  createdAt: string;
  strategy: string;
  chosenFamily: ReviewerFamily;
  chosenModel: string;
  effort: string;
  reason: string;
  bottleneckPool: QuotaPoolId;
  codex5hPct: number;
  codexWeeklyPct: number;
  claude5hPct: number;
  claudeWeeklyPct: number;
  gemini5hPct: number;
  geminiWeeklyPct: number;
}

export type UsageTurnRole =
  | 'astra_planning'
  | 'astra_throttle'
  | 'astra_planning_fallback'
  | 'astra_escalation'
  | 'astra_escalation_throttle'
  | 'astra_escalation_fallback'
  | 'helium_coding'
  | 'helium_fallback'
  | 'review'
  | 'review_fallback'
  | 'sol_followup'
  | 'sol_followup_fallback';

export type UsageTurnOutcome =
  | 'success'
  | 'provider_error'
  | 'quota_rejected'
  | 'cancelled'
  | 'incomplete';

export interface PoolWindowReading {
  valid: boolean;
  remainingPct: number | null;
  resetsAtIso: string | null;
  windowDurationMins: number | null;
  bucketId: string | null;
  error?: string;
}

export interface PoolMeasurementSnapshot {
  poolId: QuotaPoolId;
  provider: 'codex' | 'antigravity';
  fetchedAtMs: number;
  fiveHour: PoolWindowReading;
  weekly: PoolWindowReading;
  accountKey: string | null;
}

export interface UsageJournalRecord {
  version: 1;
  id: string;
  pid: number;
  collectorId: string;
  poolId: QuotaPoolId;
  accountKey: string | null;
  provider: 'codex' | 'antigravity';
  role: UsageTurnRole;
  stage: 'astra_planning' | 'astra_escalation' | 'helium_coding' | 'sol_reviewing' | 'sol_followup';
  modelId: string;
  modelLabel: string | null;
  effort: string | null;
  reviewerFamily: ReviewerFamily | null;
  isThrottlePlanner: boolean;
  usedFallback: boolean;
  status: 'in_flight' | 'completed';
  outcome: UsageTurnOutcome | null;
  startedAtMs: number;
  endedAtMs: number | null;
  providerCallStartedAtMs: number | null;
  providerCallEndedAtMs: number | null;
  beforeSnapshot: PoolMeasurementSnapshot | null;
  afterSnapshot: PoolMeasurementSnapshot | null;
}

export interface ModelWindowUsageStats {
  meanDeltaPct: number | null;
  sampleCount: number;
  zeroDeltaCount: number;
  excludedOverlap: number;
  excludedUnknown: number;
  excludedResetOrMismatch: number;
  excludedIncreasing: number;
}

export interface ModelQuotaUsageGroup {
  key: string;
  role: UsageTurnRole;
  roleLabel: string;
  poolId: QuotaPoolId;
  provider: 'codex' | 'antigravity';
  modelId: string;
  modelLabel: string | null;
  effort: string | null;
  reviewerFamily: ReviewerFamily | null;
  isThrottlePlanner: boolean;
  usedFallback: boolean;
  accountScope: 'known' | 'conservative_shared';
  totalAttempts: number;
  successTurns: number;
  inFlightTurns: number;
  incompleteTurns: number;
  providerErrorTurns: number;
  quotaRejectedTurns: number;
  cancelledTurns: number;
  overlapExcludedTurns: number;
  fiveHour: ModelWindowUsageStats;
  weekly: ModelWindowUsageStats;
}

export interface ModelQuotaUsageSummary {
  available: boolean;
  unavailableReason: string | null;
  journalPath: string;
  totalRecords: number;
  activeInFlightCount: number;
  incompleteRecordCount: number;
  corruptRecordCount: number;
  excludedOverlapTotal: number;
  hasUnknownAccountScope: boolean;
  retentionMaxRecords: number;
  retentionMaxAgeDays: number;
  staleInFlightMinutes: number;
  groups: ModelQuotaUsageGroup[];
}

export interface TelemetrySummary {
  totalTasks: number;
  approvedFirstPass: number;
  approvedAfterRevisions: number;
  overriddenByUser: number;
  completedWithoutReview: number;
  skippedBySetting: number;
  skippedByAstra: number;
  totalSolReviews: number;
  reviewsWithCaughtIssues: number;
  solCatchRatePct: number;
  firstPassApprovalRatePct: number;
  overrideFalsePositivePct: number;
  codexReviewsOffloadedCount: number;
  reviewerFamilyBreakdown: Array<{
    family: string;
    reviews: number;
    caught: number;
  }>;
  bottleneckBreakdown: Array<{
    pool: string;
    occurrences: number;
    sharePct: number;
  }>;
  gravityCounts: Record<IssueGravity, number>;
  categoryCounts: Record<IssueCategory, number>;
  effortStats: Array<{
    effort: string;
    reviews: number;
    caught: number;
  }>;
  recentSessions: SessionUsageRecord[];
  recentRoutingDecisions: RoutingDecisionLogRecord[];
  recentSuccessfulPrompts: Array<{
    id: string;
    taskId: string;
    createdAt: string;
    userPrompt: string;
    taskTitle: string;
    heliumObjective: string;
    solEffort: string;
    reviewerModel: string;
    passedFirstTry: boolean;
    revisionsNeeded: number;
    approvedSummary: string;
  }>;
  recentCaughtIssues: Array<{
    id: string;
    taskId: string;
    createdAt: string;
    taskTitle: string;
    reviewerModel: string;
    gravity: IssueGravity;
    category: IssueCategory;
    subcategory: IssueSubcategory;
    file: string;
    startLine: number;
    whyItMatters: string;
    userOverrode: boolean;
  }>;
  modelQuotaUsage?: ModelQuotaUsageSummary;
}
