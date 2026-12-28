import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ModelQuotaUsageGroup,
  ModelQuotaUsageSummary,
  ModelWindowUsageStats,
  PoolMeasurementSnapshot,
  PoolWindowReading,
  QuotaPoolId,
  ReviewerFamily,
  UsageJournalRecord,
  UsageTurnOutcome,
  UsageTurnRole,
} from '../types.js';

export const USAGE_JOURNAL_DIR_NAME = 'usage-journal';
export const DEFAULT_MAX_RETAINED_RECORDS = 1000;
export const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_STALE_IN_FLIGHT_MS = 2 * 60 * 60 * 1000; // 2 hours
export const DEFAULT_TEMP_FILE_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_RESET_DRIFT_TOLERANCE_MS = 5_000; // 5 seconds
const FLOAT_EPSILON = 1e-9;
const RECORD_FILE_RE = /^[a-zA-Z0-9._-]+\.json$/;
const TMP_FILE_RE = /\.tmp-/;

const VALID_POOL_IDS = new Set<QuotaPoolId>([
  'codex',
  'antigravity_claude',
  'antigravity_gemini',
]);

const VALID_ROLES = new Set<UsageTurnRole>([
  'astra_planning',
  'astra_throttle',
  'astra_planning_fallback',
  'astra_escalation',
  'astra_escalation_throttle',
  'astra_escalation_fallback',
  'helium_coding',
  'helium_fallback',
  'review',
  'review_fallback',
  'sol_followup',
  'sol_followup_fallback',
]);

const VALID_OUTCOMES = new Set<UsageTurnOutcome>([
  'success',
  'provider_error',
  'quota_rejected',
  'cancelled',
  'incomplete',
]);

export const USAGE_ROLE_LABELS: Record<UsageTurnRole, string> = {
  astra_planning: 'Astra Planner',
  astra_throttle: 'Throttle Planner',
  astra_planning_fallback: 'Planner Fallback',
  astra_escalation: 'Astra Replan',
  astra_escalation_throttle: 'Throttle Replan',
  astra_escalation_fallback: 'Replan Fallback',
  helium_coding: 'Helium Coding',
  helium_fallback: 'Helium Fallback',
  review: 'Reviewer',
  review_fallback: 'Reviewer Fallback',
  sol_followup: 'Reviewer Follow-up',
  sol_followup_fallback: 'Follow-up Fallback',
};

export interface UsageJournalOptions {
  now?: () => number;
  collectorId?: string;
  maxRetainedRecords?: number;
  maxAgeMs?: number;
  staleInFlightMs?: number;
  tempFileMaxAgeMs?: number;
  resetDriftToleranceMs?: number;
}

export interface BeginUsageTurnParams {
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
  accountKey?: string | null;
  startedAtMs?: number;
}

export interface FinalizeUsageTurnParams {
  outcome: Exclude<UsageTurnOutcome, 'incomplete'>;
  endedAtMs?: number;
  providerCallStartedAtMs?: number | null;
  providerCallEndedAtMs?: number | null;
  beforeSnapshot?: PoolMeasurementSnapshot | null;
  afterSnapshot?: PoolMeasurementSnapshot | null;
}

function emptyWindowStats(): ModelWindowUsageStats {
  return {
    meanDeltaPct: null,
    sampleCount: 0,
    zeroDeltaCount: 0,
    excludedOverlap: 0,
    excludedUnknown: 0,
    excludedResetOrMismatch: 0,
    excludedIncreasing: 0,
  };
}

function roundMean(sum: number, count: number): number | null {
  if (count <= 0) return null;
  return Math.round((sum / count) * 100) / 100;
}

function isValidWindowReading(r: unknown): r is PoolWindowReading {
  if (!r || typeof r !== 'object') return false;
  const obj = r as Record<string, unknown>;
  if (typeof obj.valid !== 'boolean') return false;
  if (obj.remainingPct !== null && (typeof obj.remainingPct !== 'number' || !Number.isFinite(obj.remainingPct))) {
    return false;
  }
  if (obj.resetsAtIso !== null && typeof obj.resetsAtIso !== 'string') return false;
  if (obj.windowDurationMins !== null && (typeof obj.windowDurationMins !== 'number' || !Number.isFinite(obj.windowDurationMins))) {
    return false;
  }
  if (obj.bucketId !== null && typeof obj.bucketId !== 'string') return false;
  return true;
}

function isValidSnapshot(s: unknown): s is PoolMeasurementSnapshot {
  if (!s || typeof s !== 'object') return false;
  const obj = s as Record<string, unknown>;
  if (!VALID_POOL_IDS.has(obj.poolId as QuotaPoolId)) return false;
  if (obj.provider !== 'codex' && obj.provider !== 'antigravity') return false;
  if (typeof obj.fetchedAtMs !== 'number' || !Number.isFinite(obj.fetchedAtMs)) return false;
  if (obj.accountKey !== null && typeof obj.accountKey !== 'string') return false;
  return isValidWindowReading(obj.fiveHour) && isValidWindowReading(obj.weekly);
}

function isValidRecord(raw: unknown): raw is UsageJournalRecord {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return false;
  if (typeof obj.id !== 'string' || !obj.id) return false;
  if (typeof obj.pid !== 'number' || !Number.isFinite(obj.pid)) return false;
  if (typeof obj.collectorId !== 'string' || !obj.collectorId) return false;
  if (!VALID_POOL_IDS.has(obj.poolId as QuotaPoolId)) return false;
  if (obj.accountKey !== null && typeof obj.accountKey !== 'string') return false;
  if (obj.provider !== 'codex' && obj.provider !== 'antigravity') return false;
  if (!VALID_ROLES.has(obj.role as UsageTurnRole)) return false;
  if (typeof obj.modelId !== 'string' || !obj.modelId) return false;
  if (obj.status !== 'in_flight' && obj.status !== 'completed') return false;
  if (obj.outcome !== null && !VALID_OUTCOMES.has(obj.outcome as UsageTurnOutcome)) return false;
  if (typeof obj.startedAtMs !== 'number' || !Number.isFinite(obj.startedAtMs)) return false;
  if (obj.endedAtMs !== null && (typeof obj.endedAtMs !== 'number' || !Number.isFinite(obj.endedAtMs))) {
    return false;
  }
  if (obj.beforeSnapshot !== null && !isValidSnapshot(obj.beforeSnapshot)) return false;
  if (obj.afterSnapshot !== null && !isValidSnapshot(obj.afterSnapshot)) return false;
  return true;
}

function sanitizeMetadataRecord(r: UsageJournalRecord): UsageJournalRecord {
  return {
    version: 1,
    id: r.id,
    pid: r.pid,
    collectorId: r.collectorId,
    poolId: r.poolId,
    accountKey: r.accountKey,
    provider: r.provider,
    role: r.role,
    stage: r.stage,
    modelId: r.modelId,
    modelLabel: r.modelLabel,
    effort: r.effort,
    reviewerFamily: r.reviewerFamily,
    isThrottlePlanner: Boolean(r.isThrottlePlanner),
    usedFallback: Boolean(r.usedFallback),
    status: r.status,
    outcome: r.outcome,
    startedAtMs: r.startedAtMs,
    endedAtMs: r.endedAtMs,
    providerCallStartedAtMs: r.providerCallStartedAtMs,
    providerCallEndedAtMs: r.providerCallEndedAtMs,
    beforeSnapshot: r.beforeSnapshot
      ? {
          poolId: r.beforeSnapshot.poolId,
          provider: r.beforeSnapshot.provider,
          fetchedAtMs: r.beforeSnapshot.fetchedAtMs,
          accountKey: r.beforeSnapshot.accountKey,
          fiveHour: { ...r.beforeSnapshot.fiveHour },
          weekly: { ...r.beforeSnapshot.weekly },
        }
      : null,
    afterSnapshot: r.afterSnapshot
      ? {
          poolId: r.afterSnapshot.poolId,
          provider: r.afterSnapshot.provider,
          fetchedAtMs: r.afterSnapshot.fetchedAtMs,
          accountKey: r.afterSnapshot.accountKey,
          fiveHour: { ...r.afterSnapshot.fiveHour },
          weekly: { ...r.afterSnapshot.weekly },
        }
      : null,
  };
}

function accountsMayOverlap(a: string | null, b: string | null): boolean {
  // Conservative grouping: if either record lacks account identity, assume they may share an account.
  if (a === null || b === null) return true;
  return a === b;
}

type WindowEvalResult =
  | { status: 'valid'; deltaPct: number; isZero: boolean }
  | { status: 'unknown' }
  | { status: 'reset_or_mismatch' }
  | { status: 'increasing' };

function evaluateWindowDelta(
  record: UsageJournalRecord,
  windowKey: 'fiveHour' | 'weekly',
  resetDriftToleranceMs: number
): WindowEvalResult {
  const before = record.beforeSnapshot;
  const after = record.afterSnapshot;
  if (!before || !after) {
    return { status: 'unknown' };
  }

  // Ensure snapshots match the attempt's pool & provider and were fetched in order.
  if (
    before.poolId !== record.poolId ||
    after.poolId !== record.poolId ||
    before.provider !== record.provider ||
    after.provider !== record.provider
  ) {
    return { status: 'reset_or_mismatch' };
  }
  if (
    before.accountKey !== null &&
    after.accountKey !== null &&
    before.accountKey !== after.accountKey
  ) {
    return { status: 'reset_or_mismatch' };
  }
  if (before.fetchedAtMs > after.fetchedAtMs) {
    return { status: 'reset_or_mismatch' };
  }
  if (
    record.providerCallStartedAtMs !== null &&
    before.fetchedAtMs > record.providerCallStartedAtMs + 1
  ) {
    return { status: 'reset_or_mismatch' };
  }
  if (
    record.providerCallEndedAtMs !== null &&
    after.fetchedAtMs < record.providerCallEndedAtMs - 1
  ) {
    return { status: 'reset_or_mismatch' };
  }

  const bw = before[windowKey];
  const aw = after[windowKey];
  if (
    !bw.valid ||
    !aw.valid ||
    bw.remainingPct === null ||
    aw.remainingPct === null ||
    !Number.isFinite(bw.remainingPct) ||
    !Number.isFinite(aw.remainingPct) ||
    bw.remainingPct < 0 ||
    bw.remainingPct > 100 ||
    aw.remainingPct < 0 ||
    aw.remainingPct > 100
  ) {
    return { status: 'unknown' };
  }

  // Reject mismatched bucket IDs or window durations when reported.
  if (bw.bucketId && aw.bucketId && bw.bucketId !== aw.bucketId) {
    return { status: 'reset_or_mismatch' };
  }
  if (
    bw.windowDurationMins !== null &&
    aw.windowDurationMins !== null &&
    bw.windowDurationMins !== aw.windowDurationMins
  ) {
    return { status: 'reset_or_mismatch' };
  }

  // Reset metadata comparison.
  const bReset = bw.resetsAtIso;
  const aReset = aw.resetsAtIso;
  if ((bReset === null) !== (aReset === null)) {
    return { status: 'reset_or_mismatch' };
  }
  if (bReset !== null && aReset !== null) {
    const bResetMs = Date.parse(bReset);
    const aResetMs = Date.parse(aReset);
    if (!Number.isFinite(bResetMs) || !Number.isFinite(aResetMs)) {
      return { status: 'unknown' };
    }
    // Window reset occurred during or before the post-call reading.
    if (bResetMs <= after.fetchedAtMs) {
      return { status: 'reset_or_mismatch' };
    }
    // Reset timestamp shifted materially -> treat as reset crossing / incomparable window.
    if (Math.abs(aResetMs - bResetMs) > resetDriftToleranceMs) {
      return { status: 'reset_or_mismatch' };
    }
  }

  const delta = bw.remainingPct - aw.remainingPct;
  if (!Number.isFinite(delta)) {
    return { status: 'unknown' };
  }
  if (delta < -FLOAT_EPSILON) {
    return { status: 'increasing' };
  }
  if (Math.abs(delta) <= FLOAT_EPSILON) {
    return { status: 'valid', deltaPct: 0, isZero: true };
  }
  if (delta > 100 + FLOAT_EPSILON) {
    return { status: 'unknown' };
  }
  return { status: 'valid', deltaPct: Math.min(100, delta), isZero: false };
}

function buildGroupKey(r: UsageJournalRecord): string {
  return [
    r.role,
    r.poolId,
    r.provider,
    r.modelId,
    r.effort ?? 'unknown',
    r.reviewerFamily ?? '',
    r.isThrottlePlanner ? 'throttle' : 'primary',
    r.usedFallback ? 'fallback' : 'direct',
    r.accountKey ?? 'conservative_shared',
  ].join('|');
}

export class UsageJournal {
  private readonly journalDir: string;
  private readonly now: () => number;
  private readonly collectorId: string;
  private readonly maxRetainedRecords: number;
  private readonly maxAgeMs: number;
  private readonly staleInFlightMs: number;
  private readonly tempFileMaxAgeMs: number;
  private readonly resetDriftToleranceMs: number;
  private writesSincePrune = 0;
  private lastPruneAtMs = 0;
  private lastWriteError: string | null = null;

  constructor(storageDir: string, options?: UsageJournalOptions) {
    this.journalDir = path.join(storageDir, USAGE_JOURNAL_DIR_NAME);
    this.now = options?.now ?? (() => Date.now());
    this.collectorId = options?.collectorId ?? crypto.randomUUID();
    this.maxRetainedRecords = options?.maxRetainedRecords ?? DEFAULT_MAX_RETAINED_RECORDS;
    this.maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.staleInFlightMs = options?.staleInFlightMs ?? DEFAULT_STALE_IN_FLIGHT_MS;
    this.tempFileMaxAgeMs = options?.tempFileMaxAgeMs ?? DEFAULT_TEMP_FILE_MAX_AGE_MS;
    this.resetDriftToleranceMs = options?.resetDriftToleranceMs ?? DEFAULT_RESET_DRIFT_TOLERANCE_MS;
  }

  public getDirectory(): string {
    return this.journalDir;
  }

  public getCollectorId(): string {
    return this.collectorId;
  }

  private ensureDirectory(): void {
    fs.mkdirSync(this.journalDir, { recursive: true });
  }

  private getRecordPath(id: string): string {
    return path.join(this.journalDir, `${id}.json`);
  }

  private writeRecordAtomic(record: UsageJournalRecord): void {
    this.ensureDirectory();
    const finalPath = this.getRecordPath(record.id);
    const tmpPath = `${finalPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    const payload = JSON.stringify(sanitizeMetadataRecord(record));
    try {
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  /**
   * Publishes an in-flight observation interval sidecar BEFORE provider work
   * (including any prerequisite before-call quota snapshot read).
   * Returns null if overlap coordination is unavailable so attribution is skipped.
   */
  public beginTurn(params: BeginUsageTurnParams): UsageJournalRecord | null {
    try {
      const startedAtMs = params.startedAtMs ?? this.now();
      const id = `${startedAtMs}-${crypto.randomUUID()}`;
      const record: UsageJournalRecord = {
        version: 1,
        id,
        pid: process.pid,
        collectorId: this.collectorId,
        poolId: params.poolId,
        accountKey: params.accountKey ?? null,
        provider: params.provider,
        role: params.role,
        stage: params.stage,
        modelId: params.modelId,
        modelLabel: params.modelLabel ?? null,
        effort: params.effort ?? null,
        reviewerFamily: params.reviewerFamily ?? null,
        isThrottlePlanner: Boolean(params.isThrottlePlanner),
        usedFallback: Boolean(params.usedFallback),
        status: 'in_flight',
        outcome: null,
        startedAtMs,
        endedAtMs: null,
        providerCallStartedAtMs: null,
        providerCallEndedAtMs: null,
        beforeSnapshot: null,
        afterSnapshot: null,
      };
      this.writeRecordAtomic(record);
      this.lastWriteError = null;
      this.maybePrune(startedAtMs);
      return record;
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  /**
   * Finalizes a previously published observation record AFTER the post-call snapshot read.
   * Best-effort: never throws or disrupts orchestration.
   */
  public finalizeTurn(record: UsageJournalRecord | null, params: FinalizeUsageTurnParams): boolean {
    if (!record) return false;
    try {
      const endedAtMs = Math.max(record.startedAtMs, params.endedAtMs ?? this.now());
      const finalized: UsageJournalRecord = {
        ...record,
        status: 'completed',
        outcome: params.outcome,
        endedAtMs,
        providerCallStartedAtMs: params.providerCallStartedAtMs ?? record.providerCallStartedAtMs,
        providerCallEndedAtMs: params.providerCallEndedAtMs ?? record.providerCallEndedAtMs,
        beforeSnapshot: params.beforeSnapshot ?? record.beforeSnapshot,
        afterSnapshot: params.afterSnapshot ?? record.afterSnapshot,
      };
      this.writeRecordAtomic(finalized);
      this.lastWriteError = null;
      this.maybePrune(endedAtMs);
      return true;
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private maybePrune(nowMs: number): void {
    this.writesSincePrune += 1;
    if (this.writesSincePrune >= 25 || nowMs - this.lastPruneAtMs >= 30_000) {
      this.prune(nowMs);
    }
  }

  public prune(nowMs = this.now()): { removedRecords: number; removedTempFiles: number } {
    this.writesSincePrune = 0;
    this.lastPruneAtMs = nowMs;
    let removedRecords = 0;
    let removedTempFiles = 0;
    if (!fs.existsSync(this.journalDir)) {
      return { removedRecords, removedTempFiles };
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(this.journalDir);
    } catch {
      return { removedRecords, removedTempFiles };
    }

    const completed: Array<{ file: string; startedAtMs: number; endedAtMs: number }> = [];
    for (const file of entries) {
      const fullPath = path.join(this.journalDir, file);
      if (TMP_FILE_RE.test(file)) {
        try {
          const stat = fs.statSync(fullPath);
          if (nowMs - stat.mtimeMs > this.tempFileMaxAgeMs) {
            fs.unlinkSync(fullPath);
            removedTempFiles += 1;
          }
        } catch {
          // ignore race with another writer
        }
        continue;
      }

      if (!RECORD_FILE_RE.test(file)) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      } catch {
        continue;
      }
      if (!isValidRecord(parsed)) continue;

      if (parsed.status === 'in_flight') {
        const ageMs = nowMs - parsed.startedAtMs;
        // Never prune active in-flight records; prune only stale crashed records older than maxAgeMs.
        if (ageMs > this.staleInFlightMs && ageMs > this.maxAgeMs) {
          try {
            fs.unlinkSync(fullPath);
            removedRecords += 1;
          } catch {
            // ignore race
          }
        }
      } else {
        const endedAt = parsed.endedAtMs ?? parsed.startedAtMs;
        if (nowMs - endedAt > this.maxAgeMs) {
          try {
            fs.unlinkSync(fullPath);
            removedRecords += 1;
          } catch {
            // ignore race
          }
        } else {
          completed.push({ file, startedAtMs: parsed.startedAtMs, endedAtMs: endedAt });
        }
      }
    }

    if (completed.length > this.maxRetainedRecords) {
      completed.sort((a, b) => a.endedAtMs - b.endedAtMs || a.startedAtMs - b.startedAtMs);
      const excess = completed.length - this.maxRetainedRecords;
      for (let i = 0; i < excess; i += 1) {
        try {
          fs.unlinkSync(path.join(this.journalDir, completed[i].file));
          removedRecords += 1;
        } catch {
          // ignore race
        }
      }
    }

    return { removedRecords, removedTempFiles };
  }

  private readAllRecords(): {
    available: boolean;
    unavailableReason: string | null;
    records: UsageJournalRecord[];
    corruptCount: number;
  } {
    if (!fs.existsSync(this.journalDir)) {
      return {
        available: this.lastWriteError === null,
        unavailableReason: this.lastWriteError,
        records: [],
        corruptCount: 0,
      };
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(this.journalDir);
    } catch (err) {
      return {
        available: false,
        unavailableReason: err instanceof Error ? err.message : String(err),
        records: [],
        corruptCount: 0,
      };
    }

    const records: UsageJournalRecord[] = [];
    let corruptCount = 0;
    for (const file of entries) {
      if (TMP_FILE_RE.test(file) || !RECORD_FILE_RE.test(file)) continue;
      const fullPath = path.join(this.journalDir, file);
      try {
        const text = fs.readFileSync(fullPath, 'utf8');
        const parsed = JSON.parse(text);
        if (isValidRecord(parsed)) {
          records.push(sanitizeMetadataRecord(parsed));
        } else {
          corruptCount += 1;
        }
      } catch {
        corruptCount += 1;
      }
    }

    return {
      available: this.lastWriteError === null,
      unavailableReason: this.lastWriteError,
      records,
      corruptCount,
    };
  }

  public getMetadataRecords(limit = 200): UsageJournalRecord[] {
    const read = this.readAllRecords();
    const sorted = read.records.sort((a, b) => b.startedAtMs - a.startedAtMs);
    return sorted.slice(0, Math.max(0, limit));
  }

  public getSummary(nowMs = this.now()): ModelQuotaUsageSummary {
    const read = this.readAllRecords();
    const records = read.records;

    // Precompute effective intervals for overlap detection.
    const effectiveEnd = new Map<string, number>();
    const isStaleInFlight = new Map<string, boolean>();
    let activeInFlightCount = 0;
    let incompleteRecordCount = 0;

    for (const r of records) {
      if (r.status === 'in_flight') {
        const stale = nowMs - r.startedAtMs > this.staleInFlightMs;
        isStaleInFlight.set(r.id, stale);
        if (stale) {
          incompleteRecordCount += 1;
          effectiveEnd.set(r.id, r.startedAtMs + this.staleInFlightMs);
        } else {
          activeInFlightCount += 1;
          effectiveEnd.set(r.id, Number.POSITIVE_INFINITY);
        }
      } else {
        isStaleInFlight.set(r.id, false);
        effectiveEnd.set(r.id, Math.max(r.startedAtMs, r.endedAtMs ?? r.startedAtMs));
      }
    }

    // Group by poolId for overlap checking; exclude BOTH overlapping attempts even when the other
    // attempt failed, cancelled, had unknown quota readings, or remained unfinished/in-flight.
    const overlappingIds = new Set<string>();
    const byPool = new Map<QuotaPoolId, UsageJournalRecord[]>();
    for (const r of records) {
      const list = byPool.get(r.poolId);
      if (list) list.push(r);
      else byPool.set(r.poolId, [r]);
    }

    for (const poolRecords of byPool.values()) {
      for (let i = 0; i < poolRecords.length; i += 1) {
        const a = poolRecords[i];
        const aStart = a.startedAtMs;
        const aEnd = effectiveEnd.get(a.id) ?? aStart;
        for (let j = i + 1; j < poolRecords.length; j += 1) {
          const b = poolRecords[j];
          if (!accountsMayOverlap(a.accountKey, b.accountKey)) continue;
          const bStart = b.startedAtMs;
          const bEnd = effectiveEnd.get(b.id) ?? bStart;
          if (aStart <= bEnd && bStart <= aEnd) {
            overlappingIds.add(a.id);
            overlappingIds.add(b.id);
          }
        }
      }
    }

    interface GroupAcc {
      group: ModelQuotaUsageGroup;
      fiveHourSum: number;
      weeklySum: number;
    }

    const groupMap = new Map<string, GroupAcc>();
    let excludedOverlapTotal = 0;
    let hasUnknownAccountScope = false;

    for (const r of records) {
      if (r.accountKey === null) {
        hasUnknownAccountScope = true;
      }
      const key = buildGroupKey(r);
      let acc = groupMap.get(key);
      if (!acc) {
        acc = {
          group: {
            key,
            role: r.role,
            roleLabel: USAGE_ROLE_LABELS[r.role] ?? r.role,
            poolId: r.poolId,
            provider: r.provider,
            modelId: r.modelId,
            modelLabel: r.modelLabel,
            effort: r.effort,
            reviewerFamily: r.reviewerFamily,
            isThrottlePlanner: r.isThrottlePlanner,
            usedFallback: r.usedFallback,
            accountScope: r.accountKey === null ? 'conservative_shared' : 'known',
            totalAttempts: 0,
            successTurns: 0,
            inFlightTurns: 0,
            incompleteTurns: 0,
            providerErrorTurns: 0,
            quotaRejectedTurns: 0,
            cancelledTurns: 0,
            overlapExcludedTurns: 0,
            fiveHour: emptyWindowStats(),
            weekly: emptyWindowStats(),
          },
          fiveHourSum: 0,
          weeklySum: 0,
        };
        groupMap.set(key, acc);
      }

      const g = acc.group;
      g.totalAttempts += 1;

      if (r.status === 'in_flight') {
        if (isStaleInFlight.get(r.id)) {
          g.incompleteTurns += 1;
        } else {
          g.inFlightTurns += 1;
        }
        continue;
      }

      if (r.outcome === 'provider_error') {
        g.providerErrorTurns += 1;
        continue;
      }
      if (r.outcome === 'quota_rejected') {
        g.quotaRejectedTurns += 1;
        continue;
      }
      if (r.outcome === 'cancelled') {
        g.cancelledTurns += 1;
        continue;
      }
      if (r.outcome === 'incomplete' || r.outcome !== 'success') {
        g.incompleteTurns += 1;
        continue;
      }

      // Completed successful turn: evaluate overlap first, then each window independently.
      g.successTurns += 1;

      if (overlappingIds.has(r.id)) {
        g.overlapExcludedTurns += 1;
        g.fiveHour.excludedOverlap += 1;
        g.weekly.excludedOverlap += 1;
        excludedOverlapTotal += 1;
        continue;
      }

      const f5 = evaluateWindowDelta(r, 'fiveHour', this.resetDriftToleranceMs);
      if (f5.status === 'valid') {
        g.fiveHour.sampleCount += 1;
        acc.fiveHourSum += f5.deltaPct;
        if (f5.isZero) g.fiveHour.zeroDeltaCount += 1;
      } else if (f5.status === 'unknown') {
        g.fiveHour.excludedUnknown += 1;
      } else if (f5.status === 'reset_or_mismatch') {
        g.fiveHour.excludedResetOrMismatch += 1;
      } else if (f5.status === 'increasing') {
        g.fiveHour.excludedIncreasing += 1;
      }

      const wk = evaluateWindowDelta(r, 'weekly', this.resetDriftToleranceMs);
      if (wk.status === 'valid') {
        g.weekly.sampleCount += 1;
        acc.weeklySum += wk.deltaPct;
        if (wk.isZero) g.weekly.zeroDeltaCount += 1;
      } else if (wk.status === 'unknown') {
        g.weekly.excludedUnknown += 1;
      } else if (wk.status === 'reset_or_mismatch') {
        g.weekly.excludedResetOrMismatch += 1;
      } else if (wk.status === 'increasing') {
        g.weekly.excludedIncreasing += 1;
      }
    }

    const groups = [...groupMap.values()].map((acc) => {
      acc.group.fiveHour.meanDeltaPct = roundMean(acc.fiveHourSum, acc.group.fiveHour.sampleCount);
      acc.group.weekly.meanDeltaPct = roundMean(acc.weeklySum, acc.group.weekly.sampleCount);
      return acc.group;
    });

    groups.sort((a, b) => {
      if (a.poolId !== b.poolId) return a.poolId.localeCompare(b.poolId);
      if (b.totalAttempts !== a.totalAttempts) return b.totalAttempts - a.totalAttempts;
      if (a.roleLabel !== b.roleLabel) return a.roleLabel.localeCompare(b.roleLabel);
      return a.modelId.localeCompare(b.modelId);
    });

    return {
      available: read.available,
      unavailableReason: read.unavailableReason,
      journalPath: this.journalDir,
      totalRecords: records.length,
      activeInFlightCount,
      incompleteRecordCount,
      corruptRecordCount: read.corruptCount,
      excludedOverlapTotal,
      hasUnknownAccountScope,
      retentionMaxRecords: this.maxRetainedRecords,
      retentionMaxAgeDays: Math.round(this.maxAgeMs / (24 * 60 * 60 * 1000)),
      staleInFlightMinutes: Math.round(this.staleInFlightMs / 60_000),
      groups,
    };
  }
}
