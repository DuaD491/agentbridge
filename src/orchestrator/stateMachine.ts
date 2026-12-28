import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import type {
  CodexThreadMessage,
  CodexThreadSummary,
} from '../drivers/codexAppServer.js';
import type { AntigravityReviewResult } from '../drivers/antigravityHelium.js';
import {
  captureBaselineSnapshot,
  capturePostHeliumDelta,
  type WorkspaceSnapshot,
} from '../drivers/gitSnapshot.js';
import type { TelemetryStore } from '../telemetry/store.js';
import {
  buildImageTurnPromptNote,
  formatAttachmentSummaryLine,
  isCodexModelImageCapable,
  redactImageDataUrls,
  toImageAttachmentMetadata,
  validateIncomingImageAttachments,
} from '../chat/imageAttachments.js';
import type {
  ActiveTaskContext,
  AstraDelegation,
  AstraEffort,
  AstraThrottleMode,
  AstraTurnOutput,
  ChatTimelineEntry,
  DiscoveredModel,
  EffectiveReviewDecision,
  GitWorkspaceDelta,
  HeliumRunResult,
  ImageAttachmentMetadata,
  InterventionTarget,
  LiveQuotaSnapshot,
  OrchestratorPhase,
  PendingMemoryProposal,
  ProjectMemoryCategory,
  QuotaExhaustionInfo,
  QuotaPoolId,
  QuotaWaitStage,
  QuotaWaitState,
  ReasoningEffort,
  ReviewerEffort,
  ReviewerEffortMode,
  ReviewerFamily,
  ReviewerRoutingDecision,
  ReviewerStrategy,
  SolVerdictOutput,
  TaskRecord,
  TransientImageAttachment,
  UsageJournalRecord,
  UsagePolicyThresholds,
  UsageTurnOutcome,
  UsageTurnRole,
} from '../types.js';
import {
  ActiveUsageManager,
  computeQuotaBackoffMs,
  DEFAULT_REVIEWER_PRIORITY_ORDER,
  DEFAULT_USAGE_THRESHOLDS,
  detectModelEffortTier,
  formatReviewerEffortLabel,
  getReviewerEffortTelemetryValue,
  getReviewerPoolId,
  normalizeReviewerPriorityOrder,
} from '../usage/usageManager.js';
import {
  inferQuotaPoolForModel,
  isCancellationError,
  isQuotaExhaustedError,
} from '../usage/quotaError.js';
import {
  AgentPromptRole,
  DEFAULT_AGENT_PROMPTS,
  PromptStore,
} from '../prompts/promptStore.js';
import type { ChatSessionStore, SavedSessionSummary } from '../sessions/chatSessionStore.js';
import {
  canonicalizeWorkspacePath,
  extractMemoryProposals,
  MAX_MEMORY_PROPOSALS,
  ProjectMemoryStore,
} from '../sessions/projectMemory.js';
import {
  appendTaskDecision,
  createTaskRecord,
  markTaskAborted,
  markTaskCompletedNoReview,
  markTaskInterrupted,
  markTaskOverridden,
  MAX_TASK_RECORDS_PER_SESSION,
  normalizeTaskRecords,
  projectContextForAstra,
  projectContextForHelium,
  projectContextForReviewer,
  projectContextForReviewerFollowup,
  recordTaskFixAttempt,
  recordTaskReviewOutcome,
  summarizeTaskRecordsForUi,
  updateTaskFromPlan,
} from '../sessions/taskHistory.js';
import {
  ASTRA_TURN_JSON_SCHEMA,
  buildHeliumPrompt,
  buildSolReviewPrompt,
  clampAstraEffort,
  clampAstraTurnOutputEffort,
  DEFAULT_ASTRA_THROTTLE_MODEL,
  isAboveHighEffort,
  isAboveHighModelVariant,
  isValidAstraTurnOutput,
  normalizeAstraThrottleEffort,
  normalizeAstraThrottleMode,
  normalizeReviewerEffort,
  parseHeliumReviewEscalation,
  resolveAstraReviewDecision,
  SOL_VERDICT_JSON_SCHEMA,
} from './schemas.js';

export interface ICodexDriver {
  listModels(): Promise<DiscoveredModel[]>;
  startThread(opts: {
    model: string;
    cwd: string;
    ephemeral?: boolean;
    sandbox?: 'read-only' | 'workspace-write';
    developerInstructions?: string;
  }): Promise<string>;
  resumeThread?(opts: {
    threadId: string;
    cwd?: string;
    model?: string;
    sandbox?: 'read-only' | 'workspace-write';
    developerInstructions?: string;
  }): Promise<string>;
  listThreads?(limit?: number): Promise<CodexThreadSummary[]>;
  readThread?(threadId: string): Promise<{
    summary: CodexThreadSummary;
    messages: CodexThreadMessage[];
  }>;
  isThreadLoaded?(threadId: string): boolean;
  runTurn<T = string>(opts: {
    threadId: string;
    text: string;
    images?: TransientImageAttachment[];
    model?: string;
    effort?: ReasoningEffort;
    cwd?: string;
    allowWorkspaceWrite?: boolean;
    outputSchema?: Record<string, unknown>;
    onProgress?: (statusText: string) => void;
    signal?: AbortSignal;
  }): Promise<{ turnId: string; rawText: string; parsed: T; durationMs: number | null }>;
  dispose(): void;
}

export interface IHeliumDriver {
  listModels(): Promise<DiscoveredModel[]>;
  runHelium(opts: {
    prompt: string;
    cwd: string;
    model: string;
    resumeConversationId?: string | null;
    skipPermissions?: boolean;
    onProgress?: (statusText: string) => void;
    signal?: AbortSignal;
  }): Promise<HeliumRunResult>;
  runReview?<T = string>(opts: {
    prompt: string;
    cwd: string;
    model: string;
    allowDocEdits?: boolean;
    skipPermissions?: boolean;
    jsonSchema?: Record<string, unknown>;
    resumeConversationId?: string | null;
    onProgress?: (statusText: string) => void;
    signal?: AbortSignal;
  }): Promise<AntigravityReviewResult<T>>;
}

export interface BridgeConfig {
  astraModel: string;
  astraEffort: ReasoningEffort;
  astraThrottleMode: AstraThrottleMode;
  astraThrottleModel: string;
  astraThrottleEffort: AstraEffort;
  heliumModel: string;
  reviewPassEnabled: boolean;
  reviewerEffort: ReviewerEffort;
  reviewerStrategy: ReviewerStrategy;
  reviewerPriorityOrder: ReviewerFamily[];
  solModel: string;
  heliumSkipPermissions: boolean;
  thresholds: UsagePolicyThresholds;
}

export interface GitSnapshotHooks {
  captureBaseline: typeof captureBaselineSnapshot;
  captureDelta: typeof capturePostHeliumDelta;
}

const MAX_SAFE_TIMER_MS = 2_147_483_647;
const USAGE_MEASUREMENT_TIMEOUT_MS = 4_000;

const REVIEWER_FOLLOWUP_MODE_INSTRUCTIONS = [
  '[AgentBridge Follow-Up Mode — Read-Only Q&A]',
  'This turn is a read-only follow-up question about the prior review, NOT a new verification pass.',
  'Answer the user\'s question directly in clear Markdown.',
  'Do NOT issue a new approval or rejection verdict, do NOT output a JSON verdict schema, and do NOT edit any files or documentation.',
].join('\n');

interface RunContext {
  generation: number;
  sessionId: string;
  workspacePath: string;
  signal: AbortSignal;
}

function isThreadUnavailableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:not\s*found|missing|no\s+such|unknown\s+thread|does\s+not\s+exist|expired|purged|invalid\s+thread|unavailable|closed|archived)\b/i.test(msg);
}

type PendingStageResume =
  | {
      stage: 'astra_planning';
      waitState: QuotaWaitState;
      userText: string;
      images?: TransientImageAttachment[];
      drainedNotes: string[];
      effectiveWorkspace: string;
      lastReason: string;
      incompatiblePools?: QuotaPoolId[];
      incompatibleModels?: string[];
    }
  | {
      stage: 'astra_escalation';
      waitState: QuotaWaitState;
      taskId: string;
      userNote: string;
      images?: TransientImageAttachment[];
      lastReason: string;
      incompatiblePools?: QuotaPoolId[];
      incompatibleModels?: string[];
    }
  | {
      stage: 'helium_coding';
      waitState: QuotaWaitState;
      taskId: string;
      revisionFeedback?: string;
      baseline: WorkspaceSnapshot;
      hadQuotaFailure: boolean;
      lastFailedModel: string | null;
      lastReason: string;
    }
  | {
      stage: 'sol_reviewing';
      waitState: QuotaWaitState;
      taskId: string;
      heliumResult: HeliumRunResult;
      gitDelta: GitWorkspaceDelta;
      attemptNumber: number;
      lastReason: string;
    }
  | {
      stage: 'sol_followup';
      waitState: QuotaWaitState;
      taskId: string;
      question: string;
      lastReason: string;
    };

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;
type PendingStageResumeInput = DistributiveOmit<PendingStageResume, 'waitState'>;

function formatShortTime(iso: string | null): string {
  if (!iso) return 'unknown';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export class AgentBridgeOrchestrator extends EventEmitter {
  private codex: ICodexDriver;
  private helium: IHeliumDriver;
  private telemetry: TelemetryStore;
  private usageManager?: ActiveUsageManager;
  private sessionStore?: ChatSessionStore;
  private projectMemoryStore?: ProjectMemoryStore;
  private getConfig: () => BridgeConfig;
  private getDiscoveredModels: () => { codexModels: DiscoveredModel[]; heliumModels: DiscoveredModel[] };
  private enforceVerifiedCatalog: boolean;
  private gitHooks: GitSnapshotHooks;
  private getPrompt: (role: AgentPromptRole) => string;
  private now: () => number;
  private setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private astraPromptHash: string | null = null;

  private sessionId: string = crypto.randomUUID();
  private sessionTitle = 'New Chat';
  private sessionCreatedAt: string = new Date().toISOString();
  private phase: OrchestratorPhase = 'idle';
  private liveActivity = '';
  private timeline: ChatTimelineEntry[] = [];
  private astraThreadId: string | null = null;
  private astraWorkspacePath: string | null = null;
  private pendingAstraSyncNotes: string[] = [];

  private activeTask: ActiveTaskContext | null = null;
  private activeTaskRecordId: string | null = null;
  private taskRecords: TaskRecord[] = [];
  private pendingMemoryProposals: PendingMemoryProposal[] = [];
  private lastSolReviewId: string | null = null;
  private lastRoutingDecision: ReviewerRoutingDecision | null = null;
  private reviewerPromptHashes = new Map<string, string>();
  private abortController: AbortController | null = null;
  private quotaWait: QuotaWaitState | null = null;
  private pendingResume: PendingStageResume | null = null;
  private quotaWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private runGeneration = 0;
  private isResumingFromWait = false;
  private isDisposed = false;

  constructor(params: {
    codex: ICodexDriver;
    helium: IHeliumDriver;
    telemetry: TelemetryStore;
    usageManager?: ActiveUsageManager;
    sessionStore?: ChatSessionStore;
    projectMemoryStore?: ProjectMemoryStore;
    getConfig: () => Partial<BridgeConfig> & Pick<BridgeConfig, 'astraModel' | 'astraEffort' | 'heliumModel' | 'solModel' | 'heliumSkipPermissions'>;
    getDiscoveredModels?: () => { codexModels: DiscoveredModel[]; heliumModels: DiscoveredModel[] };
    gitHooks?: GitSnapshotHooks;
    getPrompt?: (role: AgentPromptRole) => string;
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  }) {
    super();
    this.getPrompt = params.getPrompt ?? ((role) => DEFAULT_AGENT_PROMPTS[role]);
    this.codex = params.codex;
    this.helium = params.helium;
    this.telemetry = params.telemetry;
    this.usageManager = params.usageManager;
    this.sessionStore = params.sessionStore;
    this.projectMemoryStore = params.projectMemoryStore;
    this.getDiscoveredModels =
      params.getDiscoveredModels ?? (() => ({ codexModels: [], heliumModels: [] }));
    // When a model discovery source is wired in, strictly restrict recovery & reviewer dispatch
    // to confirmed catalog models so unverified hardcoded IDs are never dispatched.
    this.enforceVerifiedCatalog = Boolean(params.getDiscoveredModels);
    this.now = params.now ?? (() => Date.now());
    this.setTimer = params.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = params.clearTimer ?? ((handle) => clearTimeout(handle));
    this.getConfig = () => {
      const raw = params.getConfig();
      return {
        ...raw,
        astraEffort: clampAstraEffort(raw.astraEffort),
        astraThrottleMode: normalizeAstraThrottleMode(raw.astraThrottleMode),
        astraThrottleModel:
          typeof raw.astraThrottleModel === 'string' && raw.astraThrottleModel.trim()
            ? raw.astraThrottleModel.trim()
            : DEFAULT_ASTRA_THROTTLE_MODEL,
        astraThrottleEffort: normalizeAstraThrottleEffort(raw.astraThrottleEffort),
        reviewPassEnabled: raw.reviewPassEnabled ?? true,
        reviewerEffort: normalizeReviewerEffort(raw.reviewerEffort),
        reviewerStrategy: raw.reviewerStrategy ?? 'auto',
        reviewerPriorityOrder: normalizeReviewerPriorityOrder(
          raw.reviewerPriorityOrder ?? DEFAULT_REVIEWER_PRIORITY_ORDER
        ),
        thresholds: {
          ...DEFAULT_USAGE_THRESHOLDS,
          ...(raw.thresholds || {}),
        },
      };
    };
    this.gitHooks = params.gitHooks ?? {
      captureBaseline: captureBaselineSnapshot,
      captureDelta: capturePostHeliumDelta,
    };
  }

  public dispose(): void {
    this.isDisposed = true;
    this.reviewerPromptHashes.clear();
    this.clearQuotaWait();
    this.cancelActiveRun(true);
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  private isRunActive(ctx: RunContext): boolean {
    if (this.isDisposed) return false;
    if (ctx.generation !== this.runGeneration) return false;
    if (ctx.sessionId !== this.sessionId) return false;
    if (ctx.signal.aborted) return false;
    if (this.astraWorkspacePath && ctx.workspacePath && this.astraWorkspacePath !== ctx.workspacePath) {
      return false;
    }
    return true;
  }

  public getStateSnapshot() {
    const cfg = this.getConfig();
    const cachedQuota = this.usageManager?.getCachedSnapshot() ?? null;
    const discovered = this.getDiscoveredModels();
    const previewRouting =
      cfg.reviewPassEnabled && cachedQuota
        ? this.usageManager!.selectEligibleReviewerFromSnapshot({
            snapshot: cachedQuota,
            requestedEffort: cfg.reviewerEffort,
            strategy: cfg.reviewerStrategy,
            reviewerPriorityOrder: cfg.reviewerPriorityOrder,
            configuredSolModel: cfg.solModel,
            thresholds: cfg.thresholds,
            discoveredAntigravityModels: discovered.heliumModels,
            discoveredCodexModels: discovered.codexModels,
            requireVerifiedCatalog: this.enforceVerifiedCatalog,
            nowMs: this.now(),
          })
        : null;
    const codexPoolExhausted =
      cachedQuota && this.usageManager
        ? this.usageManager.isPoolConfirmedExhausted('codex', cachedQuota, this.now())
        : false;
    const previewAstraPlan = this.usageManager
      ? this.usageManager.resolveAstraPlanTarget({
          primaryModel: cfg.astraModel,
          primaryEffort: cfg.astraEffort,
          throttleMode: cfg.astraThrottleMode,
          throttleModel: cfg.astraThrottleModel,
          throttleEffort: cfg.astraThrottleEffort,
          snapshot: cachedQuota,
          thresholds: cfg.thresholds,
          discoveredCodexModels: discovered.codexModels,
        })
      : null;

    return {
      sessionId: this.sessionId,
      sessionTitle: this.sessionTitle,
      sessionWorkspacePath: this.astraWorkspacePath,
      phase: this.phase,
      liveActivity: this.liveActivity,
      timeline: this.timeline,
      quotaSnapshot: cachedQuota,
      quotaWait: this.quotaWait,
      blockedPools: this.usageManager ? this.usageManager.getBlockedPools(this.now()) : [],
      codexPoolExhausted,
      previewAstraPlan,
      previewRouting,
      lastRoutingDecision: this.lastRoutingDecision,
      memory: this.getMemoryState(),
      activeTask: this.activeTask
        ? {
            taskId: this.activeTask.taskId,
            taskTitle: this.activeTask.delegation.task_title,
            solEffort: cfg.reviewerEffort,
            reviewDecision: this.activeTask.reviewDecision,
            reviewerLabel: this.activeTask.reviewerDisplayLabel,
            reviewerFamily: this.activeTask.reviewerFamily,
            revisionCount: this.activeTask.revisionCount,
            verdict: this.activeTask.lastSolVerdict,
            changedFiles: this.activeTask.lastGitDelta?.changedFiles ?? [],
          }
        : null,
      config: cfg,
    };
  }

  private getPhase(): OrchestratorPhase {
    return this.phase;
  }

  private setPhase(phase: OrchestratorPhase, activity = ''): void {
    this.phase = phase;
    this.liveActivity = activity;
    this.emit('stateChanged', this.getStateSnapshot());
  }

  private setActivity(activity: string): void {
    this.liveActivity = activity;
    this.emit('stateChanged', this.getStateSnapshot());
  }

  private pushTimeline(entry: Omit<ChatTimelineEntry, 'id' | 'timestamp'>): ChatTimelineEntry {
    const safeAttachments: ImageAttachmentMetadata[] | undefined =
      Array.isArray(entry.attachments) && entry.attachments.length > 0
        ? entry.attachments.map(toImageAttachmentMetadata)
        : undefined;
    const full: ChatTimelineEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
      ...(safeAttachments ? { attachments: safeAttachments } : {}),
    };
    if (!safeAttachments) {
      delete full.attachments;
    }
    this.timeline.push(full);
    if (entry.role === 'user' && this.sessionTitle === 'New Chat') {
      const cleaned = entry.markdown.replace(/\s+/g, ' ').trim();
      if (cleaned) {
        this.sessionTitle = cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
      } else if (safeAttachments && safeAttachments.length > 0) {
        this.sessionTitle =
          safeAttachments.length === 1
            ? `Image: ${safeAttachments[0].name}`.slice(0, 64)
            : `${safeAttachments.length} images`;
      }
    }
    this.persistCurrentSession();
    this.emit('stateChanged', this.getStateSnapshot());
    return full;
  }

  private persistCurrentSession(): void {
    if (!this.sessionStore) return;
    if (this.timeline.length === 0 && !this.astraThreadId && this.taskRecords.length === 0) return;
    this.sessionStore.upsert({
      sessionId: this.sessionId,
      title: this.sessionTitle,
      workspacePath: this.astraWorkspacePath || '',
      astraThreadId: this.astraThreadId,
      astraPromptHash: this.astraPromptHash,
      pendingAstraSyncNotes: [...this.pendingAstraSyncNotes],
      timeline: [...this.timeline],
      taskRecords: this.taskRecords.slice(-MAX_TASK_RECORDS_PER_SESSION),
      activeTaskId: this.activeTask?.taskId ?? this.activeTaskRecordId ?? null,
      createdAt: this.sessionCreatedAt,
      updatedAt: new Date().toISOString(),
    });
  }

  private getProjectMemoryBlock(workspacePath: string | null | undefined): string | null {
    if (!this.projectMemoryStore) return null;
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) return null;
    return this.projectMemoryStore.formatForPrompt(canonical);
  }

  private getTaskRecord(taskId: string | null | undefined): TaskRecord | null {
    if (!taskId) return null;
    return this.taskRecords.find((r) => r.taskId === taskId) ?? null;
  }

  private upsertTaskRecord(record: TaskRecord): void {
    const idx = this.taskRecords.findIndex((r) => r.taskId === record.taskId);
    if (idx >= 0) {
      this.taskRecords[idx] = record;
    } else {
      this.taskRecords.push(record);
    }
    if (this.taskRecords.length > MAX_TASK_RECORDS_PER_SESSION) {
      this.taskRecords = this.taskRecords.slice(-MAX_TASK_RECORDS_PER_SESSION);
    }
  }

  private stageMemoryProposalsFromText(
    rawText: string,
    workspacePath: string,
    proposedBy: 'astra' | 'reviewer' | 'helium'
  ): string {
    const extracted = extractMemoryProposals(rawText);
    if (extracted.proposals.length > 0) {
      const canonical = canonicalizeWorkspacePath(workspacePath);
      if (canonical) {
        const nowIso = new Date().toISOString();
        for (const p of extracted.proposals) {
          const dup = this.pendingMemoryProposals.some(
            (existing) =>
              existing.workspacePath === canonical &&
              existing.category === p.category &&
              existing.text.toLowerCase() === p.text.toLowerCase() &&
              existing.action === p.action
          );
          if (dup) continue;
          this.pendingMemoryProposals.push({
            id: crypto.randomUUID().slice(0, 12),
            workspacePath: canonical,
            action: p.action,
            category: p.category,
            text: p.text,
            targetEntryId: p.targetEntryId,
            reason: p.reason,
            proposedBy,
            createdAt: nowIso,
          });
        }
        if (this.pendingMemoryProposals.length > MAX_MEMORY_PROPOSALS) {
          this.pendingMemoryProposals = this.pendingMemoryProposals.slice(-MAX_MEMORY_PROPOSALS);
        }
      }
    }
    return extracted.cleanedText;
  }

  public getProjectMemorySnapshot(workspacePath: string | null | undefined) {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical || !this.projectMemoryStore) {
      return {
        resolved: Boolean(canonical),
        workspacePath: canonical,
        entries: [],
        pendingProposals: [],
      };
    }
    return {
      resolved: true,
      workspacePath: canonical,
      entries: this.projectMemoryStore.getEntries(canonical),
      pendingProposals: this.pendingMemoryProposals.filter((p) => p.workspacePath === canonical),
    };
  }

  public addProjectMemoryEntry(
    workspacePath: string | null | undefined,
    category: ProjectMemoryCategory,
    text: string
  ) {
    if (!this.projectMemoryStore) {
      return { ok: false as const, error: 'Project memory store is not configured.' };
    }
    const res = this.projectMemoryStore.addEntry(workspacePath, { category, text, source: 'user' });
    if (res.ok) this.emit('stateChanged', this.getStateSnapshot());
    return res;
  }

  public updateProjectMemoryEntry(
    workspacePath: string | null | undefined,
    entryId: string,
    text: string,
    category?: ProjectMemoryCategory
  ) {
    if (!this.projectMemoryStore) {
      return { ok: false as const, error: 'Project memory store is not configured.' };
    }
    const res = this.projectMemoryStore.updateEntry(workspacePath, entryId, { category, text });
    if (res.ok) this.emit('stateChanged', this.getStateSnapshot());
    return res;
  }

  public deleteProjectMemoryEntry(workspacePath: string | null | undefined, entryId: string): boolean {
    if (!this.projectMemoryStore) return false;
    const deleted = this.projectMemoryStore.deleteEntry(workspacePath, entryId);
    if (deleted) this.emit('stateChanged', this.getStateSnapshot());
    return deleted;
  }

  public clearProjectMemory(workspacePath: string | null | undefined): boolean {
    if (!this.projectMemoryStore) return false;
    const cleared = this.projectMemoryStore.clearWorkspace(workspacePath);
    if (cleared) this.emit('stateChanged', this.getStateSnapshot());
    return cleared;
  }

  public confirmMemoryProposal(proposalId: string, expectedWorkspacePath?: string | null) {
    if (!this.projectMemoryStore) {
      return { ok: false as const, error: 'Project memory store is not configured.' };
    }
    const idx = this.pendingMemoryProposals.findIndex((p) => p.id === proposalId);
    if (idx < 0) {
      return { ok: false as const, error: 'Memory proposal no longer exists.' };
    }
    const proposal = this.pendingMemoryProposals[idx];
    if (expectedWorkspacePath !== undefined) {
      const expectedCanonical = canonicalizeWorkspacePath(expectedWorkspacePath);
      if (!expectedCanonical || expectedCanonical !== proposal.workspacePath) {
        return {
          ok: false as const,
          error: 'Proposal belongs to a different workspace and cannot be applied here.',
        };
      }
    }
    const res = this.projectMemoryStore.applyProposal(proposal.workspacePath, {
      action: proposal.action,
      category: proposal.category,
      text: proposal.text,
      targetEntryId: proposal.targetEntryId,
    });
    if (res.ok) {
      this.pendingMemoryProposals.splice(idx, 1);
      this.emit('stateChanged', this.getStateSnapshot());
    }
    return res;
  }

  public dismissMemoryProposal(proposalId: string): boolean {
    const idx = this.pendingMemoryProposals.findIndex((p) => p.id === proposalId);
    if (idx < 0) return false;
    this.pendingMemoryProposals.splice(idx, 1);
    this.emit('stateChanged', this.getStateSnapshot());
    return true;
  }

  public listSavedSessions(currentWorkspacePath: string | null): SavedSessionSummary[] {
    return this.sessionStore ? this.sessionStore.listSummaries(currentWorkspacePath) : [];
  }

  public restoreWorkspaceSession(workspacePath: string): boolean {
    if (!this.sessionStore) return false;
    const latest = this.sessionStore.getLatestForWorkspace(workspacePath);
    if (!latest) return false;
    return this.loadSavedSession(latest.sessionId);
  }

  public loadSavedSession(sessionId: string): boolean {
    if (!this.sessionStore) return false;
    const saved = this.sessionStore.get(sessionId);
    if (!saved) return false;
    this.cancelActiveRun(true);
    this.sessionId = saved.sessionId;
    this.sessionTitle = saved.title || 'Saved Chat';
    this.sessionCreatedAt = saved.createdAt || new Date().toISOString();
    this.astraThreadId = saved.astraThreadId;
    this.astraWorkspacePath = saved.workspacePath || null;
    this.astraPromptHash = saved.astraPromptHash;
    this.pendingAstraSyncNotes = [...(saved.pendingAstraSyncNotes || [])];
    this.timeline = [...(saved.timeline || [])];
    this.taskRecords = normalizeTaskRecords(saved.taskRecords).map((r) => {
      const copy = { ...r, decisions: [...r.decisions], findings: [...r.findings], fixes: [...r.fixes], reviewPasses: [...r.reviewPasses], testEvidence: [...r.testEvidence] };
      if (copy.status === 'planning' || copy.status === 'implementing' || copy.status === 'reviewing') {
        markTaskInterrupted(
          copy,
          'Previous run was interrupted by reload/restart — not auto-resumed. Inspect workspace before continuing.',
          true
        );
      } else if (copy.status === 'awaiting_intervention' && copy.lastDiffPreview) {
        copy.evidenceFreshness = 'prior_session_snapshot';
      }
      return copy;
    });
    this.activeTaskRecordId = saved.activeTaskId && this.taskRecords.some((r) => r.taskId === saved.activeTaskId)
      ? saved.activeTaskId
      : null;
    this.pendingMemoryProposals = [];
    this.activeTask = null;
    this.lastSolReviewId = null;
    this.lastRoutingDecision = null;
    this.reviewerPromptHashes.clear();
    this.emit('clearDiagnostics');
    this.setPhase('idle', '');
    return true;
  }

  public deleteSavedSession(sessionId: string): boolean {
    if (!this.sessionStore) return false;
    const deleted = this.sessionStore.delete(sessionId);
    if (deleted && this.sessionId === sessionId) {
      this.resetSession();
    } else if (deleted) {
      this.emit('stateChanged', this.getStateSnapshot());
    }
    return deleted;
  }

  public async listExternalCodexThreads(
    currentWorkspacePath: string | null,
    limit = 25
  ): Promise<
    Array<
      CodexThreadSummary & {
        workspaceName: string;
        isCurrentWorkspace: boolean;
        alreadyImported: boolean;
      }
    >
  > {
    if (!this.codex.listThreads) return [];
    const threads = await this.codex.listThreads(limit);
    const savedThreadIds = new Set(
      (this.sessionStore?.listAll() ?? [])
        .map((s) => s.astraThreadId)
        .filter((id): id is string => Boolean(id))
    );
    const normCurrent = currentWorkspacePath ? currentWorkspacePath.replace(/\/+$/, '') : '';
    return threads.map((t) => {
      const normCwd = t.cwd ? t.cwd.replace(/\/+$/, '') : '';
      const wsName = normCwd ? normCwd.split(/[\\/]/).pop() || normCwd : '(no folder)';
      return {
        ...t,
        workspaceName: wsName,
        isCurrentWorkspace: Boolean(normCurrent && normCwd === normCurrent),
        alreadyImported: savedThreadIds.has(t.id),
      };
    });
  }

  public async importCodexThread(threadId: string): Promise<boolean> {
    // If already imported into AgentBridge, switch right to that saved session
    if (this.sessionStore) {
      const existing = this.sessionStore
        .listAll()
        .find((s) => s.astraThreadId === threadId);
      if (existing) {
        return this.loadSavedSession(existing.sessionId);
      }
    }

    if (!this.codex.readThread) {
      throw new Error('Codex driver does not support reading existing threads.');
    }

    const { summary, messages } = await this.codex.readThread(threadId);
    this.cancelActiveRun(true);

    const importedTimeline: ChatTimelineEntry[] = messages.slice(-100).map((m) => ({
      id: crypto.randomUUID(),
      timestamp: m.timestampIso,
      role: m.role,
      kind: 'message',
      model: m.role === 'astra' ? summary.model || undefined : undefined,
      markdown: m.text,
    }));

    this.sessionId = crypto.randomUUID();
    this.sessionTitle = summary.title || 'Imported Codex Chat';
    this.sessionCreatedAt = summary.createdAtIso || new Date().toISOString();
    this.astraThreadId = summary.id;
    this.astraWorkspacePath = summary.cwd || null;
    // Mark prompt hash null so Astra receives AgentBridge's system instructions when resumed next turn
    this.astraPromptHash = null;
    this.pendingAstraSyncNotes = [];
    this.timeline = importedTimeline;
    this.taskRecords = [];
    this.activeTaskRecordId = null;
    this.pendingMemoryProposals = [];
    this.activeTask = null;
    this.lastSolReviewId = null;
    this.lastRoutingDecision = null;
    this.reviewerPromptHashes.clear();

    this.persistCurrentSession();
    this.emit('clearDiagnostics');
    this.setPhase('idle', '');
    return true;
  }

  public resetSession(): void {
    this.cancelActiveRun(true);
    this.sessionId = crypto.randomUUID();
    this.sessionTitle = 'New Chat';
    this.sessionCreatedAt = new Date().toISOString();
    this.astraThreadId = null;
    this.astraWorkspacePath = null;
    this.astraPromptHash = null;
    this.pendingAstraSyncNotes = [];
    this.taskRecords = [];
    this.activeTaskRecordId = null;
    this.pendingMemoryProposals = [];
    this.activeTask = null;
    this.lastSolReviewId = null;
    this.lastRoutingDecision = null;
    this.reviewerPromptHashes.clear();
    this.timeline = [];
    this.emit('clearDiagnostics');
    this.setPhase('idle', '');
  }

  private clearQuotaWaitTimer(): void {
    if (this.quotaWaitTimer !== null) {
      this.clearTimer(this.quotaWaitTimer);
      this.quotaWaitTimer = null;
    }
  }

  private clearQuotaWait(): void {
    this.clearQuotaWaitTimer();
    if (
      this.pendingResume &&
      (this.pendingResume.stage === 'astra_planning' ||
        this.pendingResume.stage === 'astra_escalation') &&
      Array.isArray(this.pendingResume.images)
    ) {
      this.pendingResume.images.length = 0;
      delete this.pendingResume.images;
    }
    this.quotaWait = null;
    this.pendingResume = null;
  }

  public cancelActiveRun(silent = false): void {
    this.runGeneration += 1;
    const wasWaitingForQuota = this.phase === 'waiting_for_quota' || this.pendingResume !== null;
    const wasActivelyRunning =
      this.phase !== 'idle' &&
      this.phase !== 'awaiting_intervention' &&
      this.phase !== 'waiting_for_quota';
    const prevPending = this.pendingResume;
    this.clearQuotaWait();
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if ((wasWaitingForQuota || wasActivelyRunning) && !this.isDisposed && !silent) {
      if (this.activeTask && !this.activeTask.lastSolVerdict) {
        const rec = this.getTaskRecord(this.activeTask.taskId);
        if (rec) {
          markTaskInterrupted(
            rec,
            wasWaitingForQuota
              ? 'Waiting for quota cancelled by user.'
              : 'Run cancelled by user.',
            false
          );
          this.persistCurrentSession();
        }
      }
      this.pushTimeline({
        role: 'system',
        kind: 'status',
        taskId: prevPending?.waitState.taskId ?? this.activeTask?.taskId ?? undefined,
        markdown: wasWaitingForQuota
          ? 'Waiting for quota cancelled. Existing workspace changes and session state were preserved.'
          : 'Run cancelled. Existing workspace changes and session state were preserved.',
      });
      this.setPhase(
        this.activeTask?.lastSolVerdict ? 'awaiting_intervention' : 'idle',
        ''
      );
    }
  }

  /** True when astra.md was edited after the current Astra thread was created. */
  public isAstraPromptStale(): boolean {
    if (!this.astraThreadId || !this.astraPromptHash) return false;
    return PromptStore.hash(this.getPrompt('astra')) !== this.astraPromptHash;
  }

  public getMemoryState() {
    return {
      sessionId: this.sessionId,
      astraThreadId: this.astraThreadId,
      astraPromptStale: this.isAstraPromptStale(),
      pendingAstraSyncNotes: this.pendingAstraSyncNotes.length,
      heliumConversationId: this.activeTask?.heliumConversationId ?? null,
      reviewerConversationId:
        this.activeTask?.agyReviewConversationId ?? this.activeTask?.solThreadId ?? null,
      taskHistory: summarizeTaskRecordsForUi(this.taskRecords),
      pendingMemoryProposals: [...this.pendingMemoryProposals],
    };
  }

  private async ensureAstraThread(
    workspacePath: string,
    astraModel: string,
    runCtx?: RunContext
  ): Promise<{ threadId: string; recoveredRecap: string | null }> {
    const targetWorkspace = this.astraWorkspacePath || workspacePath;

    if (this.astraThreadId) {
      // Already loaded in this live codex app-server process
      if (!this.codex.isThreadLoaded || this.codex.isThreadLoaded(this.astraThreadId)) {
        return { threadId: this.astraThreadId, recoveredRecap: null };
      }
      // Persisted from an earlier VS Code session -> resume via Codex thread/resume!
      if (this.codex.resumeThread) {
        try {
          const astraPrompt = this.getPrompt('astra');
          const resumedId = await this.codex.resumeThread({
            threadId: this.astraThreadId,
            cwd: targetWorkspace,
            model: astraModel,
            sandbox: 'read-only',
            developerInstructions: astraPrompt,
          });
          if (runCtx && !this.isRunActive(runCtx)) {
            throw new Error('Turn cancelled by user');
          }
          this.astraThreadId = resumedId;
          this.astraWorkspacePath = targetWorkspace;
          this.astraPromptHash = PromptStore.hash(astraPrompt);
          this.persistCurrentSession();
          return { threadId: resumedId, recoveredRecap: null };
        } catch (err) {
          // Never discard a saved thread ID on quota/rate-limit, cancellation, or transient non-missing errors!
          if (
            isQuotaExhaustedError(err) ||
            isCancellationError(err) ||
            !isThreadUnavailableError(err)
          ) {
            throw err;
          }
          // Thread purged or unavailable on disk -> start fresh with a compact recap of recent chat history
          this.astraThreadId = null;
        }
      }
    }

    if (runCtx && !this.isRunActive(runCtx)) {
      throw new Error('Turn cancelled by user');
    }

    const astraPrompt = this.getPrompt('astra');
    const threadId = await this.codex.startThread({
      model: astraModel,
      cwd: targetWorkspace,
      ephemeral: false,
      sandbox: 'read-only',
      developerInstructions: astraPrompt,
    });
    if (runCtx && !this.isRunActive(runCtx)) {
      throw new Error('Turn cancelled by user');
    }
    this.astraThreadId = threadId;
    this.astraWorkspacePath = targetWorkspace;
    this.astraPromptHash = PromptStore.hash(astraPrompt);
    this.persistCurrentSession();

    // If we had prior saved timeline entries before this new thread (e.g. fallback after expired Codex thread),
    // build a concise recap so Astra retains continuity.
    let recoveredRecap: string | null = null;
    const priorMessages = this.timeline
      .slice(0, -1) // exclude the brand-new user message just pushed
      .filter((m) => m.role === 'user' || m.kind === 'sol_approved' || m.kind === 'message')
      .slice(-6);
    if (priorMessages.length > 0) {
      recoveredRecap =
        '[AgentBridge Recovered Chat Recap — Prior Codex Thread Was Recreated]\n' +
        priorMessages
          .map((m) => `${m.role.toUpperCase()}: ${m.markdown.slice(0, 400)}`)
          .join('\n');
    }

    return { threadId, recoveredRecap };
  }

  private computeEffectiveReviewDecision(
    delegation: AstraDelegation,
    reviewPassEnabled: boolean
  ): EffectiveReviewDecision {
    if (!reviewPassEnabled) {
      return {
        runReview: false,
        skipSource: 'setting',
        reason: 'Independent review disabled by the "Enable review pass" setting.',
      };
    }
    const astraDecision = resolveAstraReviewDecision(delegation);
    if (!astraDecision.reviewNeeded) {
      return {
        runReview: false,
        skipSource: 'astra',
        reason: astraDecision.reason,
      };
    }
    return {
      runReview: true,
      skipSource: null,
      reason: astraDecision.reason,
    };
  }

  private formatReviewDecisionLine(
    decision: EffectiveReviewDecision,
    effort: ReasoningEffort
  ): string {
    if (!decision.runReview) {
      const sourceLabel = decision.skipSource === 'setting' ? 'setting disabled' : 'Astra decision';
      return `\n**Review pass:** Skipped (${sourceLabel}) — ${decision.reason}`;
    }
    return `\n**Review pass:** Required (effort: \`${effort}\`) — ${decision.reason}`;
  }

  private buildRecoveredRecap(excludeLastUserMessage: boolean): string | null {
    const slice = excludeLastUserMessage ? this.timeline.slice(0, -1) : this.timeline;
    const priorMessages = slice
      .filter((m) => m.role === 'user' || m.kind === 'sol_approved' || m.kind === 'message')
      .slice(-6);
    if (priorMessages.length === 0) return null;
    return (
      '[AgentBridge Chat Recap — Context Provided for Planning Continuity]\n' +
      priorMessages
        .map((m) => `${m.role.toUpperCase()}: ${m.markdown.slice(0, 400)}`)
        .join('\n')
    );
  }

  private async recordQuotaFailureAndRefresh(
    info: QuotaExhaustionInfo
  ): Promise<LiveQuotaSnapshot | null> {
    if (!this.usageManager) return null;
    this.usageManager.markPoolBlocked(info);
    try {
      const snap = await this.usageManager.getQuotaSnapshot(true);
      await this.telemetry.recordQuotaSnapshot(snap, this.sessionId).catch(() => {});
      return snap;
    } catch {
      return this.usageManager.getCachedSnapshot();
    }
  }

  private async getLiveQuotaSnapshot(forceRefresh: boolean): Promise<LiveQuotaSnapshot | null> {
    if (!this.usageManager) return null;
    try {
      const snap = await this.usageManager.getQuotaSnapshot(forceRefresh);
      if (forceRefresh) {
        await this.telemetry.recordQuotaSnapshot(snap, this.sessionId).catch(() => {});
      }
      return snap;
    } catch {
      return this.usageManager.getCachedSnapshot();
    }
  }

  /**
   * Wraps a dispatched model turn with best-effort, bounded cross-process quota measurement.
   * Publishes a same-pool observation interval BEFORE the prerequisite before-call reading
   * and finalizes AFTER the post-call reading. Never locks/serializes calls or breaks
   * execution, quota recovery, or cancellation if metering or storage fails.
   */
  private async runMeasuredTurn<T>(params: {
    runCtx: RunContext;
    poolId: QuotaPoolId;
    provider: 'codex' | 'antigravity';
    role: UsageTurnRole;
    stage: UsageJournalRecord['stage'];
    modelId: string;
    modelLabel?: string | null;
    effort?: string | null;
    reviewerFamily?: ReviewerFamily | null;
    isThrottlePlanner?: boolean;
    usedFallback?: boolean;
    classifyResult?: (value: T) => Exclude<UsageTurnOutcome, 'incomplete'>;
    execute: () => Promise<T>;
  }): Promise<T> {
    const journal =
      typeof this.telemetry?.getUsageJournal === 'function'
        ? this.telemetry.getUsageJournal()
        : null;
    const usageManager = this.usageManager;
    if (!journal || !usageManager) {
      return params.execute();
    }

    let record: UsageJournalRecord | null = null;
    try {
      record = journal.beginTurn({
        poolId: params.poolId,
        provider: params.provider,
        role: params.role,
        stage: params.stage,
        modelId: params.modelId,
        modelLabel: params.modelLabel ?? null,
        effort: params.effort ?? null,
        reviewerFamily: params.reviewerFamily ?? null,
        isThrottlePlanner: params.isThrottlePlanner,
        usedFallback: params.usedFallback,
        startedAtMs: this.now(),
      });
    } catch {
      record = null;
    }

    // If overlap coordination is unavailable, skip attribution and run the turn unimpeded.
    if (!record) {
      return params.execute();
    }

    let beforeSnapshot = null;
    if (!params.runCtx.signal.aborted) {
      try {
        beforeSnapshot = await usageManager.readFreshPoolMeasurement(params.poolId, {
          timeoutMs: USAGE_MEASUREMENT_TIMEOUT_MS,
          signal: params.runCtx.signal,
        });
      } catch {
        beforeSnapshot = null;
      }
    }

    if (params.runCtx.signal.aborted || !this.isRunActive(params.runCtx)) {
      try {
        journal.finalizeTurn(record, {
          outcome: 'cancelled',
          endedAtMs: this.now(),
          providerCallStartedAtMs: null,
          providerCallEndedAtMs: null,
          beforeSnapshot,
          afterSnapshot: null,
        });
      } catch {
        // best-effort
      }
      throw new Error('Turn cancelled by user');
    }

    const providerCallStartedAtMs = this.now();
    try {
      const value = await params.execute();
      const providerCallEndedAtMs = this.now();
      const abortedOrInactive = params.runCtx.signal.aborted || !this.isRunActive(params.runCtx);
      const outcome: Exclude<UsageTurnOutcome, 'incomplete'> = abortedOrInactive
        ? 'cancelled'
        : params.classifyResult
          ? params.classifyResult(value)
          : 'success';

      let afterSnapshot = null;
      if (outcome === 'success' && !params.runCtx.signal.aborted && this.isRunActive(params.runCtx)) {
        try {
          afterSnapshot = await usageManager.readFreshPoolMeasurement(params.poolId, {
            timeoutMs: USAGE_MEASUREMENT_TIMEOUT_MS,
            signal: params.runCtx.signal,
          });
        } catch {
          afterSnapshot = null;
        }
      }

      const finalOutcome: Exclude<UsageTurnOutcome, 'incomplete'> =
        params.runCtx.signal.aborted ? 'cancelled' : outcome;
      try {
        journal.finalizeTurn(record, {
          outcome: finalOutcome,
          endedAtMs: this.now(),
          providerCallStartedAtMs,
          providerCallEndedAtMs,
          beforeSnapshot,
          afterSnapshot,
        });
      } catch {
        // best-effort
      }
      return value;
    } catch (err) {
      const providerCallEndedAtMs = this.now();
      const outcome: Exclude<UsageTurnOutcome, 'incomplete'> =
        isCancellationError(err) || params.runCtx.signal.aborted || !this.isRunActive(params.runCtx)
          ? 'cancelled'
          : isQuotaExhaustedError(err)
            ? 'quota_rejected'
            : 'provider_error';
      try {
        journal.finalizeTurn(record, {
          outcome,
          endedAtMs: this.now(),
          providerCallStartedAtMs,
          providerCallEndedAtMs,
          beforeSnapshot,
          afterSnapshot: null,
        });
      } catch {
        // best-effort
      }
      throw err;
    }
  }

  private getStagePools(
    stage: QuotaWaitStage,
    excludedPools: QuotaPoolId[] = [],
    hasImages = false
  ): QuotaPoolId[] {
    const cfg = this.getConfig();
    const agyModels = this.getDiscoveredModels().heliumModels;
    const excluded = new Set<QuotaPoolId>(excludedPools);

    if (stage === 'helium_coding') {
      // Enumerate ALL compatible coding pools BEFORE applying any quota/block filters!
      if (this.usageManager) {
        return this.usageManager
          .listCompatibleHeliumPools(cfg.heliumModel, agyModels)
          .filter((p) => !excluded.has(p));
      }
      const primaryPool = inferQuotaPoolForModel('antigravity', cfg.heliumModel);
      return excluded.has(primaryPool) ? [] : [primaryPool];
    }

    if (stage === 'astra_planning' || stage === 'astra_escalation') {
      const pools: QuotaPoolId[] = [];
      if (!excluded.has('codex')) {
        pools.push('codex');
      }
      // Antigravity CLI fallback planner is text-only; never list it as eligible for image turns.
      if (!hasImages && this.helium.runReview) {
        for (const m of agyModels.filter(
          (x) => x.provider === 'antigravity' && !isAboveHighModelVariant(x)
        )) {
          const p = inferQuotaPoolForModel('antigravity', m.id);
          if (!excluded.has(p) && !pools.includes(p)) {
            pools.push(p);
          }
        }
      }
      return pools;
    }

    // sol_reviewing / sol_followup — include every compatible pool that has a confirmed model in priority order
    const pools: QuotaPoolId[] = [];
    const effort = cfg.reviewerEffort;
    const codexModels = this.getDiscoveredModels().codexModels;
    for (const family of cfg.reviewerPriorityOrder) {
      const poolId = getReviewerPoolId(family);
      if (excluded.has(poolId)) continue;
      if (family === 'sol') {
        if (
          !isAboveHighModelVariant(cfg.solModel) &&
          (!this.usageManager ||
            this.usageManager.resolveReviewerModelForFamily({
              family,
              effort,
              configuredSolModel: cfg.solModel,
              discoveredCodexModels: codexModels,
            }) !== null)
        ) {
          pools.push(poolId);
        }
        continue;
      }
      if (!this.helium.runReview) continue;
      const hasModel =
        !this.usageManager ||
        this.usageManager.resolveReviewerModelForFamily({
          family,
          effort,
          configuredSolModel: cfg.solModel,
          discoveredAntigravityModels: agyModels,
          discoveredCodexModels: codexModels,
          requireVerifiedCatalog: this.enforceVerifiedCatalog,
        }) !== null;
      if (hasModel) pools.push(poolId);
    }
    return pools;
  }

  private computeWaitSchedule(
    affectedPools: QuotaPoolId[],
    snapshot: LiveQuotaSnapshot | null,
    attemptCount: number,
    fallbackReason: string
  ): { nextRetryAtMs: number; resetsAtIso: string | null; reason: string } {
    const nowMs = this.now();
    if (!this.usageManager || affectedPools.length === 0) {
      const backoffMs = computeQuotaBackoffMs(attemptCount);
      return {
        nextRetryAtMs: nowMs + backoffMs,
        resetsAtIso: null,
        reason: fallbackReason,
      };
    }

    const perPool = affectedPools.map((poolId) =>
      this.usageManager!.getPoolNextEligible(poolId, snapshot, nowMs, attemptCount)
    );
    perPool.sort((a, b) => a.nextRetryAtMs - b.nextRetryAtMs);
    const earliest = perPool[0];
    const hasRealReset = perPool.some((p) => p.resetsAtIso !== null);
    const earliestKnownReset = perPool
      .map((p) => p.resetsAtIso)
      .filter((v): v is string => Boolean(v))
      .sort()[0] ?? null;

    return {
      nextRetryAtMs: Math.max(nowMs + 1000, earliest.nextRetryAtMs),
      resetsAtIso: hasRealReset ? earliestKnownReset : null,
      reason: fallbackReason || earliest.reason,
    };
  }

  private scheduleQuotaWaitTimer(waitId: string, nextRetryAtMs: number): void {
    this.clearQuotaWaitTimer();
    if (this.isDisposed) return;
    const rawDelay = Math.max(100, nextRetryAtMs - this.now());
    const clampedDelay = Math.min(rawDelay, MAX_SAFE_TIMER_MS);
    this.quotaWaitTimer = this.setTimer(() => {
      this.quotaWaitTimer = null;
      void this.attemptResumeFromWait(waitId, false);
    }, clampedDelay);
  }

  private enterWaitingForQuota(params: {
    runCtx: RunContext;
    pending: PendingStageResumeInput;
    affectedAgent: string;
    reason: string;
    snapshot: LiveQuotaSnapshot | null;
    taskId: string | null;
    previousAttemptCount?: number;
  }): void {
    if (!this.isRunActive(params.runCtx)) return;
    // Exclude only truly incompatible fallback routes (never codex or merely quota-blocked pools).
    const incompatiblePools =
      params.pending.stage === 'astra_planning' || params.pending.stage === 'astra_escalation'
        ? (params.pending.incompatiblePools ?? [])
        : [];
    const pendingImages =
      params.pending.stage === 'astra_planning' || params.pending.stage === 'astra_escalation'
        ? params.pending.images
        : undefined;
    const hasImages = Boolean(pendingImages && pendingImages.length > 0);
    // Always schedule across ALL compatible pools for this stage, including any skipped pre-dispatch.
    const compatiblePools = [
      ...new Set(this.getStagePools(params.pending.stage, incompatiblePools, hasImages)),
    ];
    const priorAttempt =
      params.previousAttemptCount ??
      (this.pendingResume && this.pendingResume.stage === params.pending.stage
        ? this.pendingResume.waitState.attemptCount
        : 0);
    const attemptCount = priorAttempt + 1;
    const sched = this.computeWaitSchedule(
      compatiblePools,
      params.snapshot,
      attemptCount,
      params.reason
    );

    const waitState: QuotaWaitState = {
      waitId: crypto.randomUUID(),
      stage: params.pending.stage,
      affectedAgent: params.affectedAgent,
      affectedPools: compatiblePools,
      reason: sched.reason,
      nextRetryAtIso: new Date(sched.nextRetryAtMs).toISOString(),
      resetsAtIso: sched.resetsAtIso,
      attemptCount,
      sessionId: params.runCtx.sessionId,
      workspacePath: params.runCtx.workspacePath,
      taskId: params.taskId,
      ...(hasImages ? { attachmentCount: pendingImages!.length } : {}),
    };

    this.quotaWait = waitState;
    this.pendingResume = {
      ...(params.pending as any),
      waitState,
    } as PendingStageResume;

    const resetNote = waitState.resetsAtIso
      ? ` (provider reset ~${formatShortTime(waitState.resetsAtIso)})`
      : '';
    this.pushTimeline({
      role: 'system',
      kind: 'status',
      taskId: taskIdOrUndefined(waitState.taskId),
      markdown:
        `**Waiting for quota (${waitState.affectedAgent}):** ${waitState.reason}. ` +
        `Next automatic check at **${formatShortTime(waitState.nextRetryAtIso)}**${resetNote}. ` +
        `Use **Retry Now** or **Cancel** below.`,
    });

    this.setPhase(
      'waiting_for_quota',
      `Waiting for quota (${waitState.affectedAgent}) — next retry at ${formatShortTime(waitState.nextRetryAtIso)}`
    );
    this.scheduleQuotaWaitTimer(waitState.waitId, sched.nextRetryAtMs);
  }

  public async retryWaitingQuota(): Promise<void> {
    if (!this.pendingResume || this.phase !== 'waiting_for_quota') {
      return;
    }
    await this.attemptResumeFromWait(this.pendingResume.waitState.waitId, true);
  }

  private isStageEligibleNow(
    stage: QuotaWaitStage,
    snapshot: LiveQuotaSnapshot | null,
    incompatiblePools: QuotaPoolId[] = [],
    incompatibleModels: string[] = [],
    hasImages = false
  ): boolean {
    if (!this.usageManager) return true;
    const nowMs = this.now();
    const cfg = this.getConfig();

    if (stage === 'helium_coding') {
      const primaryPool = inferQuotaPoolForModel('antigravity', cfg.heliumModel);
      if (!this.usageManager.isPoolConfirmedExhausted(primaryPool, snapshot, nowMs)) {
        return true;
      }
      const alt = this.usageManager.findAlternativeHeliumModel({
        currentModel: cfg.heliumModel,
        discoveredModels: this.getDiscoveredModels().heliumModels,
        snapshot,
        nowMs,
      });
      return Boolean(alt);
    }

    if (stage === 'astra_planning' || stage === 'astra_escalation') {
      if (!this.usageManager.isPoolConfirmedExhausted('codex', snapshot, nowMs)) {
        return true;
      }
      // Antigravity CLI fallback planner cannot accept image attachments.
      if (!hasImages && this.helium.runReview) {
        const alt = this.usageManager.findAlternativePlanningModel({
          requestedEffort: cfg.astraEffort,
          discoveredModels: this.getDiscoveredModels().heliumModels,
          snapshot,
          excludedPools: incompatiblePools,
          excludedModels: incompatibleModels,
          nowMs,
        });
        return Boolean(alt);
      }
      return false;
    }

    // sol_reviewing / sol_followup
    const excludedFamilies: ReviewerFamily[] = this.helium.runReview ? [] : ['sonnet', 'neon'];
    const discovered = this.getDiscoveredModels();
    const decision = snapshot
      ? this.usageManager.selectEligibleReviewerFromSnapshot({
          snapshot,
          requestedEffort: cfg.reviewerEffort,
          strategy: cfg.reviewerStrategy,
          reviewerPriorityOrder: cfg.reviewerPriorityOrder,
          configuredSolModel: cfg.solModel,
          thresholds: cfg.thresholds,
          excludedFamilies,
          discoveredAntigravityModels: discovered.heliumModels,
          discoveredCodexModels: discovered.codexModels,
          requireVerifiedCatalog: this.enforceVerifiedCatalog,
          nowMs,
        })
      : null;
    if (snapshot) return Boolean(decision);
    return this.getStagePools(stage).some(
      (p) => !this.usageManager!.isPoolConfirmedExhausted(p, null, nowMs)
    );
  }

  private async attemptResumeFromWait(expectedWaitId: string, isManual: boolean): Promise<void> {
    if (this.isDisposed || this.isResumingFromWait) return;
    if (this.phase !== 'waiting_for_quota' || !this.pendingResume) return;
    if (this.pendingResume.waitState.waitId !== expectedWaitId) return;
    if (this.pendingResume.waitState.sessionId !== this.sessionId) return;

    const currentWs = this.astraWorkspacePath || this.pendingResume.waitState.workspacePath;
    if (
      this.pendingResume.waitState.workspacePath &&
      currentWs &&
      this.pendingResume.waitState.workspacePath !== currentWs
    ) {
      return;
    }

    this.clearQuotaWaitTimer();
    this.isResumingFromWait = true;
    const savedPending = this.pendingResume;
    const myGen = this.runGeneration;

    try {
      const snap = await this.getLiveQuotaSnapshot(true);

      // Re-validate state after async refresh
      if (
        this.isDisposed ||
        myGen !== this.runGeneration ||
        this.phase !== 'waiting_for_quota' ||
        this.pendingResume?.waitState.waitId !== expectedWaitId ||
        savedPending.waitState.sessionId !== this.sessionId
      ) {
        return;
      }

      const incompatiblePools =
        savedPending.stage === 'astra_planning' || savedPending.stage === 'astra_escalation'
          ? (savedPending.incompatiblePools ?? [])
          : [];
      const incompatibleModels =
        savedPending.stage === 'astra_planning' || savedPending.stage === 'astra_escalation'
          ? (savedPending.incompatibleModels ?? [])
          : [];
      const savedHasImages =
        (savedPending.stage === 'astra_planning' || savedPending.stage === 'astra_escalation') &&
        Boolean(savedPending.images && savedPending.images.length > 0);

      if (
        !this.isStageEligibleNow(
          savedPending.stage,
          snap,
          incompatiblePools,
          incompatibleModels,
          savedHasImages
        )
      ) {
        // Still blocked or exhausted -> recompute compatible pools on refresh, bump attempt & reschedule
        const refreshedPools = [
          ...new Set(this.getStagePools(savedPending.stage, incompatiblePools, savedHasImages)),
        ];
        const nextAttempt = savedPending.waitState.attemptCount + 1;
        const sched = this.computeWaitSchedule(
          refreshedPools,
          snap,
          nextAttempt,
          savedPending.waitState.reason
        );
        const updatedWait: QuotaWaitState = {
          ...savedPending.waitState,
          affectedPools: refreshedPools,
          attemptCount: nextAttempt,
          nextRetryAtIso: new Date(sched.nextRetryAtMs).toISOString(),
          resetsAtIso: sched.resetsAtIso,
        };
        this.quotaWait = updatedWait;
        this.pendingResume = { ...savedPending, waitState: updatedWait };
        if (isManual) {
          this.pushTimeline({
            role: 'system',
            kind: 'status',
            taskId: taskIdOrUndefined(updatedWait.taskId),
            markdown: `Still waiting for quota (${updatedWait.affectedAgent}). Next automatic check at **${formatShortTime(updatedWait.nextRetryAtIso)}**.`,
          });
        }
        this.setActivity(
          `Waiting for quota (${updatedWait.affectedAgent}) — next retry at ${formatShortTime(updatedWait.nextRetryAtIso)}`
        );
        this.scheduleQuotaWaitTimer(updatedWait.waitId, sched.nextRetryAtMs);
        return;
      }

      // Eligible now! Preserve transient images locally before clearing wait state.
      const carryAttemptCount = savedPending.waitState.attemptCount;
      const carryImages =
        (savedPending.stage === 'astra_planning' || savedPending.stage === 'astra_escalation') &&
        Array.isArray(savedPending.images) &&
        savedPending.images.length > 0
          ? [...savedPending.images]
          : undefined;
      this.clearQuotaWait();
      const abortController = new AbortController();
      this.abortController = abortController;
      const runCtx: RunContext = {
        generation: myGen,
        sessionId: savedPending.waitState.sessionId,
        workspacePath: savedPending.waitState.workspacePath || currentWs,
        signal: abortController.signal,
      };

      this.pushTimeline({
        role: 'system',
        kind: 'status',
        taskId: taskIdOrUndefined(savedPending.waitState.taskId),
        markdown: `**Quota available — resuming ${savedPending.waitState.affectedAgent}** (${savedPending.stage.replace('_', ' ')}).`,
      });

      if (savedPending.stage === 'astra_planning') {
        await this.executeAstraPlanningStage({
          runCtx,
          userText: savedPending.userText,
          images: carryImages,
          drainedNotes: savedPending.drainedNotes,
          effectiveWorkspace: savedPending.effectiveWorkspace,
          previousAttemptCount: carryAttemptCount,
          incompatiblePools,
          incompatibleModels,
        });
      } else if (savedPending.stage === 'astra_escalation') {
        if (!this.activeTask || this.activeTask.taskId !== savedPending.taskId) {
          this.setPhase('idle', '');
          return;
        }
        await this.executeAstraEscalationStage(
          runCtx,
          this.activeTask,
          savedPending.userNote,
          carryAttemptCount,
          incompatiblePools,
          incompatibleModels
        );
      } else if (savedPending.stage === 'helium_coding') {
        if (!this.activeTask || this.activeTask.taskId !== savedPending.taskId) {
          this.setPhase('idle', '');
          return;
        }
        await this.executeHeliumAndReviewCycle(
          runCtx,
          this.activeTask,
          savedPending.revisionFeedback,
          {
            baseline: savedPending.baseline,
            hadQuotaFailure: savedPending.hadQuotaFailure,
            lastFailedModel: savedPending.lastFailedModel,
            lastFailureReason: savedPending.lastReason,
            previousAttemptCount: carryAttemptCount,
          }
        );
      } else if (savedPending.stage === 'sol_reviewing') {
        if (!this.activeTask || this.activeTask.taskId !== savedPending.taskId) {
          this.setPhase('idle', '');
          return;
        }
        await this.executeReviewStage({
          runCtx,
          task: this.activeTask,
          heliumResult: savedPending.heliumResult,
          gitDelta: savedPending.gitDelta,
          attemptNumber: savedPending.attemptNumber,
          previousAttemptCount: carryAttemptCount,
        });
      } else if (savedPending.stage === 'sol_followup') {
        if (!this.activeTask || this.activeTask.taskId !== savedPending.taskId) {
          this.setPhase('idle', '');
          return;
        }
        await this.executeSolFollowupStage(
          runCtx,
          this.activeTask,
          savedPending.question,
          carryAttemptCount
        );
      }
    } catch (err) {
      if (this.isDisposed || myGen !== this.runGeneration) return;
      if (this.phase === 'waiting_for_quota') return;
      const msg = err instanceof Error ? err.message : String(err);
      this.pushTimeline({
        role: 'system',
        kind: 'status',
        markdown: `**Resume stopped:** ${msg}`,
      });
      this.setPhase(this.activeTask?.lastSolVerdict ? 'awaiting_intervention' : 'idle', '');
    } finally {
      if (this.abortController && myGen === this.runGeneration) {
        this.abortController = null;
      }
      this.isResumingFromWait = false;
    }
  }

  private async runAstraWithFailover(params: {
    runCtx: RunContext;
    stage: 'astra_planning' | 'astra_escalation';
    workspacePath: string;
    composedInput: string;
    images?: TransientImageAttachment[];
    requestedEffort: ReasoningEffort;
    buildFallbackPrompt: () => string;
    taskId: string | null;
    incompatiblePools?: QuotaPoolId[];
    incompatibleModels?: string[];
    onWait: (
      reason: string,
      snapshot: LiveQuotaSnapshot | null,
      incompatiblePools: QuotaPoolId[],
      incompatibleModels: string[]
    ) => void;
  }): Promise<{
    parsed: AstraTurnOutput;
    actualModel: string;
    actualEffort: ReasoningEffort;
    usedFallback: boolean;
    throttledReason: string | null;
  } | null> {
    const cfg = this.getConfig();
    const hasImages = Array.isArray(params.images) && params.images.length > 0;
    const cappedRequestedEffort = clampAstraEffort(params.requestedEffort);
    const incompatiblePools = new Set<QuotaPoolId>(params.incompatiblePools || []);
    const incompatibleModels = new Set<string>(params.incompatibleModels || []);
    const attemptedPools = new Set<QuotaPoolId>(incompatiblePools);
    const attemptedModels = new Set<string>(incompatibleModels);
    let snapshot = await this.getLiveQuotaSnapshot(true);
    if (!this.isRunActive(params.runCtx)) return null;
    let lastReason = 'No eligible planning pool available.';

    // 1. Try Codex Astra if codex pool is eligible
    const codexExhausted =
      this.usageManager?.isPoolConfirmedExhausted('codex', snapshot, this.now()) ?? false;

    if (!codexExhausted) {
      const discoveredCodexModels = this.getDiscoveredModels().codexModels;
      let planDecision = this.usageManager
        ? this.usageManager.resolveAstraPlanTarget({
            primaryModel: cfg.astraModel,
            primaryEffort: params.requestedEffort,
            throttleMode: cfg.astraThrottleMode,
            throttleModel: cfg.astraThrottleModel,
            throttleEffort: cfg.astraThrottleEffort,
            snapshot,
            thresholds: cfg.thresholds,
            discoveredCodexModels,
          })
        : {
            modelId: cfg.astraModel,
            displayLabel: cfg.astraModel,
            effort: cappedRequestedEffort,
            requestedModelId: cfg.astraModel,
            requestedEffort: cappedRequestedEffort,
            throttleMode: cfg.astraThrottleMode,
            throttleModelId: cfg.astraThrottleModel,
            throttleEffort: cfg.astraThrottleEffort,
            reserveActive: false,
            usedAlternateModel: false,
            usedLowerEffort: false,
            fallbackToPrimaryLow: false,
            fallbackReason: null,
            reason: isAboveHighEffort(params.requestedEffort)
              ? `Capped Astra effort from ${params.requestedEffort} to high (maximum allowed).`
              : null,
          };

      if (hasImages && !isCodexModelImageCapable(planDecision.modelId, discoveredCodexModels)) {
        // Never silently drop images when the selected throttle planner is text-only.
        if (
          planDecision.usedAlternateModel &&
          isCodexModelImageCapable(cfg.astraModel, discoveredCodexModels)
        ) {
          planDecision = {
            ...planDecision,
            modelId: cfg.astraModel,
            displayLabel: cfg.astraModel,
            effort: cappedRequestedEffort,
            usedAlternateModel: false,
            fallbackToPrimaryLow: false,
            reason: `Throttle planner "${planDecision.modelId}" does not support image inputs — using image-capable primary "${cfg.astraModel}" (${cappedRequestedEffort}) for this turn.`,
          };
        } else {
          throw new Error(
            `Selected Codex planner "${planDecision.modelId}" does not support image inputs. Choose an image-capable Astra model in Routing settings or remove the attached image(s).`
          );
        }
      }

      attemptedPools.add('codex');
      attemptedModels.add(planDecision.modelId);

      try {
        const reserveTag = planDecision.usedAlternateModel
          ? ' • reserve planner'
          : planDecision.fallbackToPrimaryLow
            ? ' • fallback to primary low'
            : planDecision.usedLowerEffort
              ? ' • reserve low effort'
              : '';
        this.setPhase(
          'astra_planning',
          `Astra (${planDecision.modelId} • ${planDecision.effort}${reserveTag}) is analyzing your request...`
        );
        const codexRole: UsageTurnRole =
          params.stage === 'astra_escalation'
            ? planDecision.usedAlternateModel
              ? 'astra_escalation_throttle'
              : 'astra_escalation'
            : planDecision.usedAlternateModel
              ? 'astra_throttle'
              : 'astra_planning';
        const turnRes = await this.runMeasuredTurn({
          runCtx: params.runCtx,
          poolId: 'codex',
          provider: 'codex',
          role: codexRole,
          stage: params.stage,
          modelId: planDecision.modelId,
          modelLabel: planDecision.displayLabel,
          effort: planDecision.effort,
          isThrottlePlanner: planDecision.usedAlternateModel,
          usedFallback: false,
          execute: async () => {
            const { threadId, recoveredRecap } = await this.ensureAstraThread(
              params.workspacePath,
              planDecision.modelId,
              params.runCtx
            );
            if (!this.isRunActive(params.runCtx)) {
              throw new Error('Turn cancelled by user');
            }
            await this.telemetry.incrementSessionCounter(params.runCtx.sessionId, 'codex_astra_turns');
            if (!this.isRunActive(params.runCtx)) {
              throw new Error('Turn cancelled by user');
            }

            const text =
              recoveredRecap && params.stage === 'astra_planning'
                ? `${recoveredRecap}\n\n${params.composedInput}`
                : params.composedInput;

            return this.codex.runTurn<AstraTurnOutput>({
              threadId,
              text,
              ...(hasImages ? { images: params.images } : {}),
              model: planDecision.modelId,
              effort: planDecision.effort,
              cwd: params.workspacePath,
              outputSchema: ASTRA_TURN_JSON_SCHEMA as unknown as Record<string, unknown>,
              onProgress: (msg) => {
                if (this.isRunActive(params.runCtx)) {
                  this.setActivity(`Astra (${planDecision.modelId} • ${planDecision.effort}): ${msg}`);
                }
              },
              signal: params.runCtx.signal,
            });
          },
        });
        if (!this.isRunActive(params.runCtx)) return null;
        this.usageManager?.recordPoolSuccess('codex');

        const clampedTurn = clampAstraTurnOutputEffort(turnRes.parsed);
        const clampedNote = clampedTurn.clampedFrom
          ? `Capped requested verification effort from ${clampedTurn.clampedFrom} to high (maximum allowed).`
          : null;
        const combinedReason = [planDecision.reason, clampedNote]
          .filter(Boolean)
          .join(' ') || null;

        return {
          parsed: clampedTurn.output,
          actualModel: planDecision.modelId,
          actualEffort: planDecision.effort,
          usedFallback: false,
          throttledReason: combinedReason,
        };
      } catch (err) {
        if (!this.isRunActive(params.runCtx)) return null;
        if (isCancellationError(err) || !isQuotaExhaustedError(err)) {
          throw err;
        }
        lastReason = err.details.reason;
        snapshot = await this.recordQuotaFailureAndRefresh(err.details);
        if (!this.isRunActive(params.runCtx)) return null;
      }
    } else {
      attemptedPools.add('codex');
      lastReason =
        this.usageManager?.getPoolBlock('codex', this.now())?.reason ||
        'Codex quota pool is currently exhausted.';
    }

    // 2. Try equivalent read-only structured planning route via Antigravity (only if supported & preserves contract)
    // Antigravity CLI fallback planner is text-only: never silently drop attached images.
    if (hasImages) {
      const waitReason =
        `${lastReason} Antigravity fallback cannot receive image attachments, so AgentBridge is waiting for Codex quota while keeping your ` +
        `${params.images!.length} attached image${params.images!.length === 1 ? '' : 's'} in memory for retry.`;
      if (this.isRunActive(params.runCtx)) {
        params.onWait(waitReason, snapshot, [...incompatiblePools], [...incompatibleModels]);
      }
      return null;
    }

    while (this.helium.runReview && this.usageManager) {
      if (!this.isRunActive(params.runCtx)) return null;
      const alt = this.usageManager.findAlternativePlanningModel({
        requestedEffort: params.requestedEffort,
        discoveredModels: this.getDiscoveredModels().heliumModels,
        snapshot,
        excludedPools: [...attemptedPools],
        excludedModels: [...attemptedModels],
        nowMs: this.now(),
      });
      if (!alt) break;

      attemptedPools.add(alt.poolId);
      attemptedModels.add(alt.modelId);

      this.pushTimeline({
        role: 'system',
        kind: 'status',
        taskId: taskIdOrUndefined(params.taskId),
        markdown: `**Quota fallback (Astra):** Codex hit quota (${lastReason}). Switching read-only structured planning to **${alt.displayName}** (\`${alt.modelId}\`).`,
      });
      this.setPhase(
        'astra_planning',
        `Astra fallback (${alt.displayName}) is planning in read-only mode...`
      );

      try {
        const fallbackRole: UsageTurnRole =
          params.stage === 'astra_escalation'
            ? 'astra_escalation_fallback'
            : 'astra_planning_fallback';
        const res = await this.runMeasuredTurn({
          runCtx: params.runCtx,
          poolId: alt.poolId,
          provider: 'antigravity',
          role: fallbackRole,
          stage: params.stage,
          modelId: alt.modelId,
          modelLabel: alt.displayName,
          effort: detectModelEffortTier({ id: alt.modelId, displayName: alt.displayName }),
          usedFallback: true,
          classifyResult: (r) => (isValidAstraTurnOutput(r.parsed) ? 'success' : 'provider_error'),
          execute: () =>
            this.helium.runReview!<AstraTurnOutput>({
              prompt: `${this.getPrompt('astra')}\n\n---\n\n${params.buildFallbackPrompt()}`,
              cwd: params.workspacePath,
              model: alt.modelId,
              allowDocEdits: false, // STRICTLY read-only: never silently grant write privileges!
              jsonSchema: ASTRA_TURN_JSON_SCHEMA as unknown as Record<string, unknown>,
              onProgress: (msg) => {
                if (this.isRunActive(params.runCtx)) this.setActivity(`Astra (${alt.displayName}): ${msg}`);
              },
              signal: params.runCtx.signal,
            }),
        });
        if (!this.isRunActive(params.runCtx)) return null;

        if (!isValidAstraTurnOutput(res.parsed)) {
          lastReason = `Fallback planner ${alt.modelId} did not satisfy the structured delegation contract.`;
          // Exclude incompatible fallback route for this interrupted stage and try another supported planner!
          incompatiblePools.add(alt.poolId);
          incompatibleModels.add(alt.modelId);
          continue;
        }
        this.usageManager.recordPoolSuccess(alt.poolId);

        return {
          parsed: res.parsed,
          actualModel: alt.modelId,
          actualEffort: cappedRequestedEffort,
          usedFallback: true,
          throttledReason: `Planned via read-only fallback ${alt.displayName} while Codex quota recovers.`,
        };
      } catch (err) {
        if (!this.isRunActive(params.runCtx)) return null;
        if (isCancellationError(err)) throw err;
        if (isQuotaExhaustedError(err)) {
          lastReason = err.details.reason;
          snapshot = await this.recordQuotaFailureAndRefresh(err.details);
          continue;
        }
        // Non-quota fallback error: mark this fallback route incompatible and try another supported planner.
        lastReason = `Codex exhausted and fallback planner ${alt.modelId} failed (${err instanceof Error ? err.message : String(err)}).`;
        incompatiblePools.add(alt.poolId);
        incompatibleModels.add(alt.modelId);
        continue;
      }
    }

    if (this.isRunActive(params.runCtx)) {
      params.onWait(lastReason, snapshot, [...incompatiblePools], [...incompatibleModels]);
    }
    return null;
  }

  private async resolveEligibleReviewer(params: {
    requestedEffort: ReasoningEffort;
    snapshot: LiveQuotaSnapshot | null;
    excludedFamilies: ReviewerFamily[];
    excludedPools: QuotaPoolId[];
    allowAntigravity: boolean;
  }): Promise<ReviewerRoutingDecision | null> {
    const cfg = this.getConfig();
    const cappedEffort = normalizeReviewerEffort(params.requestedEffort);
    const excludedFamilies = new Set<ReviewerFamily>(params.excludedFamilies);
    if (!params.allowAntigravity) {
      excludedFamilies.add('sonnet');
      excludedFamilies.add('neon');
    }

    const discovered = this.getDiscoveredModels();
    if (this.usageManager && params.snapshot) {
      return this.usageManager.selectEligibleReviewerFromSnapshot({
        snapshot: params.snapshot,
        requestedEffort: cappedEffort,
        strategy: cfg.reviewerStrategy,
        reviewerPriorityOrder: cfg.reviewerPriorityOrder,
        configuredSolModel: cfg.solModel,
        thresholds: cfg.thresholds,
        excludedFamilies: [...excludedFamilies],
        excludedPools: params.excludedPools,
        discoveredAntigravityModels: discovered.heliumModels,
        discoveredCodexModels: discovered.codexModels,
        requireVerifiedCatalog: this.enforceVerifiedCatalog,
        nowMs: this.now(),
      });
    }

    // No usageManager fallback: direct Sol unless codex is excluded/exhausted or configured model exceeds high
    if (
      excludedFamilies.has('sol') ||
      params.excludedPools.includes('codex') ||
      isAboveHighModelVariant(cfg.solModel)
    ) {
      return null;
    }

    return {
      strategy: cfg.reviewerStrategy,
      family: 'sol',
      provider: 'codex',
      modelId: cfg.solModel,
      displayLabel: `Codex Sol (${cfg.solModel})`,
      effort: cappedEffort,
      requestedEffort: cappedEffort,
      effortMode: 'exact',
      reason: 'Default Codex Sol reviewer.',
      bottleneckPool: 'codex',
      quotaAtDecision: {
        codex5h: 100,
        codexWeekly: 100,
        claude5h: 100,
        claudeWeekly: 100,
        gemini5h: 100,
        geminiWeekly: 100,
      },
    };
  }

  private async executeAstraPlanningStage(params: {
    runCtx: RunContext;
    userText: string;
    images?: TransientImageAttachment[];
    drainedNotes: string[];
    effectiveWorkspace: string;
    previousAttemptCount?: number;
    incompatiblePools?: QuotaPoolId[];
    incompatibleModels?: string[];
  }): Promise<void> {
    const { runCtx } = params;
    if (!this.isRunActive(runCtx)) return;
    const cfg = this.getConfig();
    const hasImages = Array.isArray(params.images) && params.images.length > 0;
    const imageMeta = hasImages ? params.images!.map(toImageAttachmentMetadata) : [];
    const promptSummaryForTask =
      params.userText ||
      (imageMeta.length > 0
        ? `[Attached ${imageMeta.length} image${imageMeta.length === 1 ? '' : 's'}: ${formatAttachmentSummaryLine(imageMeta)}]`
        : '');

    const prefixParts: string[] = [];
    if (params.drainedNotes.length > 0) {
      prefixParts.push(
        `[AgentBridge Background Sync — Work Completed Since Last Astra Turn]\n${params.drainedNotes.join('\n---\n')}`
      );
    }
    const astraReferenceContext = projectContextForAstra({
      projectMemoryBlock: this.getProjectMemoryBlock(params.effectiveWorkspace),
      taskRecords: this.taskRecords,
      activeTaskId: this.activeTask?.taskId ?? this.activeTaskRecordId,
    });
    if (astraReferenceContext) {
      prefixParts.push(astraReferenceContext);
    }
    prefixParts.push(
      cfg.reviewPassEnabled
        ? `[AgentBridge Reviewer Preference] Configured reviewer thinking effort is "${cfg.reviewerEffort}" (overrides sol_verification.effort; user controls this in settings).`
        : `[AgentBridge Reviewer Preference] Independent review pass is currently disabled in settings (configured reviewer thinking effort preference remains "${cfg.reviewerEffort}").`
    );
    if (imageMeta.length > 0) {
      prefixParts.push(buildImageTurnPromptNote(imageMeta));
    }
    const userSection = params.userText
      ? `[New User Message]\n${params.userText}`
      : `[New User Message]\n(No caption text — analyze the attached image${imageMeta.length === 1 ? '' : 's'} and respond accordingly.)`;
    const composedInput = `${prefixParts.join('\n\n')}\n\n${userSection}`;

    const recap = this.buildRecoveredRecap(true);
    const astraAttempt = await this.runAstraWithFailover({
      runCtx,
      stage: 'astra_planning',
      workspacePath: params.effectiveWorkspace,
      composedInput,
      images: hasImages ? params.images : undefined,
      requestedEffort: cfg.astraEffort,
      taskId: null,
      incompatiblePools: params.incompatiblePools,
      incompatibleModels: params.incompatibleModels,
      buildFallbackPrompt: () => {
        const parts: string[] = [];
        if (recap) parts.push(recap);
        parts.push(composedInput);
        return parts.join('\n\n');
      },
      onWait: (reason, snapshot, incompatiblePools, incompatibleModels) => {
        this.enterWaitingForQuota({
          runCtx,
          pending: {
            stage: 'astra_planning',
            userText: params.userText,
            ...(hasImages ? { images: [...params.images!] } : {}),
            drainedNotes: params.drainedNotes,
            effectiveWorkspace: params.effectiveWorkspace,
            lastReason: reason,
            incompatiblePools,
            incompatibleModels,
          },
          affectedAgent: 'Astra',
          reason,
          snapshot,
          taskId: null,
          previousAttemptCount: params.previousAttemptCount,
        });
      },
    });

    if (!astraAttempt || !this.isRunActive(runCtx)) {
      // Entered waiting_for_quota or superseded — unsent pendingAstraSyncNotes remain durable on disk.
      return;
    }

    const astraOut = astraAttempt.parsed;
    const cleanedChatResponse = this.stageMemoryProposalsFromText(
      astraOut.chat_response,
      params.effectiveWorkspace,
      'astra'
    );

    if (astraAttempt.usedFallback) {
      // Keep unsent sync notes durable until a real Codex Astra turn consumes them,
      // and append the fallback recap AFTER those unsent notes.
      this.pendingAstraSyncNotes.push(
        `[Planned via fallback ${astraAttempt.actualModel} while Codex recovered]\n` +
          `User: ${params.userText}\n` +
          `Astra fallback response: ${cleanedChatResponse.slice(0, 600)}`
      );
      this.persistCurrentSession();
    } else if (params.drainedNotes.length > 0) {
      // Consume only the prefix of notes that were actually delivered to Codex Astra.
      this.pendingAstraSyncNotes = this.pendingAstraSyncNotes.slice(params.drainedNotes.length);
      this.persistCurrentSession();
    }

    const planOutcome =
      astraOut.mode === 'chat_only' || !astraOut.delegation ? 'chat_only' : 'delegated';

    await this.telemetry.recordAgentTurn({
      sessionId: runCtx.sessionId,
      stage: 'astra_planning',
      provider: astraAttempt.usedFallback ? 'antigravity' : 'codex',
      modelId: astraAttempt.actualModel,
      effort: astraAttempt.actualEffort,
      usedFallback: astraAttempt.usedFallback,
      outcome: planOutcome,
    });
    if (!this.isRunActive(runCtx)) return;

    if (astraOut.mode === 'chat_only' || !astraOut.delegation) {
      this.pushTimeline({
        role: 'astra',
        kind: 'message',
        model: astraAttempt.actualModel,
        effort: astraAttempt.actualEffort,
        routingReason: astraAttempt.throttledReason ?? undefined,
        markdown: cleanedChatResponse,
      });
      this.setPhase('idle', '');
      this.emit('telemetryUpdated');
      return;
    }

    const taskId = crypto.randomUUID();
    const delegation = astraOut.delegation;
    const reviewDecision = this.computeEffectiveReviewDecision(delegation, cfg.reviewPassEnabled);

    await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'delegated_tasks_count');
    if (!this.isRunActive(runCtx)) return;
    await this.telemetry.createTask({
      taskId,
      sessionId: runCtx.sessionId,
      workspacePath: params.effectiveWorkspace,
      userPrompt: promptSummaryForTask,
      delegation,
      solEffortRequested: cfg.reviewerEffort,
    });
    if (!this.isRunActive(runCtx)) return;

    this.pushTimeline({
      role: 'astra',
      kind: 'plan_handoff',
      title: delegation.task_title,
      model: astraAttempt.actualModel,
      effort: reviewDecision.runReview ? cfg.reviewerEffort : undefined,
      planningEffort: astraAttempt.actualEffort,
      routingReason: astraAttempt.throttledReason ?? undefined,
      taskId,
      reviewSkipped: !reviewDecision.runReview,
      reviewSkipSource: reviewDecision.skipSource ?? undefined,
      reviewSkipReason: !reviewDecision.runReview ? reviewDecision.reason : undefined,
      markdown:
        `${cleanedChatResponse}\n\n` +
        `**Objective for Helium:** ${delegation.helium_instructions.objective}\n` +
        (delegation.helium_instructions.target_files.length > 0
          ? `\n**Target files:** \`${delegation.helium_instructions.target_files.join('`, `')}\``
          : '') +
        this.formatReviewDecisionLine(reviewDecision, cfg.reviewerEffort) +
        (astraAttempt.throttledReason
          ? `\n_${astraAttempt.throttledReason}_`
          : ''),
    });

    this.upsertTaskRecord(
      createTaskRecord({
        taskId,
        workspacePath: params.effectiveWorkspace,
        originalUserPrompt: promptSummaryForTask,
        delegation,
        reviewDecision,
      })
    );
    this.activeTaskRecordId = taskId;
    this.persistCurrentSession();

    this.activeTask = {
      taskId,
      workspacePath: params.effectiveWorkspace,
      originalUserPrompt: promptSummaryForTask,
      delegation,
      reviewDecision,
      heliumConversationId: null,
      lastHeliumResult: null,
      lastGitDelta: null,
      reviewerProvider: 'codex',
      reviewerFamily: 'sol',
      reviewerModelId: cfg.solModel,
      reviewerDisplayLabel: cfg.solModel,
      solThreadId: null,
      agyReviewConversationId: null,
      lastSolVerdict: null,
      revisionCount: 0,
    };

    await this.executeHeliumAndReviewCycle(runCtx, this.activeTask);
  }

  public async handleUserPrompt(
    userText: string,
    workspacePath: string,
    options?: {
      images?: TransientImageAttachment[];
      onAccepted?: () => void;
    }
  ): Promise<void> {
    const trimmed = userText.trim();
    const imgValidation = validateIncomingImageAttachments(options?.images);
    if (!imgValidation.ok) {
      throw new Error(imgValidation.error);
    }
    const validatedImages = imgValidation.attachments;
    const hasImages = validatedImages.length > 0;
    if (!trimmed && !hasImages) return;
    if (this.phase !== 'idle' && this.phase !== 'awaiting_intervention') {
      throw new Error(
        `AgentBridge is currently busy (${this.phase}). Cancel or wait before sending a new prompt.`
      );
    }

    if (hasImages) {
      const cfg = this.getConfig();
      const discoveredCodex = this.getDiscoveredModels().codexModels;
      const primaryCapable = isCodexModelImageCapable(cfg.astraModel, discoveredCodex);
      if (!primaryCapable) {
        const cachedQuota = this.usageManager?.getCachedSnapshot() ?? null;
        const reserveDecision = this.usageManager
          ? this.usageManager.resolveAstraPlanTarget({
              primaryModel: cfg.astraModel,
              primaryEffort: cfg.astraEffort,
              throttleMode: cfg.astraThrottleMode,
              throttleModel: cfg.astraThrottleModel,
              throttleEffort: cfg.astraThrottleEffort,
              snapshot: cachedQuota,
              thresholds: cfg.thresholds,
              discoveredCodexModels: discoveredCodex,
            })
          : null;
        const throttleCapable = Boolean(
          reserveDecision &&
            reserveDecision.usedAlternateModel &&
            isCodexModelImageCapable(reserveDecision.modelId, discoveredCodex)
        );
        if (!throttleCapable) {
          throw new Error(
            `The selected Codex Astra model ("${cfg.astraModel}") does not support image inputs. Select an image-capable model in Routing settings or remove the attached image(s).`
          );
        }
      }
    }

    // Reserve run ownership SYNCHRONOUSLY before the very first await so session switches
    // or concurrent calls during quota reads can never leak state across sessions.
    this.clearQuotaWait();
    const generation = ++this.runGeneration;
    if (!this.astraWorkspacePath) {
      this.astraWorkspacePath = workspacePath;
    }
    const effectiveWorkspace = this.astraWorkspacePath;
    const abortController = new AbortController();
    this.abortController = abortController;
    const runCtx: RunContext = {
      generation,
      sessionId: this.sessionId,
      workspacePath: effectiveWorkspace,
      signal: abortController.signal,
    };

    const prevActiveTask = this.phase === 'awaiting_intervention' ? this.activeTask : null;
    if (prevActiveTask) {
      const prevRec = this.getTaskRecord(prevActiveTask.taskId);
      if (prevRec) {
        markTaskAborted(prevRec, 'Superseded by a new user prompt.');
      }
      this.activeTask = null;
      this.activeTaskRecordId = null;
      this.lastSolReviewId = null;
      this.emit('clearDiagnostics');
    }

    // Push user message (metadata only for attachments!) and transition out of idle synchronously before any await.
    const imageMeta = hasImages ? validatedImages.map(toImageAttachmentMetadata) : undefined;
    this.pushTimeline({
      role: 'user',
      kind: 'message',
      markdown: trimmed,
      ...(imageMeta ? { attachments: imageMeta } : {}),
    });
    this.setPhase('astra_planning', 'Checking live quotas...');
    options?.onAccepted?.();

    // Keep unsent sync notes durable on disk until a real Codex Astra turn consumes them.
    const notesToSend = [...this.pendingAstraSyncNotes];

    try {
      if (prevActiveTask) {
        await this.telemetry.finalizeTask({
          taskId: prevActiveTask.taskId,
          status: 'aborted',
          revisionCount: prevActiveTask.revisionCount,
        });
        if (!this.isRunActive(runCtx)) return;
      }

      const quotaSnap = await this.getLiveQuotaSnapshot(false);
      if (!this.isRunActive(runCtx)) return;

      await this.telemetry.ensureSession({
        sessionId: runCtx.sessionId,
        workspacePath: effectiveWorkspace,
        codex5hPct: quotaSnap?.codex.fiveHour.remainingPct ?? null,
        bottleneckPool: quotaSnap?.bottleneckPool ?? 'codex',
      });
      if (!this.isRunActive(runCtx)) return;
      await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'prompt_count');
      if (!this.isRunActive(runCtx)) return;

      await this.executeAstraPlanningStage({
        runCtx,
        userText: trimmed,
        ...(hasImages ? { images: validatedImages } : {}),
        drainedNotes: notesToSend,
        effectiveWorkspace,
      });
    } catch (err) {
      if (!this.isRunActive(runCtx)) return;
      if (this.getPhase() !== 'waiting_for_quota') {
        const message = redactImageDataUrls(err instanceof Error ? err.message : String(err));
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          markdown: `**Run stopped:** ${message}`,
        });
        this.setPhase(this.activeTask?.lastSolVerdict ? 'awaiting_intervention' : 'idle', '');
      }
    } finally {
      if (this.abortController === abortController) {
        this.abortController = null;
      }
    }
  }

  private async executeHeliumAndReviewCycle(
    runCtx: RunContext,
    task: ActiveTaskContext,
    revisionFeedback?: string,
    resumeInfo?: {
      baseline: WorkspaceSnapshot;
      hadQuotaFailure: boolean;
      lastFailedModel: string | null;
      lastFailureReason: string | null;
      previousAttemptCount?: number;
    }
  ): Promise<void> {
    if (!this.isRunActive(runCtx)) return;
    const cfg = this.getConfig();
    const attemptNumber = task.revisionCount + 1;

    // Preserve the original Git baseline across quota failover & waiting retries.
    const baseline = resumeInfo?.baseline ?? (await this.gitHooks.captureBaseline(task.workspacePath));
    if (!this.isRunActive(runCtx)) return;

    let snapshot = await this.getLiveQuotaSnapshot(true);
    if (!this.isRunActive(runCtx)) return;
    const attemptedPools = new Set<QuotaPoolId>();
    const attemptedModels = new Set<string>();
    let hadQuotaFailure = resumeInfo?.hadQuotaFailure ?? false;
    let lastFailedModel = resumeInfo?.lastFailedModel ?? null;
    let lastReason = resumeInfo?.lastFailureReason ?? 'No eligible Helium coding model pool available.';

    const selectNextHeliumCandidate = (): {
      modelId: string;
      displayName: string;
      poolId: QuotaPoolId;
      isFallback: boolean;
    } | null => {
      const primaryPool = inferQuotaPoolForModel('antigravity', cfg.heliumModel);
      const primaryExhausted =
        attemptedPools.has(primaryPool) ||
        attemptedModels.has(cfg.heliumModel) ||
        (this.usageManager?.isPoolConfirmedExhausted(primaryPool, snapshot, this.now()) ?? false);

      if (!primaryExhausted) {
        return {
          modelId: cfg.heliumModel,
          displayName: cfg.heliumModel,
          poolId: primaryPool,
          isFallback: false,
        };
      }

      if (!this.usageManager) return null;
      const alt = this.usageManager.findAlternativeHeliumModel({
        currentModel: cfg.heliumModel,
        discoveredModels: this.getDiscoveredModels().heliumModels,
        snapshot,
        excludedPools: [...attemptedPools],
        excludedModels: [...attemptedModels],
        nowMs: this.now(),
      });
      if (!alt) return null;
      return { ...alt, isFallback: true };
    };

    let heliumResult: HeliumRunResult | null = null;
    let actualHeliumModel = cfg.heliumModel;

    while (true) {
      if (!this.isRunActive(runCtx)) return;
      const candidate = selectNextHeliumCandidate();
      if (!candidate) {
        this.enterWaitingForQuota({
          runCtx,
          pending: {
            stage: 'helium_coding',
            taskId: task.taskId,
            revisionFeedback,
            baseline,
            hadQuotaFailure: true,
            lastFailedModel,
            lastReason,
          },
          affectedAgent: 'Helium',
          reason: lastReason,
          snapshot,
          taskId: task.taskId,
          previousAttemptCount: resumeInfo?.previousAttemptCount,
        });
        return;
      }

      if (candidate.isFallback && lastFailedModel !== candidate.modelId) {
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          taskId: task.taskId,
          markdown:
            `**Quota fallback (Helium):** ${lastFailedModel || cfg.heliumModel} unavailable (${lastReason}). ` +
            `Switching coding to **${candidate.displayName}** (\`${candidate.modelId}\`) with existing baseline preserved.`,
        });
      }

      // Build continuation context whenever failing over or resuming after a quota hit
      let continuationContext: string | undefined;
      if (hadQuotaFailure || candidate.isFallback) {
        let partialFilesList = '';
        try {
          const partialDelta = await this.gitHooks.captureDelta(baseline);
          if (partialDelta.changedFiles.length > 0) {
            partialFilesList = `\nFiles modified so far since the original task baseline: ${partialDelta.changedFiles.join(', ')}.`;
          }
        } catch {
          // ignore snapshot inspection failure; still instruct model to inspect workspace
        }
        if (!this.isRunActive(runCtx)) return;
        continuationContext =
          `The previous implementation attempt${lastFailedModel ? ` (${lastFailedModel})` : ''} stopped due to provider quota limits (${lastReason}).` +
          partialFilesList +
          `\nBefore making changes, inspect the existing workspace state (\`git status\`, \`git diff\`, and relevant modified/untracked files), preserve any valid partial edits already made, and continue from there to complete the task and run the verification commands.`;
      }

      this.setPhase(
        'helium_coding',
        `Helium (${candidate.modelId}) is implementing "${task.delegation.task_title}" (pass #${attemptNumber})...`
      );

      const skipReview = !task.reviewDecision.runReview;
      const heliumReferenceContext = projectContextForHelium({
        projectMemoryBlock: this.getProjectMemoryBlock(task.workspacePath),
        task: this.getTaskRecord(task.taskId),
        isQuotaContinuation: hadQuotaFailure || candidate.isFallback,
      });
      const heliumTaskPrompt = buildHeliumPrompt(
        task.originalUserPrompt,
        task.delegation,
        revisionFeedback,
        continuationContext,
        skipReview
          ? {
              finalUserSummary: true,
              reviewSkipReason: task.reviewDecision.reason,
              canEscalateToReview: task.reviewDecision.skipSource === 'astra',
              referenceContext: heliumReferenceContext || undefined,
            }
          : heliumReferenceContext
            ? { referenceContext: heliumReferenceContext }
            : undefined
      );
      const heliumPrompt = `${this.getPrompt('helium')}\n\n---\n\n${heliumTaskPrompt}`;

      await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'helium_runs');
      if (!this.isRunActive(runCtx)) return;
      attemptedPools.add(candidate.poolId);
      attemptedModels.add(candidate.modelId);
      actualHeliumModel = candidate.modelId;

      let res: HeliumRunResult;
      try {
        res = await this.runMeasuredTurn({
          runCtx,
          poolId: candidate.poolId,
          provider: 'antigravity',
          role: candidate.isFallback ? 'helium_fallback' : 'helium_coding',
          stage: 'helium_coding',
          modelId: candidate.modelId,
          modelLabel: candidate.displayName,
          effort: detectModelEffortTier({ id: candidate.modelId, displayName: candidate.displayName }),
          usedFallback: candidate.isFallback,
          classifyResult: (r) =>
            r.status === 'INTERRUPTED'
              ? 'cancelled'
              : r.status === 'FAILED'
                ? r.quotaExhausted
                  ? 'quota_rejected'
                  : 'provider_error'
                : 'success',
          execute: () =>
            this.helium.runHelium({
              prompt: heliumPrompt,
              cwd: task.workspacePath,
              model: candidate.modelId,
              // Do not resume a conversation bound to a different/exhausted pool/model
              resumeConversationId: candidate.isFallback || hadQuotaFailure ? null : task.heliumConversationId,
              skipPermissions: cfg.heliumSkipPermissions,
              onProgress: (msg) => {
                if (this.isRunActive(runCtx)) this.setActivity(msg);
              },
              signal: runCtx.signal,
            }),
        });
      } catch (err) {
        if (!this.isRunActive(runCtx)) return;
        if (isCancellationError(err)) throw err;
        if (isQuotaExhaustedError(err)) {
          hadQuotaFailure = true;
          lastFailedModel = candidate.modelId;
          lastReason = err.details.reason;
          snapshot = await this.recordQuotaFailureAndRefresh(err.details);
          continue;
        }
        throw err;
      }

      if (!this.isRunActive(runCtx)) return;
      if (res.status === 'INTERRUPTED') {
        throw new Error('Helium execution was cancelled.');
      }

      if (res.status === 'FAILED' && res.quotaExhausted) {
        // NEVER feed quota-failed Helium output into verification!
        hadQuotaFailure = true;
        lastFailedModel = candidate.modelId;
        lastReason = res.quotaExhausted.reason;

        const partialDelta = await this.gitHooks.captureDelta(baseline).catch(() => null);
        if (!this.isRunActive(runCtx)) return;
        const failedRec = this.getTaskRecord(task.taskId);
        if (failedRec) {
          recordTaskFixAttempt(failedRec, {
            attemptNumber,
            modelId: candidate.modelId,
            result: res,
            gitDelta: partialDelta,
            hadQuotaFallback: true,
          });
          this.persistCurrentSession();
        }
        await this.telemetry.recordHeliumRun({
          taskId: task.taskId,
          attemptNumber,
          modelId: candidate.modelId,
          conversationId: res.conversationId,
          status: 'FAILED',
          durationSeconds: res.durationSeconds,
          changedFilesCount: partialDelta?.changedFiles.length ?? 0,
        });

        snapshot = await this.recordQuotaFailureAndRefresh(res.quotaExhausted);
        continue;
      }

      this.usageManager?.recordPoolSuccess(candidate.poolId);
      heliumResult = res;
      break;
    }

    if (heliumResult.conversationId) {
      task.heliumConversationId = heliumResult.conversationId;
    }
    task.lastHeliumResult = heliumResult;

    // Capture isolated post-Helium Git diff against the ORIGINAL baseline
    const gitDelta: GitWorkspaceDelta = await this.gitHooks.captureDelta(baseline);
    if (!this.isRunActive(runCtx)) return;
    task.lastGitDelta = gitDelta;

    const implRec = this.getTaskRecord(task.taskId);
    if (implRec) {
      recordTaskFixAttempt(implRec, {
        attemptNumber,
        modelId: actualHeliumModel,
        result: heliumResult,
        gitDelta,
        hadQuotaFallback: hadQuotaFailure,
      });
      if (task.reviewDecision.runReview) {
        implRec.status = 'reviewing';
      }
      this.persistCurrentSession();
    }

    await this.telemetry.recordHeliumRun({
      taskId: task.taskId,
      attemptNumber,
      modelId: actualHeliumModel,
      conversationId: heliumResult.conversationId,
      status: heliumResult.status,
      durationSeconds: heliumResult.durationSeconds,
      changedFilesCount: gitDelta.changedFiles.length,
    });
    if (!this.isRunActive(runCtx)) return;

    const skipReview = !task.reviewDecision.runReview;
    if (skipReview) {
      // Never present a failed or incomplete Helium run as completed.
      if (heliumResult.status !== 'SUCCESS') {
        await this.telemetry.finalizeTask({
          taskId: task.taskId,
          status: 'aborted',
          revisionCount: task.revisionCount,
        });
        if (!this.isRunActive(runCtx)) return;
        const abortedRec = this.getTaskRecord(task.taskId);
        if (abortedRec) {
          markTaskAborted(abortedRec, `Helium finished with status ${heliumResult.status}.`);
        }
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          taskId: task.taskId,
          markdown:
            `**Helium failed (${heliumResult.status}) — task was not marked complete.**` +
            (heliumResult.responseText ? `\n\n${heliumResult.responseText}` : '') +
            (heliumResult.rawError ? `\n\n\`\`\`\n${heliumResult.rawError}\n\`\`\`` : ''),
        });
        this.activeTask = null;
        this.activeTaskRecordId = null;
        this.lastSolReviewId = null;
        this.persistCurrentSession();
        this.setPhase('idle', '');
        this.emit('telemetryUpdated');
        return;
      }

      // If review is enabled and Astra skipped it, honor Helium escalating broader/riskier work.
      if (task.reviewDecision.skipSource === 'astra') {
        const escalation = parseHeliumReviewEscalation(heliumResult.responseText || '');
        if (escalation.escalated) {
          task.reviewDecision = {
            runReview: true,
            skipSource: null,
            reason: `Escalated by Helium: ${escalation.reason}`,
          };
          heliumResult = {
            ...heliumResult,
            responseText: escalation.cleanedText,
          };
          task.lastHeliumResult = heliumResult;
          const escRec = this.getTaskRecord(task.taskId);
          if (escRec) {
            escRec.reviewDecision = { ...task.reviewDecision };
            escRec.status = 'reviewing';
            appendTaskDecision(escRec, 'system', `Review escalated by Helium: ${escalation.reason}`);
            this.persistCurrentSession();
          }
          this.pushTimeline({
            role: 'system',
            kind: 'status',
            taskId: task.taskId,
            markdown: `**Review pass activated:** Helium reported broader or riskier work than planned (${escalation.reason}). Running independent review.`,
          });
          this.pushTimeline({
            role: 'helium',
            kind: 'helium_report',
            title: `Helium Pass #${attemptNumber} (${actualHeliumModel} • ${gitDelta.changedFiles.length} file${gitDelta.changedFiles.length === 1 ? '' : 's'} touched • ${heliumResult.durationSeconds.toFixed(1)}s)`,
            model: actualHeliumModel,
            taskId: task.taskId,
            markdown:
              (heliumResult.responseText || '_Helium completed without a text report._') +
              (heliumResult.rawError ? `\n\n\`\`\`\n${heliumResult.rawError}\n\`\`\`` : ''),
          });
          await this.executeReviewStage({
            runCtx,
            task,
            heliumResult,
            gitDelta,
            attemptNumber,
          });
          return;
        }
      }

      // Complete directly with Helium's single visible final user-facing summary (no reviewer call, no duplicate report).
      const skipSource = task.reviewDecision.skipSource ?? 'setting';
      const skipReason = task.reviewDecision.reason;
      const skipLabel = skipSource === 'setting' ? 'setting disabled' : 'Astra decision';
      const finalSummaryText =
        heliumResult.responseText?.trim() ||
        `Completed **${task.delegation.task_title}** across ${gitDelta.changedFiles.length} file(s). _Helium returned no detailed summary text._`;

      await this.telemetry.finalizeTask({
        taskId: task.taskId,
        status: 'completed_no_review',
        revisionCount: task.revisionCount,
        reviewSkipped: true,
        reviewSkipSource: skipSource,
        reviewSkipReason: skipReason,
      });
      if (!this.isRunActive(runCtx)) return;

      this.emit('clearDiagnostics');
      this.pushTimeline({
        role: 'helium',
        kind: 'helium_final',
        title: task.delegation.task_title,
        model: actualHeliumModel,
        taskId: task.taskId,
        markdown: finalSummaryText,
        reviewSkipped: true,
        reviewSkipSource: skipSource,
        reviewSkipReason: skipReason,
      });

      const noReviewRec = this.getTaskRecord(task.taskId);
      if (noReviewRec) {
        markTaskCompletedNoReview(noReviewRec, finalSummaryText, skipLabel, skipReason);
      }

      this.pendingAstraSyncNotes.push(
        `Task "${task.delegation.task_title}" completed without independent review (skipped by ${skipLabel}: ${skipReason}).\n` +
          `Changed files: ${gitDelta.changedFiles.join(', ') || 'none'}.\n` +
          `Implemented by ${actualHeliumModel}. Summary delivered to user:\n${finalSummaryText}`
      );
      this.activeTask = null;
      this.activeTaskRecordId = null;
      this.lastSolReviewId = null;
      this.persistCurrentSession();

      this.setPhase('idle', '');
      this.emit('telemetryUpdated');
      return;
    }

    this.pushTimeline({
      role: 'helium',
      kind: 'helium_report',
      title: `Helium Pass #${attemptNumber} (${actualHeliumModel} • ${gitDelta.changedFiles.length} file${gitDelta.changedFiles.length === 1 ? '' : 's'} touched • ${heliumResult.durationSeconds.toFixed(1)}s)`,
      model: actualHeliumModel,
      taskId: task.taskId,
      markdown:
        (heliumResult.responseText || '_Helium completed without a text report._') +
        (heliumResult.rawError ? `\n\n\`\`\`\n${heliumResult.rawError}\n\`\`\`` : ''),
    });

    await this.executeReviewStage({
      runCtx,
      task,
      heliumResult,
      gitDelta,
      attemptNumber,
    });
  }

  private async executeReviewStage(params: {
    runCtx: RunContext;
    task: ActiveTaskContext;
    heliumResult: HeliumRunResult;
    gitDelta: GitWorkspaceDelta;
    attemptNumber: number;
    previousAttemptCount?: number;
  }): Promise<void> {
    const { runCtx, task, heliumResult, gitDelta, attemptNumber } = params;
    if (!this.isRunActive(runCtx)) return;
    const cfg = this.getConfig();
    const allowAntigravity = Boolean(this.helium.runReview);

    const reviewerReferenceContext = projectContextForReviewer({
      projectMemoryBlock: this.getProjectMemoryBlock(task.workspacePath),
      task: this.getTaskRecord(task.taskId),
      attemptNumber,
      hasFreshDiff: Boolean(gitDelta.diffText || gitDelta.untrackedSnapshots.length > 0),
    });
    const reviewPrompt = buildSolReviewPrompt({
      originalUserPrompt: task.originalUserPrompt,
      delegation: task.delegation,
      heliumResult,
      gitDelta,
      attemptNumber,
      referenceContext: reviewerReferenceContext || undefined,
    });

    let snapshot = await this.getLiveQuotaSnapshot(true);
    if (!this.isRunActive(runCtx)) return;
    const attemptedFamilies: ReviewerFamily[] = [];
    const attemptedPools: QuotaPoolId[] = [];
    let lastReason = 'All reviewer pools are currently exhausted.';
    let previousReviewer: string | null = null;

    let routing: ReviewerRoutingDecision | null = null;
    let verdict: SolVerdictOutput | null = null;
    // Keep candidate conversation IDs local until verification SUCCEEDS so a failed revision
    // review never overwrites the previous rejection's reviewer thread ID!
    let candidateSolThreadId: string | null = null;
    let candidateAgyConvId: string | null = null;
    let successfulPromptHash: string | null = null;

    while (true) {
      if (!this.isRunActive(runCtx)) return;
      const candidate = await this.resolveEligibleReviewer({
        requestedEffort: cfg.reviewerEffort,
        snapshot,
        excludedFamilies: attemptedFamilies,
        excludedPools: attemptedPools,
        allowAntigravity,
      });

      if (!candidate) {
        this.enterWaitingForQuota({
          runCtx,
          pending: {
            stage: 'sol_reviewing',
            taskId: task.taskId,
            heliumResult,
            gitDelta,
            attemptNumber,
            lastReason,
          },
          affectedAgent: 'Reviewer',
          reason: lastReason,
          snapshot,
          taskId: task.taskId,
          previousAttemptCount: params.previousAttemptCount,
        });
        return;
      }

      if (previousReviewer) {
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          taskId: task.taskId,
          markdown:
            `**Quota fallback (Reviewer):** ${previousReviewer} hit quota (${lastReason}). ` +
            `Switching verification to **${candidate.displayLabel}** using the same Helium output and Git diff.`,
        });
      }

      const poolId = getReviewerPoolId(candidate.family);
      attemptedFamilies.push(candidate.family);
      attemptedPools.push(poolId);
      candidateSolThreadId = null;
      candidateAgyConvId = null;
      const reviewerPrompt = this.getPrompt('reviewer');
      const reviewerPromptHash = PromptStore.hash(reviewerPrompt);

      this.setPhase(
        'sol_reviewing',
        `Verifying with ${candidate.displayLabel} (effort: ${formatReviewerEffortLabel(candidate)})...`
      );

      const isFallbackReview = attemptedFamilies.length > 1;
      const candidateEffortTelemetry = getReviewerEffortTelemetryValue(candidate);
      try {
        if (candidate.provider === 'antigravity' && this.helium.runReview) {
          const fullAgyPrompt = `${reviewerPrompt}\n\n---\n\n${reviewPrompt}`;
          const agyRes = await this.runMeasuredTurn({
            runCtx,
            poolId,
            provider: 'antigravity',
            role: isFallbackReview ? 'review_fallback' : 'review',
            stage: 'sol_reviewing',
            modelId: candidate.modelId,
            modelLabel: candidate.displayLabel,
            effort: candidateEffortTelemetry,
            reviewerFamily: candidate.family,
            usedFallback: isFallbackReview,
            execute: () =>
              this.helium.runReview!<SolVerdictOutput>({
                prompt: fullAgyPrompt,
                cwd: task.workspacePath,
                model: candidate.modelId,
                allowDocEdits: true,
                skipPermissions: cfg.heliumSkipPermissions,
                jsonSchema: SOL_VERDICT_JSON_SCHEMA as unknown as Record<string, unknown>,
                onProgress: (msg) => {
                  if (this.isRunActive(runCtx)) this.setActivity(`${candidate.displayLabel}: ${msg}`);
                },
                signal: runCtx.signal,
              }),
          });
          if (!this.isRunActive(runCtx)) return;
          candidateAgyConvId = agyRes.conversationId;
          verdict = agyRes.parsed;
        } else {
          const solTurn = await this.runMeasuredTurn({
            runCtx,
            poolId,
            provider: 'codex',
            role: isFallbackReview ? 'review_fallback' : 'review',
            stage: 'sol_reviewing',
            modelId: candidate.modelId,
            modelLabel: candidate.displayLabel,
            effort: candidateEffortTelemetry,
            reviewerFamily: candidate.family,
            usedFallback: isFallbackReview,
            execute: async () => {
              const solThreadId = await this.codex.startThread({
                model: candidate.modelId,
                cwd: task.workspacePath,
                ephemeral: true,
                sandbox: 'workspace-write',
                developerInstructions: reviewerPrompt,
              });
              if (!this.isRunActive(runCtx)) {
                throw new Error('Turn cancelled by user');
              }
              candidateSolThreadId = solThreadId;

              return this.codex.runTurn<SolVerdictOutput>({
                threadId: solThreadId,
                text: reviewPrompt,
                model: candidate.modelId,
                effort: candidate.effort,
                cwd: task.workspacePath,
                allowWorkspaceWrite: true,
                outputSchema: SOL_VERDICT_JSON_SCHEMA as unknown as Record<string, unknown>,
                onProgress: (msg) => {
                  if (this.isRunActive(runCtx)) this.setActivity(`${candidate.displayLabel}: ${msg}`);
                },
                signal: runCtx.signal,
              });
            },
          });
          if (!this.isRunActive(runCtx)) return;
          verdict = solTurn.parsed;
        }

        this.usageManager?.recordPoolSuccess(poolId);
        successfulPromptHash = reviewerPromptHash;
        routing = candidate;
        break;
      } catch (err) {
        if (!this.isRunActive(runCtx)) return;
        if (isCancellationError(err) || !isQuotaExhaustedError(err)) {
          throw err;
        }
        previousReviewer = candidate.displayLabel;
        lastReason = err.details.reason;
        snapshot = await this.recordQuotaFailureAndRefresh(err.details);
      }
    }

    const routingEffortLabel = formatReviewerEffortLabel(routing);
    const routingEffortTelemetry = getReviewerEffortTelemetryValue(routing);

    if (this.usageManager) {
      await this.telemetry.recordRoutingDecision({
        sessionId: runCtx.sessionId,
        taskId: task.taskId,
        decision: routing,
        effortUsed: routingEffortTelemetry,
      });
      if (!this.isRunActive(runCtx)) return;
    }

    if (routing.family === 'sonnet') {
      await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'sonnet_reviews');
    } else if (routing.family === 'neon') {
      await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'neon_reviews');
    } else {
      await this.telemetry.incrementSessionCounter(runCtx.sessionId, 'sol_reviews');
    }
    if (!this.isRunActive(runCtx)) return;

    const recordedReviewId = await this.telemetry.recordSolReview({
      taskId: task.taskId,
      attemptNumber,
      reviewerFamily: routing.family,
      modelId: routing.modelId,
      effortUsed: routingEffortTelemetry,
      verdict,
    });
    if (!this.isRunActive(runCtx)) return;

    // Commit reviewer identity, conversation ID, verdict, and review ID atomically ONLY while run is active!
    task.reviewerProvider = routing.provider;
    task.reviewerFamily = routing.family;
    task.reviewerModelId = routing.modelId;
    task.reviewerDisplayLabel = routing.displayLabel;
    task.solThreadId = routing.provider === 'codex' ? candidateSolThreadId : null;
    task.agyReviewConversationId = routing.provider === 'antigravity' ? candidateAgyConvId : null;
    if (successfulPromptHash) {
      if (task.solThreadId) {
        this.reviewerPromptHashes.set(`codex:${task.solThreadId}`, successfulPromptHash);
      }
      if (task.agyReviewConversationId) {
        this.reviewerPromptHashes.set(
          `antigravity:${task.agyReviewConversationId}`,
          successfulPromptHash
        );
      }
    }
    task.lastSolVerdict = verdict;
    this.lastRoutingDecision = routing;
    this.lastSolReviewId = recordedReviewId;

    const reviewRec = this.getTaskRecord(task.taskId);
    if (reviewRec) {
      recordTaskReviewOutcome(reviewRec, {
        attemptNumber,
        reviewerProvider: routing.provider,
        reviewerFamily: routing.family,
        reviewerModelId: routing.modelId,
        reviewerLabel: routing.displayLabel,
        effort: routingEffortLabel,
        solThreadId: task.solThreadId,
        agyReviewConversationId: task.agyReviewConversationId,
        verdict,
        gitDelta,
        usedQuotaFallback: attemptedFamilies.length > 1,
      });
    }

    // Refresh live quota snapshot post-review so UI gauges reflect new usage immediately
    if (this.usageManager) {
      void this.usageManager
        .getQuotaSnapshot(true)
        .then((snap) => this.telemetry.recordQuotaSnapshot(snap, runCtx.sessionId))
        .catch(() => {});
    }

    if (verdict.approved) {
      const finalStatus =
        task.revisionCount === 0 ? 'approved_first_pass' : 'approved_after_revisions';
      const summaryText =
        verdict.final_user_response?.trim() ||
        `Completed **${task.delegation.task_title}** and verified changes across ${gitDelta.changedFiles.length} file(s).`;

      await this.telemetry.finalizeTask({
        taskId: task.taskId,
        status: finalStatus,
        revisionCount: task.revisionCount,
        reviewerModel: routing.modelId,
        approvedSummary: summaryText,
      });
      // CRITICAL: recheck run ownership after telemetry finalization before mutating session/UI/task state!
      if (!this.isRunActive(runCtx)) return;

      this.emit('clearDiagnostics');
      const docsUpdated = Array.isArray(verdict.docs_updated) ? verdict.docs_updated : [];

      this.pushTimeline({
        role: 'sol',
        kind: 'sol_approved',
        title: task.delegation.task_title,
        model: routing.modelId,
        reviewerLabel: routing.displayLabel,
        routingReason: routing.reason,
        effort: routingEffortLabel,
        taskId: task.taskId,
        markdown: summaryText,
        docsUpdated,
        optionalNotes: verdict.optional_low_notes?.filter((n) => Boolean(n.trim())),
      });

      const docsSyncLine =
        docsUpdated.length > 0
          ? `\nDocs updated by reviewer: ${docsUpdated
              .map((d) => `${d.file} (${d.location_source}: ${d.summary})`)
              .join('; ')}.`
          : '';

      this.pendingAstraSyncNotes.push(
        `Task "${task.delegation.task_title}" succeeded (${finalStatus}).\n` +
          `Changed files: ${gitDelta.changedFiles.join(', ') || 'none'}.${docsSyncLine}\n` +
          `Verified by ${routing.displayLabel} (effort=${routingEffortLabel}). Summary delivered to user:\n${summaryText}`
      );
      this.activeTask = null;
      this.activeTaskRecordId = null;
      this.lastSolReviewId = null;
      this.persistCurrentSession();

      this.setPhase('idle', '');
      this.emit('telemetryUpdated');
      return;
    }

    // Reviewer rejected (approved === false)
    this.activeTaskRecordId = task.taskId;
    this.persistCurrentSession();
    this.pushTimeline({
      role: 'sol',
      kind: 'sol_rejected',
      title: verdict.rejection_headline || `${routing.displayLabel} flagged issues requiring review`,
      model: routing.modelId,
      reviewerLabel: routing.displayLabel,
      routingReason: routing.reason,
      effort: routingEffortLabel,
      taskId: task.taskId,
      verdict,
      diffPreview: gitDelta.diffText.slice(0, 12000),
      markdown:
        `**${verdict.rejection_headline || 'Verification paused'}** (Max Gravity: \`${verdict.max_gravity.toUpperCase()}\`)\n\n` +
        verdict.issues
          .map(
            (iss) =>
              `- **[${iss.gravity.toUpperCase()}] \`${iss.file}:${iss.start_line}\`** (${iss.category} / ${iss.subcategory}): ${iss.why_it_matters}\n  - *Suggested fix:* ${iss.suggested_fix}`
          )
          .join('\n'),
    });

    this.setPhase(
      'awaiting_intervention',
      `Paused: ${routing.displayLabel} flagged issues for your decision`
    );
    this.emit('solRejected', {
      workspacePath: task.workspacePath,
      taskTitle: task.delegation.task_title,
      reviewerLabel: routing.displayLabel,
      verdict,
    });
    this.emit('telemetryUpdated');
  }

  private async executeSolFollowupStage(
    runCtx: RunContext,
    task: ActiveTaskContext,
    question: string,
    previousAttemptCount?: number
  ): Promise<void> {
    if (!this.isRunActive(runCtx)) return;
    const verdict = task.lastSolVerdict;
    const cfg = this.getConfig();
    const allowAntigravity = Boolean(this.helium.runReview);
    let snapshot = await this.getLiveQuotaSnapshot(true);
    if (!this.isRunActive(runCtx)) return;

    const attemptedFamilies: ReviewerFamily[] = [];
    const attemptedPools: QuotaPoolId[] = [];
    let lastReason = 'All reviewer pools are currently exhausted.';
    let previousReviewer: string | null = null;

    const followupReferenceContext = projectContextForReviewerFollowup({
      projectMemoryBlock: this.getProjectMemoryBlock(task.workspacePath),
      task: this.getTaskRecord(task.taskId),
      hasFreshDiff: false,
    });
    const buildResumedQuestion = (updatedPrompt?: string) => {
      const parts: string[] = [];
      if (updatedPrompt) {
        parts.push(
          updatedPrompt,
          '[Updated Reviewer Instructions — Supersede Earlier Prompt]\nUse the updated Reviewer instructions above instead of any earlier Reviewer prompt from this conversation. The read-only follow-up Q&A mode below still applies to this turn.'
        );
      }
      parts.push(REVIEWER_FOLLOWUP_MODE_INSTRUCTIONS);
      if (followupReferenceContext) parts.push(followupReferenceContext);
      parts.push(`[User Follow-Up Question]\n${question}`);
      return parts.join('\n\n');
    };
    const buildFallbackQuestion = () => {
      const parts: string[] = [REVIEWER_FOLLOWUP_MODE_INSTRUCTIONS];
      if (followupReferenceContext) parts.push(followupReferenceContext);
      parts.push(
        `[Follow-up on rejected review for "${task.delegation.task_title}"]\n` +
          `Headline: ${verdict?.rejection_headline || 'Issues detected'}\n` +
          `Findings:\n` +
          (verdict?.issues
            .map((iss) => `- [${iss.gravity}] ${iss.file}:${iss.start_line}: ${iss.why_it_matters}`)
            .join('\n') || '(none)') +
          `\n\nUser question:\n${question}`
      );
      return parts.join('\n\n');
    };

    while (true) {
      if (!this.isRunActive(runCtx)) return;
      let chosen: {
        provider: 'codex' | 'antigravity';
        family: ReviewerFamily;
        modelId: string;
        displayLabel: string;
        effort: ReasoningEffort;
        requestedEffort: ReviewerEffort;
        effortMode: ReviewerEffortMode;
        isSameReviewer: boolean;
        effortChangedModel: boolean;
      } | null = null;

      const origPool = getReviewerPoolId(task.reviewerFamily);
      const requestedEffort = cfg.reviewerEffort;
      const discovered = this.getDiscoveredModels();
      const origModelResolved = !this.usageManager
        ? isAboveHighModelVariant(task.reviewerModelId)
          ? null
          : {
              modelId: task.reviewerModelId,
              displayLabel: task.reviewerDisplayLabel,
              provider: task.reviewerProvider,
              effectiveEffort: requestedEffort,
              effortMode: 'exact' as ReviewerEffortMode,
            }
        : this.usageManager.resolveReviewerModelForFamily({
            family: task.reviewerFamily,
            effort: requestedEffort,
            configuredSolModel: cfg.solModel,
            discoveredAntigravityModels: discovered.heliumModels,
            discoveredCodexModels: discovered.codexModels,
          });
      const origEligible =
        !attemptedFamilies.includes(task.reviewerFamily) &&
        !attemptedPools.includes(origPool) &&
        (task.reviewerProvider === 'codex' || allowAntigravity) &&
        origModelResolved !== null &&
        !isAboveHighModelVariant(origModelResolved.modelId) &&
        !(this.usageManager?.isPoolConfirmedExhausted(origPool, snapshot, this.now()) ?? false);

      if (origEligible && origModelResolved) {
        const matchesOriginalModel = origModelResolved.modelId === task.reviewerModelId;
        chosen = {
          provider: task.reviewerProvider,
          family: task.reviewerFamily,
          modelId: origModelResolved.modelId,
          displayLabel: origModelResolved.displayLabel,
          effort: origModelResolved.effectiveEffort ?? requestedEffort,
          requestedEffort,
          effortMode: origModelResolved.effortMode ?? 'exact',
          isSameReviewer: matchesOriginalModel,
          effortChangedModel: !matchesOriginalModel,
        };
      } else {
        const alt = await this.resolveEligibleReviewer({
          requestedEffort,
          snapshot,
          excludedFamilies: attemptedFamilies,
          excludedPools: attemptedPools,
          allowAntigravity,
        });
        if (alt) {
          chosen = {
            provider: alt.provider,
            family: alt.family,
            modelId: alt.modelId,
            displayLabel: alt.displayLabel,
            effort: alt.effort,
            requestedEffort: alt.requestedEffort ?? requestedEffort,
            effortMode: alt.effortMode ?? 'exact',
            isSameReviewer: false,
            effortChangedModel: false,
          };
        }
      }

      if (!chosen) {
        this.enterWaitingForQuota({
          runCtx,
          pending: {
            stage: 'sol_followup',
            taskId: task.taskId,
            question,
            lastReason,
          },
          affectedAgent: task.reviewerDisplayLabel || 'Reviewer',
          reason: lastReason,
          snapshot,
          taskId: task.taskId,
          previousAttemptCount,
        });
        return;
      }

      if (previousReviewer || !chosen.isSameReviewer) {
        const switchMarkdown =
          !previousReviewer && chosen.effortChangedModel
            ? `**Reviewer follow-up updated:** Switching read-only follow-up from ${task.reviewerDisplayLabel} to **${chosen.displayLabel}** to match configured reviewer effort (\`${requestedEffort}\`).`
            : `**Quota fallback (Reviewer follow-up):** ${previousReviewer || task.reviewerDisplayLabel} unavailable (${lastReason}). Answering read-only via **${chosen.displayLabel}**.`;
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          taskId: task.taskId,
          markdown: switchMarkdown,
        });
      }

      const poolId = getReviewerPoolId(chosen.family);
      attemptedFamilies.push(chosen.family);
      attemptedPools.push(poolId);

      this.setPhase(
        'sol_followup',
        `${chosen.displayLabel} is answering your follow-up...`
      );

      const followupEffortTelemetry = getReviewerEffortTelemetryValue(chosen);
      const isFallbackFollowup = !chosen.isSameReviewer && !chosen.effortChangedModel;
      try {
        const currentReviewerPrompt = this.getPrompt('reviewer');
        const currentPromptHash = PromptStore.hash(currentReviewerPrompt);
        let replyText = '';
        if (chosen.provider === 'antigravity' && this.helium.runReview) {
          const canResume = chosen.isSameReviewer && Boolean(task.agyReviewConversationId);
          const storedHash =
            canResume && task.agyReviewConversationId
              ? this.reviewerPromptHashes.get(`antigravity:${task.agyReviewConversationId}`)
              : undefined;
          const promptChanged = !canResume || storedHash !== currentPromptHash;
          const agyPrompt = canResume
            ? buildResumedQuestion(promptChanged ? currentReviewerPrompt : undefined)
            : `${currentReviewerPrompt}\n\n---\n\n${buildFallbackQuestion()}`;
          const agyReply = await this.runMeasuredTurn({
            runCtx,
            poolId,
            provider: 'antigravity',
            role: isFallbackFollowup ? 'sol_followup_fallback' : 'sol_followup',
            stage: 'sol_followup',
            modelId: chosen.modelId,
            modelLabel: chosen.displayLabel,
            effort: followupEffortTelemetry,
            reviewerFamily: chosen.family,
            usedFallback: isFallbackFollowup,
            execute: () =>
              this.helium.runReview!<string>({
                prompt: agyPrompt,
                cwd: task.workspacePath,
                model: chosen.modelId,
                allowDocEdits: false, // Strictly read-only follow-up!
                resumeConversationId: canResume ? task.agyReviewConversationId : null,
                onProgress: (msg) => {
                  if (this.isRunActive(runCtx)) this.setActivity(`${chosen!.displayLabel}: ${msg}`);
                },
                signal: runCtx.signal,
              }),
          });
          if (!this.isRunActive(runCtx)) return;
          if (chosen.isSameReviewer) {
            task.agyReviewConversationId = agyReply.conversationId;
            if (agyReply.conversationId) {
              this.reviewerPromptHashes.set(
                `antigravity:${agyReply.conversationId}`,
                currentPromptHash
              );
            }
          }
          replyText = agyReply.rawText;
        } else {
          const hasExistingThread = chosen.isSameReviewer && Boolean(task.solThreadId);
          const storedHash =
            hasExistingThread && task.solThreadId
              ? this.reviewerPromptHashes.get(`codex:${task.solThreadId}`)
              : undefined;
          // Codex developerInstructions are fixed per thread, so start a fresh read-only thread if reviewer.md changed.
          const canResume = hasExistingThread && storedHash === currentPromptHash;
          const { solThreadId, reply } = await this.runMeasuredTurn({
            runCtx,
            poolId,
            provider: 'codex',
            role: isFallbackFollowup ? 'sol_followup_fallback' : 'sol_followup',
            stage: 'sol_followup',
            modelId: chosen.modelId,
            modelLabel: chosen.displayLabel,
            effort: followupEffortTelemetry,
            reviewerFamily: chosen.family,
            usedFallback: isFallbackFollowup,
            execute: async () => {
              const threadId = canResume
                ? task.solThreadId!
                : await this.codex.startThread({
                    model: chosen!.modelId,
                    cwd: task.workspacePath,
                    ephemeral: true,
                    sandbox: 'read-only',
                    developerInstructions: currentReviewerPrompt,
                  });
              if (!this.isRunActive(runCtx)) {
                throw new Error('Turn cancelled by user');
              }

              const turnReply = await this.codex.runTurn<string>({
                threadId,
                text: canResume ? buildResumedQuestion() : buildFallbackQuestion(),
                model: chosen!.modelId,
                effort: chosen!.effort,
                cwd: task.workspacePath,
                allowWorkspaceWrite: false, // Strictly read-only follow-up!
                onProgress: (msg) => {
                  if (this.isRunActive(runCtx)) this.setActivity(`${chosen!.displayLabel}: ${msg}`);
                },
                signal: runCtx.signal,
              });
              return { solThreadId: threadId, reply: turnReply };
            },
          });
          if (!this.isRunActive(runCtx)) return;
          if (chosen.isSameReviewer) {
            task.solThreadId = solThreadId;
            this.reviewerPromptHashes.set(`codex:${solThreadId}`, currentPromptHash);
          }
          replyText = reply.rawText;
        }

        this.usageManager?.recordPoolSuccess(poolId);

        const followupEffortLabel = formatReviewerEffortLabel(chosen);

        await this.telemetry.recordAgentTurn({
          sessionId: runCtx.sessionId,
          taskId: task.taskId,
          stage: 'sol_followup',
          provider: chosen.provider,
          modelId: chosen.modelId,
          effort: followupEffortTelemetry,
          usedFallback: isFallbackFollowup,
          outcome: 'answered',
        });
        if (!this.isRunActive(runCtx)) return;

        this.pushTimeline({
          role: 'sol',
          kind: 'message',
          model: chosen.modelId,
          reviewerLabel: chosen.displayLabel,
          effort: followupEffortLabel,
          taskId: task.taskId,
          markdown: replyText,
        });

        this.setPhase('awaiting_intervention', 'Paused: Choose next action for this task');
        return;
      } catch (err) {
        if (!this.isRunActive(runCtx)) return;
        if (isCancellationError(err)) throw err;
        if (isQuotaExhaustedError(err)) {
          previousReviewer = chosen.displayLabel;
          lastReason = err.details.reason;
          snapshot = await this.recordQuotaFailureAndRefresh(err.details);
          continue;
        }
        throw err;
      }
    }
  }

  private async executeAstraEscalationStage(
    runCtx: RunContext,
    task: ActiveTaskContext,
    noteForAstra: string,
    previousAttemptCount?: number,
    incompatiblePools?: QuotaPoolId[],
    incompatibleModels?: string[]
  ): Promise<void> {
    if (!this.isRunActive(runCtx)) return;
    const verdict = task.lastSolVerdict;
    const cfg = this.getConfig();

    const reviewEffortLine = cfg.reviewPassEnabled
      ? `[AgentBridge Reviewer Preference] Configured reviewer thinking effort is "${cfg.reviewerEffort}" (overrides sol_verification.effort; user controls this in settings).`
      : `[AgentBridge Reviewer Preference] Independent review pass is currently disabled in settings (configured reviewer thinking effort preference remains "${cfg.reviewerEffort}").`;

    const astraEscalationRef = projectContextForAstra({
      projectMemoryBlock: this.getProjectMemoryBlock(task.workspacePath),
      taskRecords: this.taskRecords,
      activeTaskId: task.taskId,
    });
    const solReportText =
      (astraEscalationRef ? `${astraEscalationRef}\n\n` : '') +
      `[AgentBridge Escalation — ${task.reviewerDisplayLabel} Rejected Helium Pass #${task.revisionCount + 1}]\n` +
      `Task: "${task.delegation.task_title}"\n` +
      `Changed files: ${task.lastGitDelta?.changedFiles.join(', ') || 'none'}\n` +
      `Headline: ${verdict?.rejection_headline || 'Issues detected'}\n` +
      `Issues:\n` +
      (verdict?.issues
        .map(
          (iss) =>
            `- [${iss.gravity}] ${iss.file}:${iss.start_line}: ${iss.why_it_matters} (Suggested: ${iss.suggested_fix})`
        )
        .join('\n') || '(none)') +
      `\n\n${reviewEffortLine}\n\n[User Steering to Astra]\n${noteForAstra}`;

    const recap = this.buildRecoveredRecap(false);
    const astraAttempt = await this.runAstraWithFailover({
      runCtx,
      stage: 'astra_escalation',
      workspacePath: task.workspacePath,
      composedInput: solReportText,
      requestedEffort: cfg.astraEffort,
      taskId: task.taskId,
      incompatiblePools,
      incompatibleModels,
      buildFallbackPrompt: () => {
        const parts: string[] = [];
        if (recap) parts.push(recap);
        parts.push(solReportText);
        return parts.join('\n\n');
      },
      onWait: (reason, snapshot, nextIncompatiblePools, nextIncompatibleModels) => {
        this.enterWaitingForQuota({
          runCtx,
          pending: {
            stage: 'astra_escalation',
            taskId: task.taskId,
            userNote: noteForAstra,
            lastReason: reason,
            incompatiblePools: nextIncompatiblePools,
            incompatibleModels: nextIncompatibleModels,
          },
          affectedAgent: 'Astra',
          reason,
          snapshot,
          taskId: task.taskId,
          previousAttemptCount,
        });
      },
    });

    if (!astraAttempt || !this.isRunActive(runCtx)) return;

    const parsed = astraAttempt.parsed;
    const cleanedEscalationResponse = this.stageMemoryProposalsFromText(
      parsed.chat_response,
      task.workspacePath,
      'astra'
    );
    if (astraAttempt.usedFallback) {
      this.pendingAstraSyncNotes.push(
        `[Escalation handled via fallback ${astraAttempt.actualModel} while Codex recovered]\n` +
          `Task: "${task.delegation.task_title}"\nUser note: ${noteForAstra}\nResponse: ${cleanedEscalationResponse.slice(0, 600)}`
      );
      this.persistCurrentSession();
    }

    const escOutcome = parsed.mode === 'chat_only' || !parsed.delegation ? 'chat_only' : 'delegated';
    await this.telemetry.recordAgentTurn({
      sessionId: runCtx.sessionId,
      taskId: task.taskId,
      stage: 'astra_escalation',
      provider: astraAttempt.usedFallback ? 'antigravity' : 'codex',
      modelId: astraAttempt.actualModel,
      effort: astraAttempt.actualEffort,
      usedFallback: astraAttempt.usedFallback,
      outcome: escOutcome,
    });
    if (!this.isRunActive(runCtx)) return;

    if (parsed.mode === 'chat_only' || !parsed.delegation) {
      const escRec = this.getTaskRecord(task.taskId);
      if (escRec) {
        appendTaskDecision(escRec, 'user', `Escalated to Astra: ${noteForAstra}`);
        appendTaskDecision(escRec, 'astra', `Advised without replan: ${cleanedEscalationResponse.slice(0, 220)}`);
        this.persistCurrentSession();
      }
      this.pushTimeline({
        role: 'astra',
        kind: 'message',
        model: astraAttempt.actualModel,
        effort: astraAttempt.actualEffort,
        routingReason: astraAttempt.throttledReason ?? undefined,
        taskId: task.taskId,
        markdown: cleanedEscalationResponse,
      });
      this.setPhase('awaiting_intervention', 'Paused: Choose next action for this task');
      return;
    }

    const revisedReviewDecision = this.computeEffectiveReviewDecision(
      parsed.delegation,
      cfg.reviewPassEnabled
    );
    task.delegation = parsed.delegation;
    task.reviewDecision = revisedReviewDecision;
    task.revisionCount += 1;
    const replanRec = this.getTaskRecord(task.taskId);
    if (replanRec) {
      replanRec.revisionCount = task.revisionCount;
      updateTaskFromPlan(replanRec, parsed.delegation, revisedReviewDecision, noteForAstra);
      this.persistCurrentSession();
    }
    this.emit('clearDiagnostics');
    await this.telemetry.updateTaskDelegation(task.taskId, parsed.delegation, cfg.reviewerEffort);
    if (!this.isRunActive(runCtx)) return;

    this.pushTimeline({
      role: 'astra',
      kind: 'plan_handoff',
      title: `Revised Plan: ${parsed.delegation.task_title}`,
      model: astraAttempt.actualModel,
      effort: revisedReviewDecision.runReview ? cfg.reviewerEffort : undefined,
      planningEffort: astraAttempt.actualEffort,
      routingReason: astraAttempt.throttledReason ?? undefined,
      taskId: task.taskId,
      reviewSkipped: !revisedReviewDecision.runReview,
      reviewSkipSource: revisedReviewDecision.skipSource ?? undefined,
      reviewSkipReason: !revisedReviewDecision.runReview ? revisedReviewDecision.reason : undefined,
      markdown:
        `${cleanedEscalationResponse}\n\n` +
        `**Updated Objective for Helium:** ${parsed.delegation.helium_instructions.objective}` +
        this.formatReviewDecisionLine(revisedReviewDecision, cfg.reviewerEffort) +
        (astraAttempt.throttledReason
          ? `\n_${astraAttempt.throttledReason}_`
          : ''),
    });

    await this.executeHeliumAndReviewCycle(
      runCtx,
      task,
      `Astra revised the implementation plan after ${task.reviewerDisplayLabel}'s review. Follow the updated objective above and ensure previous issues (${verdict?.rejection_headline || ''}) are resolved.`
    );
  }

  public async handleIntervention(
    target: InterventionTarget,
    customPrompt: string
  ): Promise<void> {
    if (!this.activeTask || this.phase !== 'awaiting_intervention') {
      throw new Error('No paused verification task is awaiting intervention.');
    }

    const task = this.activeTask;
    const verdict = task.lastSolVerdict;
    const userNote = customPrompt.trim();

    if (target === 'override') {
      this.clearQuotaWait();
      this.emit('clearDiagnostics');
      const overrideSummary =
        userNote ||
        `Accepted implementation of "${task.delegation.task_title}" (user overrode ${task.reviewerDisplayLabel}'s ${verdict?.max_gravity ?? ''} warning).`;

      await this.telemetry.finalizeTask({
        taskId: task.taskId,
        status: 'overridden',
        revisionCount: task.revisionCount,
        reviewerModel: task.reviewerModelId,
        approvedSummary: overrideSummary,
        overriddenReviewId: this.lastSolReviewId,
      });

      const overrideRec = this.getTaskRecord(task.taskId);
      if (overrideRec) {
        markTaskOverridden(overrideRec, overrideSummary);
      }

      this.pendingAstraSyncNotes.push(
        `Task "${task.delegation.task_title}" was accepted via user override over ${task.reviewerDisplayLabel} warning ("${verdict?.rejection_headline || ''}"). Changed files: ${task.lastGitDelta?.changedFiles.join(', ') || 'none'}. User note: ${overrideSummary}`
      );
      this.activeTask = null;
      this.activeTaskRecordId = null;
      this.lastSolReviewId = null;
      this.persistCurrentSession();

      this.pushTimeline({
        role: 'system',
        kind: 'status',
        taskId: task.taskId,
        markdown: `**Approved via User Override.** Warnings dismissed and logged in telemetry.${userNote ? ` Note: _${userNote}_` : ''}`,
      });

      this.setPhase('idle', '');
      this.emit('telemetryUpdated');
      return;
    }

    this.clearQuotaWait();
    const generation = ++this.runGeneration;
    const abortController = new AbortController();
    this.abortController = abortController;
    const runCtx: RunContext = {
      generation,
      sessionId: this.sessionId,
      workspacePath: task.workspacePath,
      signal: abortController.signal,
    };

    try {
      if (target === 'helium') {
        if (userNote) {
          this.pushTimeline({
            role: 'user',
            kind: 'message',
            markdown: `**[To Helium]** ${userNote}`,
          });
        }
        const cfg = this.getConfig();
        // Disabled checkbox always overrides; when enabled, fixes for rejected work must be reviewed.
        task.reviewDecision = cfg.reviewPassEnabled
          ? {
              runReview: true,
              skipSource: null,
              reason: 'Independent review required to verify fixes for previously rejected work.',
            }
          : this.computeEffectiveReviewDecision(task.delegation, false);
        task.revisionCount += 1;
        const revRec = this.getTaskRecord(task.taskId);
        if (revRec) {
          revRec.revisionCount = task.revisionCount;
          revRec.reviewDecision = { ...task.reviewDecision };
          revRec.status = 'implementing';
          if (userNote) {
            appendTaskDecision(revRec, 'user', `Steering for Helium revision #${task.revisionCount}: ${userNote}`);
          } else {
            appendTaskDecision(revRec, 'user', `Requested Helium revision #${task.revisionCount} for reviewer findings.`);
          }
          this.persistCurrentSession();
        }
        this.emit('clearDiagnostics');

        const issuesReport =
          verdict?.issues
            .map(
              (iss, i) =>
                `${i + 1}. [${iss.gravity.toUpperCase()}] ${iss.file}:${iss.start_line}-${iss.end_line} (${iss.subcategory})\n` +
                `   Problem: ${iss.why_it_matters}\n` +
                `   Suggested Fix: ${iss.suggested_fix}`
            )
            .join('\n\n') || 'Review previous changes for correctness.';

        const combinedFeedback =
          `${task.reviewerDisplayLabel} flagged the following issues during verification:\n\n${issuesReport}` +
          (userNote ? `\n\nAdditional Developer Steering from User:\n${userNote}` : '');

        await this.executeHeliumAndReviewCycle(runCtx, task, combinedFeedback);
        return;
      }

      if (target === 'sol') {
        const question =
          userNote ||
          'Explain your highest-gravity finding in more detail and whether a simpler fix works.';
        this.pushTimeline({
          role: 'user',
          kind: 'message',
          markdown: `**[To ${task.reviewerDisplayLabel}]** ${question}`,
        });
        await this.executeSolFollowupStage(runCtx, task, question);
        return;
      }

      if (target === 'astra') {
        const noteForAstra =
          userNote ||
          'Review the verifier findings below and either revise the plan for Helium or advise how we should proceed.';
        this.pushTimeline({
          role: 'user',
          kind: 'message',
          markdown: `**[To Astra]** ${noteForAstra}`,
        });
        await this.executeAstraEscalationStage(runCtx, task, noteForAstra);
      }
    } catch (err) {
      if (!this.isRunActive(runCtx)) return;
      if (this.getPhase() !== 'waiting_for_quota') {
        const msg = err instanceof Error ? err.message : String(err);
        this.pushTimeline({
          role: 'system',
          kind: 'status',
          markdown: `**Intervention stopped:** ${msg}`,
        });
        this.setPhase('awaiting_intervention', 'Paused: Choose next action for this task');
      }
    } finally {
      if (this.abortController === abortController) {
        this.abortController = null;
      }
    }
  }
}

function taskIdOrUndefined(taskId: string | null): string | undefined {
  return taskId ?? undefined;
}
