import { EventEmitter } from 'node:events';
import type { RawAntigravityUsageGroup } from '../drivers/antigravityHelium.js';
import type {
  AstraEffort,
  AstraPlanTargetDecision,
  AstraThrottleMode,
  BlockedPoolState,
  DiscoveredModel,
  LiveQuotaSnapshot,
  PoolMeasurementSnapshot,
  PoolQuotaStatus,
  PoolWindowReading,
  QuotaExhaustionInfo,
  QuotaPoolId,
  QuotaWindowStatus,
  ReasoningEffort,
  ReviewerEffort,
  ReviewerEffortMode,
  ReviewerFamily,
  ReviewerRoutingDecision,
  ReviewerStrategy,
  UsagePolicyThresholds,
} from '../types.js';
import {
  clampAstraEffort,
  DEFAULT_ASTRA_THROTTLE_EFFORT,
  DEFAULT_ASTRA_THROTTLE_MODE,
  DEFAULT_ASTRA_THROTTLE_MODEL,
  isAboveHighEffort,
  isAboveHighModelVariant,
  normalizeAstraThrottleEffort,
  normalizeAstraThrottleMode,
  normalizeReviewerEffort,
} from '../orchestrator/schemas.js';
import { inferQuotaPoolForModel } from './quotaError.js';

export const QUOTA_BACKOFF_STEPS_MS = [
  30_000,
  60_000,
  120_000,
  300_000,
  600_000,
  900_000,
] as const;

export function computeQuotaBackoffMs(attemptCount: number): number {
  const idx = Math.max(0, Math.min(QUOTA_BACKOFF_STEPS_MS.length - 1, attemptCount - 1));
  return QUOTA_BACKOFF_STEPS_MS[idx];
}

export const DEFAULT_REVIEWER_PRIORITY_ORDER: readonly ReviewerFamily[] = [
  'sonnet',
  'neon',
  'sol',
] as const;

export function normalizeReviewerPriorityOrder(input: unknown): ReviewerFamily[] {
  const valid = new Set<ReviewerFamily>(DEFAULT_REVIEWER_PRIORITY_ORDER);
  const result: ReviewerFamily[] = [];
  const seen = new Set<ReviewerFamily>();
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item !== 'string') continue;
      const lower = item.trim().toLowerCase() as ReviewerFamily;
      if (valid.has(lower) && !seen.has(lower)) {
        seen.add(lower);
        result.push(lower);
      }
    }
  }
  for (const fallback of DEFAULT_REVIEWER_PRIORITY_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      result.push(fallback);
    }
  }
  return result;
}

export function getReviewerPoolId(family: ReviewerFamily): QuotaPoolId {
  if (family === 'sonnet') return 'antigravity_claude';
  if (family === 'neon') return 'antigravity_gemini';
  return 'codex';
}

export interface QuotaProviders {
  readCodexRateLimits: () => Promise<{
    ordinaryUsageAllowed: boolean;
    planType: string | null;
    primaryUsedPct: number;
    primaryWindowMins: number;
    primaryResetsAtUnix: number | null;
    primaryValid?: boolean;
    secondaryUsedPct: number;
    secondaryWindowMins: number;
    secondaryResetsAtUnix: number | null;
    secondaryValid?: boolean;
  }>;
  readAntigravityUsage: () => Promise<RawAntigravityUsageGroup[]>;
}

export const DEFAULT_USAGE_THRESHOLDS: UsagePolicyThresholds = {
  codexSharedReserve5hPct: 25,
  codexSharedReserveWeeklyPct: 20,
  codexPriorityMarginPct: 15,
  sonnetMin5hPct: 10,
  sonnetMinWeeklyPct: 15,
  neonMin5hForHeliumReservePct: 18,
  neonMinWeeklyPct: 20,
};

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function computeBurnRatio(
  usedPct: number,
  resetsAtIso: string | null,
  windowDurationMins: number,
  nowMs = Date.now()
): number | null {
  if (!resetsAtIso || windowDurationMins <= 0) return null;
  const resetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(resetMs)) return null;
  const minsLeft = Math.max(0, (resetMs - nowMs) / 60000);
  if (minsLeft >= windowDurationMins) return null;
  const elapsedFrac = Math.max(0.05, Math.min(1, 1 - minsLeft / windowDurationMins));
  return Math.round(((usedPct / 100) / elapsedFrac) * 100) / 100;
}

function classifyPoolHealth(
  fiveHourRem: number,
  weeklyRem: number,
  sharedAccountPriority: boolean
): PoolQuotaStatus['health'] {
  const minRem = Math.min(fiveHourRem, weeklyRem);
  if (minRem <= 3) return 'depleted';
  if (sharedAccountPriority) {
    if (minRem <= 25) return 'tight';
    if (minRem <= 50) return 'conserving';
    return 'healthy';
  }
  if (minRem <= 15) return 'tight';
  if (minRem <= 35) return 'conserving';
  return 'healthy';
}

const MODEL_EFFORT_SUFFIX_RE = /(?:^|[-_\s.])(low|medium|high)$/i;
const MODEL_EFFORT_NAME_RE = /\((low|medium|high)\)/i;
const MODEL_EFFORT_TAIL_NAME_RE = /\b(low|medium|high)\b$/i;

export function detectModelEffortTier(
  model: string | { id: string; displayName?: string }
): ReviewerEffort | null {
  const id = typeof model === 'string' ? model : model.id;
  const displayName = typeof model === 'string' ? undefined : model.displayName;
  const idMatch = id.trim().match(MODEL_EFFORT_SUFFIX_RE);
  if (idMatch) return idMatch[1].toLowerCase() as ReviewerEffort;
  if (displayName) {
    const trimmedName = displayName.trim();
    const nameMatch = trimmedName.match(MODEL_EFFORT_NAME_RE);
    if (nameMatch) return nameMatch[1].toLowerCase() as ReviewerEffort;
    const tailMatch = trimmedName.match(MODEL_EFFORT_TAIL_NAME_RE);
    if (tailMatch) return tailMatch[1].toLowerCase() as ReviewerEffort;
  }
  return null;
}

export function formatReviewerEffortLabel(decision: {
  effort: ReasoningEffort;
  requestedEffort?: ReviewerEffort;
  effortMode?: ReviewerEffortMode;
  modelId?: string;
  displayLabel?: string;
}): string {
  const req = decision.requestedEffort;
  if (decision.effortMode === 'fixed') {
    const tier = decision.modelId
      ? detectModelEffortTier({ id: decision.modelId, displayName: decision.displayLabel })
      : null;
    const base = tier ? `${tier} (fixed)` : 'fixed';
    return req && (!tier || tier !== req) ? `${base}; requested ${req}` : base;
  }
  if (decision.effortMode === 'downgraded' && req && req !== decision.effort) {
    return `${decision.effort} (requested ${req})`;
  }
  if (decision.effortMode === 'higher_only' && req && req !== decision.effort) {
    return `${decision.effort} (only available; requested ${req})`;
  }
  return decision.effort;
}

export function getReviewerEffortTelemetryValue(decision: {
  effort: ReasoningEffort;
  effortMode?: ReviewerEffortMode;
  modelId?: string;
  displayLabel?: string;
}): string {
  if (decision.effortMode === 'fixed') {
    const tier = decision.modelId
      ? detectModelEffortTier({ id: decision.modelId, displayName: decision.displayLabel })
      : null;
    return tier ?? 'fixed';
  }
  return decision.effort;
}

export function mapEffortToReviewerModel(
  family: ReviewerFamily,
  effort: ReasoningEffort,
  configuredSolModel = 'gpt-6.2-sol'
): { modelId: string; displayLabel: string; provider: 'antigravity' | 'codex' } {
  const cappedEffort = clampAstraEffort(effort);
  if (family === 'sonnet') {
    if (cappedEffort === 'low') {
      return {
        modelId: 'claude-sonnet-5-5-low',
        displayLabel: 'Claude Sonnet 5.5 (Low)',
        provider: 'antigravity',
      };
    }
    if (cappedEffort === 'medium') {
      return {
        modelId: 'claude-sonnet-5-5-medium',
        displayLabel: 'Claude Sonnet 5.5 (Medium)',
        provider: 'antigravity',
      };
    }
    return {
      modelId: 'claude-sonnet-5-5-high',
      displayLabel: 'Claude Sonnet 5.5 (High)',
      provider: 'antigravity',
    };
  }

  if (family === 'neon') {
    if (cappedEffort === 'low') {
      return {
        modelId: 'gemini-4-neon-low',
        displayLabel: 'Gemini Neon (Low)',
        provider: 'antigravity',
      };
    }
    if (cappedEffort === 'medium') {
      return {
        modelId: 'gemini-4-neon-medium',
        displayLabel: 'Gemini Neon (Medium)',
        provider: 'antigravity',
      };
    }
    return {
      modelId: 'gemini-4-neon-high',
      displayLabel: 'Gemini Neon (High)',
      provider: 'antigravity',
    };
  }

  return {
    modelId: configuredSolModel,
    displayLabel: `Codex Sol (${configuredSolModel})`,
    provider: 'codex',
  };
}

export function computeBottleneck(
  codex: PoolQuotaStatus,
  claude: PoolQuotaStatus,
  gemini: PoolQuotaStatus,
  codexPriorityMarginPct = 15
): {
  bottleneckPool: QuotaPoolId;
  bottleneckWindow: '5h' | 'weekly';
  bottleneckSummary: string;
} {
  // Lower score = tighter / more constrained bottleneck.
  // Shared Codex receives a priority penalty so AgentBridge flags Codex early to keep it higher than other pools.
  const candidates: Array<{
    poolId: QuotaPoolId;
    label: string;
    window: '5h' | 'weekly';
    rawRem: number;
    burnRatio: number | null;
    score: number;
  }> = [];

  const pushPool = (pool: PoolQuotaStatus, sharedPenalty: number) => {
    for (const w of [pool.fiveHour, pool.weekly]) {
      const burnPenalty = w.burnRatio && w.burnRatio > 1.25 ? (w.burnRatio - 1) * 12 : 0;
      candidates.push({
        poolId: pool.poolId,
        label: pool.label,
        window: w.window,
        rawRem: w.remainingPct,
        burnRatio: w.burnRatio,
        score: w.remainingPct - sharedPenalty - burnPenalty,
      });
    }
  };

  pushPool(codex, codexPriorityMarginPct);
  pushPool(gemini, 4); // Slight penalty since Helium coding depends on Gemini
  pushPool(claude, 0);

  candidates.sort((a, b) => a.score - b.score);
  const worst = candidates[0];

  const burnNote =
    worst.burnRatio && worst.burnRatio > 1.15
      ? ` • burning ${worst.burnRatio.toFixed(1)}x reset pace`
      : '';
  const sharedNote =
    worst.poolId === 'codex' ? ' (shared account — actively prioritizing conservation)' : '';

  return {
    bottleneckPool: worst.poolId,
    bottleneckWindow: worst.window,
    bottleneckSummary: `${worst.label} ${worst.window} window at ${worst.rawRem}% remaining${burnNote}${sharedNote}`,
  };
}

export class ActiveUsageManager extends EventEmitter {
  private providers: QuotaProviders;
  private latestSnapshot: LiveQuotaSnapshot | null = null;
  private lastFetchMs = 0;
  private inflight: Promise<LiveQuotaSnapshot> | null = null;
  private blockedPools = new Map<QuotaPoolId, BlockedPoolState>();
  // Tracks consecutive quota failures per pool even after a cooldown expires,
  // resetting only on explicit pool clear or confirmed successful use.
  private poolFailureCounts = new Map<QuotaPoolId, number>();
  private now: () => number;

  constructor(providers: QuotaProviders, options?: { now?: () => number }) {
    super();
    this.providers = providers;
    this.now = options?.now ?? (() => Date.now());
  }

  public getCachedSnapshot(): LiveQuotaSnapshot | null {
    return this.latestSnapshot;
  }

  public getPoolFromSnapshot(
    snapshot: LiveQuotaSnapshot | null,
    poolId: QuotaPoolId
  ): PoolQuotaStatus | null {
    if (!snapshot) return null;
    if (poolId === 'codex') return snapshot.codex;
    if (poolId === 'antigravity_claude') return snapshot.claude;
    return snapshot.gemini;
  }

  public markPoolBlocked(info: QuotaExhaustionInfo): BlockedPoolState {
    const nowMs = this.now();
    const attemptCount = (this.poolFailureCounts.get(info.poolId) ?? 0) + 1;
    this.poolFailureCounts.set(info.poolId, attemptCount);

    let blockedUntilMs: number;
    let resetsAtIso: string | null = info.resetsAtIso;

    const parsedResetMs = info.resetsAtIso ? Date.parse(info.resetsAtIso) : NaN;
    if (Number.isFinite(parsedResetMs) && parsedResetMs > nowMs) {
      blockedUntilMs = parsedResetMs;
      resetsAtIso = new Date(parsedResetMs).toISOString();
    } else if (info.retryAfterMs && info.retryAfterMs > 0) {
      blockedUntilMs = nowMs + Math.round(info.retryAfterMs);
      resetsAtIso = new Date(blockedUntilMs).toISOString();
    } else {
      blockedUntilMs = nowMs + computeQuotaBackoffMs(attemptCount);
    }

    const prevPool = this.getPoolFromSnapshot(this.latestSnapshot, info.poolId);
    // Preserve snapshot's known exhausted window reset time if it is later than the immediate error hint.
    if (prevPool && prevPool.health !== 'unknown') {
      const snapExhaustedReset = this.getLatestExhaustedWindowResetMs(prevPool, nowMs);
      if (snapExhaustedReset && snapExhaustedReset > blockedUntilMs) {
        blockedUntilMs = snapExhaustedReset;
        resetsAtIso = new Date(snapExhaustedReset).toISOString();
      }
    }

    const state: BlockedPoolState = {
      poolId: info.poolId,
      blockedAtMs: nowMs,
      blockedUntilMs,
      resetsAtIso,
      retryAfterMs: info.retryAfterMs,
      reason: info.reason,
      attemptCount,
    };
    this.blockedPools.set(info.poolId, state);
    this.emit('quotaBlocked', state);
    if (this.latestSnapshot) {
      this.emit('quotaUpdated', this.latestSnapshot);
    }
    return state;
  }

  public recordPoolSuccess(poolId: QuotaPoolId): void {
    this.poolFailureCounts.delete(poolId);
    this.blockedPools.delete(poolId);
  }

  public getPoolFailureCount(poolId: QuotaPoolId): number {
    return this.poolFailureCounts.get(poolId) ?? 0;
  }

  public clearPoolBlock(poolId: QuotaPoolId): void {
    this.blockedPools.delete(poolId);
    this.poolFailureCounts.delete(poolId);
  }

  public getPoolBlock(poolId: QuotaPoolId, nowMs = this.now()): BlockedPoolState | null {
    const block = this.blockedPools.get(poolId);
    if (!block) return null;
    if (nowMs >= block.blockedUntilMs) {
      this.blockedPools.delete(poolId);
      return null;
    }
    return block;
  }

  public getBlockedPools(nowMs = this.now()): BlockedPoolState[] {
    const active: BlockedPoolState[] = [];
    for (const poolId of [...this.blockedPools.keys()]) {
      const b = this.getPoolBlock(poolId, nowMs);
      if (b) active.push(b);
    }
    return active;
  }

  private getLatestExhaustedWindowResetMs(
    pool: PoolQuotaStatus,
    nowMs: number
  ): number | null {
    if (pool.health === 'unknown') return null;
    let latest: number | null = null;
    const consider = (w: QuotaWindowStatus) => {
      // Only use a window's reset if THAT window itself is exhausted.
      // When !pool.available and neither window shows <= 2%, the limiting window is unknown,
      // so we must NOT wait for a healthy weekly window's reset time.
      if (w.remainingPct <= 2) {
        if (w.resetsAtIso) {
          const ms = Date.parse(w.resetsAtIso);
          if (Number.isFinite(ms) && ms > nowMs && (latest === null || ms > latest)) {
            latest = ms;
          }
        }
      }
    };
    consider(pool.fiveHour);
    consider(pool.weekly);
    return latest;
  }

  public isPoolConfirmedExhausted(
    poolId: QuotaPoolId,
    snapshot: LiveQuotaSnapshot | null = this.latestSnapshot,
    nowMs = this.now()
  ): boolean {
    if (this.getPoolBlock(poolId, nowMs)) {
      return true;
    }
    const pool = this.getPoolFromSnapshot(snapshot, poolId);
    if (!pool || pool.health === 'unknown') {
      return false;
    }
    return !pool.available || pool.fiveHour.remainingPct <= 2 || pool.weekly.remainingPct <= 2;
  }

  public getPoolNextEligible(
    poolId: QuotaPoolId,
    snapshot: LiveQuotaSnapshot | null = this.latestSnapshot,
    nowMs = this.now(),
    fallbackAttemptCount = 1
  ): { nextRetryAtMs: number; resetsAtIso: string | null; reason: string } {
    const block = this.getPoolBlock(poolId, nowMs);
    const pool = this.getPoolFromSnapshot(snapshot, poolId);

    const candidateResetMs: number[] = [];
    const reasons: string[] = [];

    if (block) {
      candidateResetMs.push(block.blockedUntilMs);
      reasons.push(block.reason);
    }

    if (pool && pool.health !== 'unknown') {
      const fiveExhausted = pool.fiveHour.remainingPct <= 2;
      const weeklyExhausted = pool.weekly.remainingPct <= 2;
      if (fiveExhausted || weeklyExhausted || !pool.available) {
        const winReset = this.getLatestExhaustedWindowResetMs(pool, nowMs);
        if (winReset) {
          candidateResetMs.push(winReset);
        }
        const parts: string[] = [];
        if (fiveExhausted) parts.push(`5h at ${pool.fiveHour.remainingPct}%`);
        if (weeklyExhausted) parts.push(`weekly at ${pool.weekly.remainingPct}%`);
        if (!pool.available && parts.length === 0) parts.push('provider marked usage unavailable');
        if (parts.length > 0 && reasons.length === 0) {
          reasons.push(`${pool.label} exhausted (${parts.join(', ')})`);
        }
      }
    }

    const futureReset = candidateResetMs.length > 0 ? Math.max(...candidateResetMs) : null;
    if (futureReset && futureReset > nowMs) {
      const hasKnownProviderReset =
        Boolean(block?.resetsAtIso) ||
        Boolean(pool && this.getLatestExhaustedWindowResetMs(pool, nowMs));
      return {
        nextRetryAtMs: futureReset,
        resetsAtIso: hasKnownProviderReset ? new Date(futureReset).toISOString() : null,
        reason: reasons[0] || `${poolId} quota exhausted`,
      };
    }

    const effectiveAttempt = Math.max(
      fallbackAttemptCount,
      this.poolFailureCounts.get(poolId) ?? 0,
      1
    );
    const backoffMs = computeQuotaBackoffMs(effectiveAttempt);
    return {
      nextRetryAtMs: nowMs + backoffMs,
      resetsAtIso: null,
      reason: reasons[0] || `${poolId} quota exhausted (reset time unknown)`,
    };
  }

  public async getQuotaSnapshot(forceRefresh = false): Promise<LiveQuotaSnapshot> {
    const now = this.now();
    if (!forceRefresh && this.latestSnapshot && now - this.lastFetchMs < 25000) {
      return this.latestSnapshot;
    }
    if (this.inflight) {
      return this.inflight;
    }

    const fetchStartedMs = now;
    this.inflight = this.fetchFreshSnapshot();
    try {
      const snap = await this.inflight;
      const doneMs = this.now();
      this.reconcileBlocksWithSnapshot(snap, fetchStartedMs, doneMs);
      this.latestSnapshot = snap;
      this.lastFetchMs = doneMs;
      this.emit('quotaUpdated', snap);
      return snap;
    } finally {
      this.inflight = null;
    }
  }

  /**
   * Performs a direct, uncached, non-coalesced quota reading for a single pool.
   * Never reuses cached snapshots or joins an in-flight getQuotaSnapshot() call,
   * never synthesizes fallback percentages (50%/100%), and bounds latency by timeoutMs and signal.
   */
  public async readFreshPoolMeasurement(
    poolId: QuotaPoolId,
    options?: { timeoutMs?: number; signal?: AbortSignal; accountKey?: string | null }
  ): Promise<PoolMeasurementSnapshot | null> {
    if (options?.signal?.aborted) return null;
    const timeoutMs = Math.max(50, options?.timeoutMs ?? 4000);
    const accountKey = options?.accountKey ?? null;

    const withBounds = <T>(promise: Promise<T>): Promise<T | null> => {
      // Prevent unhandled rejection if the underlying provider rejects after timeout/abort.
      promise.catch(() => {});
      return new Promise<T | null>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const onAbort = () => finish(null);
        const finish = (val: T | null) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          if (options?.signal) {
            options.signal.removeEventListener('abort', onAbort);
          }
          resolve(val);
        };

        if (options?.signal) {
          if (options.signal.aborted) {
            finish(null);
            return;
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }

        timer = setTimeout(() => finish(null), timeoutMs);
        promise.then(
          (value) => finish(value),
          () => finish(null)
        );
      });
    };

    const invalidReading = (error: string, bucketId: string | null = null): PoolWindowReading => ({
      valid: false,
      remainingPct: null,
      resetsAtIso: null,
      windowDurationMins: null,
      bucketId,
      error,
    });

    if (poolId === 'codex') {
      const rl = await withBounds(this.providers.readCodexRateLimits());
      const fetchedAtMs = this.now();
      if (!rl || typeof rl !== 'object') return null;

      const parseCodexWindow = (
        usedPct: unknown,
        windowMins: unknown,
        resetsAtUnix: unknown,
        explicitValid: boolean | undefined,
        expectedBucketId: string
      ): PoolWindowReading => {
        if (explicitValid === false) {
          return invalidReading('Provider did not report a valid window reading', expectedBucketId);
        }
        if (typeof usedPct !== 'number' || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) {
          return invalidReading('Invalid or missing usedPercent', expectedBucketId);
        }
        if (typeof windowMins !== 'number' || !Number.isFinite(windowMins) || windowMins <= 0) {
          return invalidReading('Invalid or missing windowDurationMins', expectedBucketId);
        }
        let resetsAtIso: string | null = null;
        if (resetsAtUnix !== null && resetsAtUnix !== undefined) {
          if (typeof resetsAtUnix !== 'number' || !Number.isFinite(resetsAtUnix) || resetsAtUnix <= 0) {
            return invalidReading('Invalid reset timestamp', expectedBucketId);
          }
          resetsAtIso = new Date(resetsAtUnix * 1000).toISOString();
        }
        return {
          valid: true,
          remainingPct: 100 - usedPct,
          resetsAtIso,
          windowDurationMins: windowMins,
          bucketId: expectedBucketId,
        };
      };

      return {
        poolId: 'codex',
        provider: 'codex',
        fetchedAtMs,
        accountKey,
        fiveHour: parseCodexWindow(
          rl.primaryUsedPct,
          rl.primaryWindowMins,
          rl.primaryResetsAtUnix,
          rl.primaryValid,
          'codex-primary'
        ),
        weekly: parseCodexWindow(
          rl.secondaryUsedPct,
          rl.secondaryWindowMins,
          rl.secondaryResetsAtUnix,
          rl.secondaryValid,
          'codex-secondary'
        ),
      };
    }

    const groups = await withBounds(this.providers.readAntigravityUsage());
    const fetchedAtMs = this.now();
    if (!Array.isArray(groups)) return null;

    const group =
      poolId === 'antigravity_claude'
        ? groups.find((g) => /claude/i.test(g.name) || (Array.isArray(g.buckets) && g.buckets.some((b) => b.id.startsWith('3p-'))))
        : groups.find((g) => /gemini/i.test(g.name) || (Array.isArray(g.buckets) && g.buckets.some((b) => b.id.startsWith('gemini-'))));

    if (!group || !Array.isArray(group.buckets) || group.buckets.length === 0) {
      return {
        poolId,
        provider: 'antigravity',
        fetchedAtMs,
        accountKey,
        fiveHour: invalidReading('Usage group not reported by Antigravity'),
        weekly: invalidReading('Usage group not reported by Antigravity'),
      };
    }

    const parseAgyBucket = (windowType: '5h' | 'weekly', defaultMins: number): PoolWindowReading => {
      const bucket = group.buckets.find((b) => b.window === windowType || b.id.endsWith(windowType));
      if (!bucket) {
        return invalidReading(`Missing ${windowType} bucket`);
      }
      if (
        typeof bucket.remaining_fraction !== 'number' ||
        !Number.isFinite(bucket.remaining_fraction) ||
        bucket.remaining_fraction < 0 ||
        bucket.remaining_fraction > 1
      ) {
        return invalidReading(`Invalid remaining_fraction for ${windowType}`, bucket.id || null);
      }
      let resetsAtIso: string | null = null;
      if (bucket.reset_time !== undefined && bucket.reset_time !== null && String(bucket.reset_time).trim() !== '') {
        const parsedMs = Date.parse(String(bucket.reset_time));
        if (!Number.isFinite(parsedMs)) {
          return invalidReading(`Invalid reset_time for ${windowType}`, bucket.id || null);
        }
        resetsAtIso = new Date(parsedMs).toISOString();
      }
      return {
        valid: true,
        remainingPct: bucket.remaining_fraction * 100,
        resetsAtIso,
        windowDurationMins: defaultMins,
        bucketId: bucket.id || null,
      };
    };

    return {
      poolId,
      provider: 'antigravity',
      fetchedAtMs,
      accountKey,
      fiveHour: parseAgyBucket('5h', 300),
      weekly: parseAgyBucket('weekly', 10080),
    };
  }

  private reconcileBlocksWithSnapshot(
    snap: LiveQuotaSnapshot,
    fetchStartedMs: number,
    nowMs: number
  ): void {
    for (const [poolId, block] of [...this.blockedPools.entries()]) {
      // Expired blocks are automatically cleared.
      if (nowMs >= block.blockedUntilMs) {
        this.blockedPools.delete(poolId);
        continue;
      }
      // Do NOT clear a block based on a stale snapshot started before the block happened.
      if (fetchStartedMs < block.blockedAtMs) {
        continue;
      }
      const pool = this.getPoolFromSnapshot(snap, poolId);
      if (!pool || pool.health === 'unknown') continue;

      // If snapshot confirms pool is still exhausted with a later reset time, extend the block.
      const snapResetMs = this.getLatestExhaustedWindowResetMs(pool, nowMs);
      if (snapResetMs && snapResetMs > block.blockedUntilMs) {
        this.blockedPools.set(poolId, {
          ...block,
          blockedUntilMs: snapResetMs,
          resetsAtIso: new Date(snapResetMs).toISOString(),
        });
      }
    }
  }

  private async fetchFreshSnapshot(): Promise<LiveQuotaSnapshot> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const [codexRes, agyRes] = await Promise.allSettled([
      this.providers.readCodexRateLimits(),
      this.providers.readAntigravityUsage(),
    ]);

    // 1. Build Codex Pool
    let codexPool: PoolQuotaStatus;
    if (codexRes.status === 'fulfilled') {
      const rl = codexRes.value;
      const fiveRem = clampPct(100 - rl.primaryUsedPct);
      const weekRem = clampPct(100 - rl.secondaryUsedPct);
      const fiveReset = rl.primaryResetsAtUnix
        ? new Date(rl.primaryResetsAtUnix * 1000).toISOString()
        : null;
      const weekReset = rl.secondaryResetsAtUnix
        ? new Date(rl.secondaryResetsAtUnix * 1000).toISOString()
        : null;

      const fiveHour: QuotaWindowStatus = {
        window: '5h',
        remainingPct: fiveRem,
        usedPct: clampPct(rl.primaryUsedPct),
        resetsAtIso: fiveReset,
        windowDurationMins: rl.primaryWindowMins || 300,
        burnRatio: computeBurnRatio(rl.primaryUsedPct, fiveReset, rl.primaryWindowMins || 300, nowMs),
      };
      const weekly: QuotaWindowStatus = {
        window: 'weekly',
        remainingPct: weekRem,
        usedPct: clampPct(rl.secondaryUsedPct),
        resetsAtIso: weekReset,
        windowDurationMins: rl.secondaryWindowMins || 10080,
        burnRatio: computeBurnRatio(
          rl.secondaryUsedPct,
          weekReset,
          rl.secondaryWindowMins || 10080,
          nowMs
        ),
      };

      codexPool = {
        poolId: 'codex',
        label: 'Codex (Shared Account)',
        sharedAccountPriority: true,
        modelsCovered: 'GPT-6.3-Astra, GPT-6.2-Sol',
        fiveHour,
        weekly,
        effectiveHeadroomPct: Math.min(fiveRem, weekRem),
        health: !rl.ordinaryUsageAllowed
          ? 'depleted'
          : classifyPoolHealth(fiveRem, weekRem, true),
        available: rl.ordinaryUsageAllowed,
        lastUpdatedIso: nowIso,
      };
    } else {
      codexPool = this.buildFallbackPool(
        'codex',
        'Codex (Shared Account)',
        true,
        'GPT-6.3-Astra, GPT-6.2-Sol',
        nowIso,
        String(codexRes.reason)
      );
    }

    // 2. Build Antigravity Claude (Sonnet) & Gemini (Helium + Neon) Pools
    let claudePool: PoolQuotaStatus;
    let geminiPool: PoolQuotaStatus;

    if (agyRes.status === 'fulfilled') {
      const groups = agyRes.value;
      const claudeGroup = groups.find(
        (g) => /claude/i.test(g.name) || g.buckets.some((b) => b.id.startsWith('3p-'))
      );
      const geminiGroup = groups.find(
        (g) => /gemini/i.test(g.name) || g.buckets.some((b) => b.id.startsWith('gemini-'))
      );

      claudePool = this.parseAgyGroup(
        'antigravity_claude',
        'Antigravity Claude (Sonnet)',
        'Claude Sonnet 5.5, Claude Opus 5.5',
        claudeGroup,
        nowIso,
        nowMs
      );
      geminiPool = this.parseAgyGroup(
        'antigravity_gemini',
        'Antigravity Gemini (Helium & Neon)',
        'Gemini Helium, Gemini Neon, Gemini Carbon',
        geminiGroup,
        nowIso,
        nowMs
      );
    } else {
      const errStr = String(agyRes.reason);
      claudePool = this.buildFallbackPool(
        'antigravity_claude',
        'Antigravity Claude (Sonnet)',
        false,
        'Claude Sonnet 5.5',
        nowIso,
        errStr
      );
      geminiPool = this.buildFallbackPool(
        'antigravity_gemini',
        'Antigravity Gemini (Helium & Neon)',
        false,
        'Gemini Helium, Gemini Neon',
        nowIso,
        errStr
      );
    }

    const bn = computeBottleneck(codexPool, claudePool, geminiPool);

    return {
      fetchedAtIso: nowIso,
      codex: codexPool,
      claude: claudePool,
      gemini: geminiPool,
      ...bn,
    };
  }

  private parseAgyGroup(
    poolId: QuotaPoolId,
    label: string,
    modelsCovered: string,
    group: RawAntigravityUsageGroup | undefined,
    nowIso: string,
    nowMs: number
  ): PoolQuotaStatus {
    if (!group || !Array.isArray(group.buckets) || group.buckets.length === 0) {
      return this.buildFallbackPool(
        poolId,
        label,
        false,
        modelsCovered,
        nowIso,
        'Usage group not reported by Antigravity'
      );
    }

    const b5 = group.buckets.find((b) => b.window === '5h' || b.id.endsWith('5h'));
    const bw = group.buckets.find((b) => b.window === 'weekly' || b.id.endsWith('weekly'));

    const fiveRem = clampPct((b5?.remaining_fraction ?? 1) * 100);
    const weekRem = clampPct((bw?.remaining_fraction ?? 1) * 100);
    const fiveUsed = clampPct(100 - fiveRem);
    const weekUsed = clampPct(100 - weekRem);
    const fiveReset = b5?.reset_time || null;
    const weekReset = bw?.reset_time || null;

    return {
      poolId,
      label,
      sharedAccountPriority: false,
      modelsCovered,
      fiveHour: {
        window: '5h',
        remainingPct: fiveRem,
        usedPct: fiveUsed,
        resetsAtIso: fiveReset,
        windowDurationMins: 300,
        burnRatio: computeBurnRatio(fiveUsed, fiveReset, 300, nowMs),
      },
      weekly: {
        window: 'weekly',
        remainingPct: weekRem,
        usedPct: weekUsed,
        resetsAtIso: weekReset,
        windowDurationMins: 10080,
        burnRatio: computeBurnRatio(weekUsed, weekReset, 10080, nowMs),
      },
      effectiveHeadroomPct: Math.min(fiveRem, weekRem),
      health: classifyPoolHealth(fiveRem, weekRem, false),
      available: true,
      lastUpdatedIso: nowIso,
    };
  }

  private buildFallbackPool(
    poolId: QuotaPoolId,
    label: string,
    sharedAccountPriority: boolean,
    modelsCovered: string,
    nowIso: string,
    error: string
  ): PoolQuotaStatus {
    return {
      poolId,
      label,
      sharedAccountPriority,
      modelsCovered,
      fiveHour: {
        window: '5h',
        remainingPct: 50,
        usedPct: 50,
        resetsAtIso: null,
        windowDurationMins: 300,
        burnRatio: null,
      },
      weekly: {
        window: 'weekly',
        remainingPct: 50,
        usedPct: 50,
        resetsAtIso: null,
        windowDurationMins: 10080,
        burnRatio: null,
      },
      effectiveHeadroomPct: 50,
      health: 'unknown',
      available: true,
      lastUpdatedIso: nowIso,
      error,
    };
  }

  public resolveReviewerModelForFamily(params: {
    family: ReviewerFamily;
    effort: ReasoningEffort;
    configuredSolModel: string;
    discoveredAntigravityModels?: DiscoveredModel[];
    discoveredCodexModels?: DiscoveredModel[];
    requireVerifiedCatalog?: boolean;
  }): {
    modelId: string;
    displayLabel: string;
    provider: 'antigravity' | 'codex';
    effectiveEffort?: ReasoningEffort;
    effortMode?: ReviewerEffortMode;
    effortNote?: string;
  } | null {
    const {
      family,
      effort,
      configuredSolModel,
      discoveredAntigravityModels,
      discoveredCodexModels,
      requireVerifiedCatalog,
    } = params;
    const cappedEffort = normalizeReviewerEffort(effort);
    const mapped = mapEffortToReviewerModel(family, cappedEffort, configuredSolModel);
    const lowerPref: Record<ReviewerEffort, ReviewerEffort[]> = {
      low: [],
      medium: ['low'],
      high: ['medium', 'low'],
    };
    const higherPref: Record<ReviewerEffort, ReviewerEffort[]> = {
      low: ['medium', 'high'],
      medium: ['high'],
      high: [],
    };

    if (family === 'sol') {
      if (isAboveHighModelVariant(configuredSolModel)) {
        return null;
      }
      const codexEntry = (discoveredCodexModels || []).find(
        (m) => m.provider === 'codex' && m.id === configuredSolModel
      );
      if (codexEntry && Array.isArray(codexEntry.efforts) && codexEntry.efforts.length > 0) {
        const supported = codexEntry.efforts
          .map((e) => e.trim().toLowerCase())
          .filter((e): e is ReviewerEffort => e === 'low' || e === 'medium' || e === 'high');
        if (supported.length === 0) {
          return null;
        }
        const uniqueSupported = [...new Set(supported)];
        const isFixed = uniqueSupported.length === 1;
        const displayLabel = codexEntry.displayName
          ? `Codex Sol (${codexEntry.displayName})`
          : mapped.displayLabel;
        if (uniqueSupported.includes(cappedEffort)) {
          return {
            ...mapped,
            displayLabel,
            effectiveEffort: cappedEffort,
            effortMode: isFixed ? 'fixed' : 'exact',
          };
        }
        for (const lower of lowerPref[cappedEffort]) {
          if (uniqueSupported.includes(lower)) {
            return {
              ...mapped,
              displayLabel,
              effectiveEffort: lower,
              effortMode: isFixed ? 'fixed' : 'downgraded',
              effortNote: isFixed
                ? `${configuredSolModel} has fixed effort (${lower}; requested ${cappedEffort}).`
                : `${configuredSolModel} lacks ${cappedEffort}; used lower tier ${lower}.`,
            };
          }
        }
        for (const higher of higherPref[cappedEffort]) {
          if (uniqueSupported.includes(higher)) {
            return {
              ...mapped,
              displayLabel,
              effectiveEffort: higher,
              effortMode: isFixed ? 'fixed' : 'higher_only',
              effortNote: isFixed
                ? `${configuredSolModel} has fixed effort (${higher}; requested ${cappedEffort}).`
                : `${configuredSolModel} only supports ${higher} (requested ${cappedEffort}).`,
            };
          }
        }
      }
      return {
        ...mapped,
        effectiveEffort: cappedEffort,
        effortMode: 'exact',
      };
    }

    const rawAgyCatalog = (discoveredAntigravityModels || []).filter(
      (m) => m.provider === 'antigravity'
    );
    // When no verified catalog exists: reject during strict recovery dispatch,
    // or preserve legacy default for callers without catalog enforcement.
    if (rawAgyCatalog.length === 0) {
      return requireVerifiedCatalog
        ? null
        : { ...mapped, effectiveEffort: cappedEffort, effortMode: 'exact' };
    }

    // Exclude above-high variants BEFORE exact match and fallback ranking.
    const agyCatalog = rawAgyCatalog.filter((m) => !isAboveHighModelVariant(m));
    if (agyCatalog.length === 0) {
      return null;
    }

    const familyRe = family === 'sonnet' ? /sonnet/i : /neon/i;
    const familyModels = agyCatalog.filter((m) => familyRe.test(m.id));
    if (familyModels.length === 0) {
      return null;
    }

    // 1. Prefer any verified model matching the requested tier over hardcoded model IDs (e.g. Neon High).
    const exactTierMatches = familyModels.filter((m) => detectModelEffortTier(m) === cappedEffort);
    if (exactTierMatches.length > 0) {
      const chosen = exactTierMatches.find((m) => m.id === mapped.modelId) ?? exactTierMatches[0];
      return {
        modelId: chosen.id,
        displayLabel: chosen.displayName || mapped.displayLabel,
        provider: 'antigravity',
        effectiveEffort: cappedEffort,
        effortMode: 'exact',
      };
    }

    // 2. Never silently escalate: prefer lower tiers first when the requested tier is missing.
    for (const lowerTier of lowerPref[cappedEffort]) {
      const found = familyModels.find((m) => detectModelEffortTier(m) === lowerTier);
      if (found) {
        return {
          modelId: found.id,
          displayLabel: found.displayName || found.id,
          provider: 'antigravity',
          effectiveEffort: lowerTier,
          effortMode: 'downgraded',
          effortNote: `Requested ${cappedEffort} unavailable in catalog; used lower tier ${lowerTier} (${found.id}).`,
        };
      }
    }

    // 3. Next prefer untagged / fixed-effort variants over escalating to a higher tier.
    const untagged = familyModels.find((m) => detectModelEffortTier(m) === null);
    if (untagged) {
      const singleEffort =
        untagged.efforts && untagged.efforts.length === 1 && !isAboveHighEffort(untagged.efforts[0])
          ? normalizeReviewerEffort(untagged.efforts[0])
          : null;
      return {
        modelId: untagged.id,
        displayLabel: untagged.displayName || untagged.id,
        provider: 'antigravity',
        effectiveEffort: singleEffort ?? cappedEffort,
        effortMode: 'fixed',
        effortNote: singleEffort
          ? `${untagged.displayName || untagged.id} has fixed effort (${singleEffort}; requested ${cappedEffort}).`
          : `${untagged.displayName || untagged.id} has fixed/unspecified effort (requested ${cappedEffort}).`,
      };
    }

    // 4. Last resort: only higher non-above-high variants exist in this family. Report honestly.
    for (const higherTier of higherPref[cappedEffort]) {
      const found = familyModels.find((m) => detectModelEffortTier(m) === higherTier);
      if (found) {
        return {
          modelId: found.id,
          displayLabel: found.displayName || found.id,
          provider: 'antigravity',
          effectiveEffort: higherTier,
          effortMode: 'higher_only',
          effortNote: `Requested ${cappedEffort} unavailable in catalog (no lower/fixed variant); using ${higherTier} (${found.id}).`,
        };
      }
    }

    return null;
  }

  public selectEligibleReviewerFromSnapshot(params: {
    snapshot: LiveQuotaSnapshot;
    requestedEffort: ReasoningEffort;
    strategy: ReviewerStrategy;
    reviewerPriorityOrder?: ReviewerFamily[];
    configuredSolModel: string;
    thresholds?: Partial<UsagePolicyThresholds>;
    excludedFamilies?: ReviewerFamily[];
    excludedPools?: QuotaPoolId[];
    discoveredAntigravityModels?: DiscoveredModel[];
    discoveredCodexModels?: DiscoveredModel[];
    requireVerifiedCatalog?: boolean;
    nowMs?: number;
  }): ReviewerRoutingDecision | null {
    const t: UsagePolicyThresholds = {
      ...DEFAULT_USAGE_THRESHOLDS,
      ...(params.thresholds || {}),
    };
    const {
      snapshot,
      strategy,
      configuredSolModel,
      discoveredAntigravityModels,
      discoveredCodexModels,
      requireVerifiedCatalog,
    } = params;
    const priorityOrder = normalizeReviewerPriorityOrder(params.reviewerPriorityOrder);
    const orderLabel = priorityOrder.join(' -> ');
    const nowMs = params.nowMs ?? this.now();
    const excludedFamilies = new Set<ReviewerFamily>(params.excludedFamilies || []);
    const excludedPools = new Set<QuotaPoolId>(params.excludedPools || []);
    const requestedEffort: ReviewerEffort = normalizeReviewerEffort(params.requestedEffort);

    const q = {
      codex5h: snapshot.codex.fiveHour.remainingPct,
      codexWeekly: snapshot.codex.weekly.remainingPct,
      claude5h: snapshot.claude.fiveHour.remainingPct,
      claudeWeekly: snapshot.claude.weekly.remainingPct,
      gemini5h: snapshot.gemini.fiveHour.remainingPct,
      geminiWeekly: snapshot.gemini.weekly.remainingPct,
    };

    const getFamilyQuotaText = (family: ReviewerFamily): string => {
      if (family === 'sonnet') return `5h: ${q.claude5h}%, wk: ${q.claudeWeekly}%`;
      if (family === 'neon') return `5h: ${q.gemini5h}%, wk: ${q.geminiWeekly}%`;
      return `5h: ${q.codex5h}%, wk: ${q.codexWeekly}%`;
    };

    const getFamilyLabel = (family: ReviewerFamily): string => {
      if (family === 'sonnet') return 'Sonnet';
      if (family === 'neon') return 'Neon';
      return 'Sol';
    };

    const getIneligibleReason = (family: ReviewerFamily): string | null => {
      if (excludedFamilies.has(family)) return `${getFamilyLabel(family)} excluded`;
      const poolId = getReviewerPoolId(family);
      if (excludedPools.has(poolId)) return `${getFamilyLabel(family)} pool excluded`;
      if (this.isPoolConfirmedExhausted(poolId, snapshot, nowMs)) {
        return `${getFamilyLabel(family)} pool exhausted/blocked`;
      }
      const resolvedModel = this.resolveReviewerModelForFamily({
        family,
        effort: requestedEffort,
        configuredSolModel,
        discoveredAntigravityModels,
        discoveredCodexModels,
        requireVerifiedCatalog,
      });
      if (!resolvedModel) return `${getFamilyLabel(family)} has no verified compatible model`;
      return null;
    };

    const isEligible = (family: ReviewerFamily): boolean => getIneligibleReason(family) === null;

    const getReserveSkipReason = (family: ReviewerFamily): string | null => {
      if (family === 'sonnet') {
        if (q.claude5h <= t.sonnetMin5hPct) {
          return `Sonnet 5h low (${q.claude5h}% <= ${t.sonnetMin5hPct}%)`;
        }
        if (q.claudeWeekly <= t.sonnetMinWeeklyPct) {
          return `Sonnet weekly conserved (${q.claudeWeekly}% <= ${t.sonnetMinWeeklyPct}%)`;
        }
        return null;
      }
      if (family === 'neon') {
        if (q.gemini5h <= t.neonMin5hForHeliumReservePct) {
          return `Gemini 5h reserved for Helium (${q.gemini5h}% <= ${t.neonMin5hForHeliumReservePct}%)`;
        }
        if (q.geminiWeekly <= t.neonMinWeeklyPct) {
          return `Gemini weekly conserved (${q.geminiWeekly}% <= ${t.neonMinWeeklyPct}%)`;
        }
        return null;
      }
      if (q.codex5h <= t.codexSharedReserve5hPct) {
        return `Codex 5h at shared reserve (${q.codex5h}% <= ${t.codexSharedReserve5hPct}%)`;
      }
      if (q.codexWeekly <= t.codexSharedReserveWeeklyPct) {
        return `Codex weekly at shared reserve (${q.codexWeekly}% <= ${t.codexSharedReserveWeeklyPct}%)`;
      }
      return null;
    };

    const isAboveCriticalFloor = (family: ReviewerFamily): boolean => {
      if (family === 'sonnet') return q.claude5h > 3 && q.claudeWeekly > 3;
      if (family === 'neon') return q.gemini5h > 8 && q.geminiWeekly > 5;
      return q.codex5h > 4 && q.codexWeekly > 4;
    };

    const makeDecision = (
      family: ReviewerFamily,
      finalEffort: ReasoningEffort,
      reason: string,
      quotaThrottleNote?: string
    ): ReviewerRoutingDecision => {
      const mapped =
        this.resolveReviewerModelForFamily({
          family,
          effort: finalEffort,
          configuredSolModel,
          discoveredAntigravityModels,
          discoveredCodexModels,
          requireVerifiedCatalog,
        }) ?? {
          ...mapEffortToReviewerModel(family, finalEffort, configuredSolModel),
          effectiveEffort: finalEffort,
          effortMode: 'exact' as const,
        };
      const effectiveEffort = mapped.effectiveEffort ?? finalEffort;
      let effortMode: ReviewerEffortMode = mapped.effortMode ?? 'exact';
      const notes: string[] = [];
      if (quotaThrottleNote) {
        notes.push(quotaThrottleNote);
        if (effortMode === 'exact' && effectiveEffort !== requestedEffort) {
          effortMode = 'downgraded';
        }
      }
      if (mapped.effortNote) {
        notes.push(mapped.effortNote);
      }
      const effortNote = notes.length > 0 ? notes.join(' ') : undefined;
      const fullReason = mapped.effortNote ? `${reason} (${mapped.effortNote})` : reason;
      return {
        strategy,
        family,
        provider: mapped.provider,
        modelId: mapped.modelId,
        displayLabel: mapped.displayLabel,
        effort: effectiveEffort,
        requestedEffort,
        effortMode,
        effortNote,
        reason: fullReason,
        bottleneckPool: snapshot.bottleneckPool,
        quotaAtDecision: q,
      };
    };

    const getSolThrottle = (
      family: ReviewerFamily
    ): { effort: ReviewerEffort; reasonSuffix: string; note?: string } => {
      if (
        family === 'sol' &&
        (q.codex5h <= t.codexSharedReserve5hPct ||
          q.codexWeekly <= t.codexSharedReserveWeeklyPct) &&
        requestedEffort === 'high'
      ) {
        return {
          effort: 'medium',
          reasonSuffix: ' (effort throttled high -> medium due to shared Codex reserve)',
          note: 'Effort throttled high -> medium due to shared Codex reserve.',
        };
      }
      return { effort: requestedEffort, reasonSuffix: '' };
    };

    // Explicit user override strategy (unless exhausted/blocked/excluded/unverified)
    if (strategy !== 'auto') {
      if (isEligible(strategy)) {
        return makeDecision(
          strategy,
          requestedEffort,
          `Pinned to ${getFamilyLabel(strategy)} (${getFamilyQuotaText(strategy)}). Fallback order: ${orderLabel}.`
        );
      }
      // Pinned choice is unavailable -> fail over across eligible families in configured priority order
      const spillover = this.selectEligibleReviewerFromSnapshot({
        ...params,
        strategy: 'auto',
        reviewerPriorityOrder: priorityOrder,
      });
      if (!spillover) return null;
      return {
        ...spillover,
        strategy,
        reason: `Pinned ${getFamilyLabel(strategy)} unavailable; failed over (${orderLabel}) -> ${spillover.reason}`,
      };
    }

    // AUTO SELECTION STRICTLY IN CONFIGURED PRIORITY ORDER
    // Tier 1: first eligible family above its configured reserve/conservation floor.
    const skippedTier1: string[] = [];
    for (const family of priorityOrder) {
      const ineligible = getIneligibleReason(family);
      if (ineligible) {
        skippedTier1.push(ineligible);
        continue;
      }
      const reserveSkip = getReserveSkipReason(family);
      if (reserveSkip) {
        skippedTier1.push(reserveSkip);
        continue;
      }
      const skipNote = skippedTier1.length > 0 ? `Skipped ${skippedTier1.join('; ')}; ` : '';
      return makeDecision(
        family,
        requestedEffort,
        `Auto (${orderLabel}) -> ${getFamilyLabel(family)}: ${skipNote}above reserve floor (${getFamilyQuotaText(family)}).`
      );
    }

    // Tier 2: conservation mode — first eligible family still above its critical floor in configured order.
    for (const family of priorityOrder) {
      if (!isEligible(family) || !isAboveCriticalFloor(family)) continue;
      const throttle = getSolThrottle(family);
      return makeDecision(
        family,
        throttle.effort,
        `Conservation mode (${orderLabel}) -> ${getFamilyLabel(family)} (${getFamilyQuotaText(family)})${throttle.reasonSuffix}. All families below reserve (${skippedTier1.join('; ')}).`,
        throttle.note
      );
    }

    // Tier 3: emergency mode — first remaining eligible (non-exhausted) family in configured order.
    for (const family of priorityOrder) {
      if (!isEligible(family)) continue;
      const throttle = getSolThrottle(family);
      return makeDecision(
        family,
        throttle.effort,
        `Low-quota fallback (${orderLabel}) -> ${getFamilyLabel(family)} (${getFamilyQuotaText(family)})${throttle.reasonSuffix}. All candidates below conservation floors.`,
        throttle.note
      );
    }

    return null;
  }

  /**
   * Selects the optimal reviewer model based on live 5-hour & weekly quotas across all 3 pools.
   * Preserves the non-null public signature for existing callers; never picks an exhausted pool
   * when any eligible alternative exists.
   */
  public selectReviewerFromSnapshot(params: {
    snapshot: LiveQuotaSnapshot;
    requestedEffort: ReasoningEffort;
    strategy: ReviewerStrategy;
    reviewerPriorityOrder?: ReviewerFamily[];
    configuredSolModel: string;
    thresholds?: Partial<UsagePolicyThresholds>;
    excludedFamilies?: ReviewerFamily[];
    excludedPools?: QuotaPoolId[];
    discoveredAntigravityModels?: DiscoveredModel[];
    discoveredCodexModels?: DiscoveredModel[];
    nowMs?: number;
  }): ReviewerRoutingDecision {
    const eligible = this.selectEligibleReviewerFromSnapshot(params);
    if (eligible) return eligible;

    const { snapshot, strategy, configuredSolModel, requestedEffort } = params;
    const priorityOrder = normalizeReviewerPriorityOrder(params.reviewerPriorityOrder);
    const cappedEffort = normalizeReviewerEffort(requestedEffort);
    const fallbackFamily = strategy === 'auto' ? priorityOrder[0] : strategy;
    const mapped = mapEffortToReviewerModel(fallbackFamily, cappedEffort, configuredSolModel);
    return {
      strategy,
      family: fallbackFamily,
      provider: mapped.provider,
      modelId: mapped.modelId,
      displayLabel: mapped.displayLabel,
      effort: cappedEffort,
      requestedEffort: cappedEffort,
      effortMode: 'exact',
      reason: 'All reviewer quota pools are currently exhausted or blocked.',
      bottleneckPool: snapshot.bottleneckPool,
      quotaAtDecision: {
        codex5h: snapshot.codex.fiveHour.remainingPct,
        codexWeekly: snapshot.codex.weekly.remainingPct,
        claude5h: snapshot.claude.fiveHour.remainingPct,
        claudeWeekly: snapshot.claude.weekly.remainingPct,
        gemini5h: snapshot.gemini.fiveHour.remainingPct,
        geminiWeekly: snapshot.gemini.weekly.remainingPct,
      },
    };
  }

  /**
   * Enumerates ALL compatible coding pools for Helium BEFORE applying quota or block filters.
   * Used when building wait schedules so temporarily blocked fallback pools are never dropped.
   */
  public listCompatibleHeliumPools(
    currentModel: string,
    discoveredModels: DiscoveredModel[]
  ): QuotaPoolId[] {
    const primaryPool = inferQuotaPoolForModel('antigravity', currentModel);
    const pools = new Set<QuotaPoolId>([primaryPool]);
    for (const m of discoveredModels) {
      if (m.provider !== 'antigravity') continue;
      if (m.id === currentModel) continue;
      const poolId = inferQuotaPoolForModel('antigravity', m.id);
      if (poolId !== primaryPool) {
        pools.add(poolId);
      }
    }
    return [...pools];
  }

  /**
   * Finds compatible discovered Antigravity coding models from a DIFFERENT eligible pool
   * when Helium's current model hits quota exhaustion.
   */
  public findAlternativeHeliumModel(params: {
    currentModel: string;
    discoveredModels: DiscoveredModel[];
    snapshot: LiveQuotaSnapshot | null;
    excludedPools?: QuotaPoolId[];
    excludedModels?: string[];
    nowMs?: number;
  }): { modelId: string; displayName: string; poolId: QuotaPoolId } | null {
    const nowMs = params.nowMs ?? this.now();
    const currentPool = inferQuotaPoolForModel('antigravity', params.currentModel);
    const excludedPools = new Set<QuotaPoolId>(params.excludedPools || []);
    const excludedModels = new Set<string>(params.excludedModels || []);
    excludedModels.add(params.currentModel);

    const desiredTier =
      /xhigh/i.test(params.currentModel)
        ? 'xhigh'
        : /high/i.test(params.currentModel)
          ? 'high'
          : /low/i.test(params.currentModel)
            ? 'low'
            : 'medium';

    const agyModels = params.discoveredModels.filter((m) => m.provider === 'antigravity');
    const candidates = agyModels
      .map((m) => ({
        modelId: m.id,
        displayName: m.displayName,
        poolId: inferQuotaPoolForModel('antigravity', m.id),
      }))
      .filter((c) => {
        if (excludedModels.has(c.modelId)) return false;
        // Must come from a DIFFERENT Antigravity pool than the exhausted current model's pool
        if (c.poolId === currentPool) return false;
        if (excludedPools.has(c.poolId)) return false;
        return !this.isPoolConfirmedExhausted(c.poolId, params.snapshot, nowMs);
      });

    if (candidates.length === 0) return null;

    const scoreCandidate = (c: { modelId: string; displayName: string }): number => {
      let score = 0;
      const id = c.modelId.toLowerCase();
      // Prefer strong coding-capable models first
      if (id.includes('sonnet')) score += 100;
      else if (id.includes('helium')) score += 95;
      else if (id.includes('neon')) score += 90;
      else if (id.includes('opus')) score += 80;
      else if (id.includes('carbon')) score += 70;
      else if (id.includes('hydrogen')) score += 60;
      else score += 40;

      // Prefer matching effort tier
      if (id.endsWith(`-${desiredTier}`)) score += 20;
      else if (desiredTier === 'xhigh' && id.endsWith('-high')) score += 15;
      else if (id.endsWith('-high')) score += 10;
      else if (id.endsWith('-medium')) score += 5;
      return score;
    };

    candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    return candidates[0];
  }

  /**
   * Finds a discovered read-only Antigravity planning model from an eligible pool
   * when Codex is exhausted during Astra planning or escalation.
   */
  public findAlternativePlanningModel(params: {
    requestedEffort: ReasoningEffort;
    discoveredModels: DiscoveredModel[];
    snapshot: LiveQuotaSnapshot | null;
    excludedPools?: QuotaPoolId[];
    excludedModels?: string[];
    nowMs?: number;
  }): { modelId: string; displayName: string; poolId: QuotaPoolId } | null {
    const nowMs = params.nowMs ?? this.now();
    const cappedEffort = clampAstraEffort(params.requestedEffort);
    const excludedPools = new Set<QuotaPoolId>(params.excludedPools || []);
    const excludedModels = new Set<string>(params.excludedModels || []);

    // Exclude above-high variants from automatic Astra planning fallback.
    const agyModels = params.discoveredModels.filter(
      (m) => m.provider === 'antigravity' && !isAboveHighModelVariant(m)
    );
    const candidates = agyModels
      .map((m) => ({
        modelId: m.id,
        displayName: m.displayName,
        poolId: inferQuotaPoolForModel('antigravity', m.id),
      }))
      .filter((c) => {
        if (excludedModels.has(c.modelId)) return false;
        if (excludedPools.has(c.poolId)) return false;
        return !this.isPoolConfirmedExhausted(c.poolId, params.snapshot, nowMs);
      });

    if (candidates.length === 0) return null;

    const desiredTier = cappedEffort;

    const scoreCandidate = (c: { modelId: string }): number => {
      const id = c.modelId.toLowerCase();
      let score = 0;
      if (id.includes('sonnet')) score += 100;
      else if (id.includes('neon')) score += 90;
      else if (id.includes('opus')) score += 85;
      else if (id.includes('helium')) score += 75;
      else if (id.includes('carbon')) score += 65;
      else score += 30;

      if (id.endsWith(`-${desiredTier}`)) score += 20;
      else if (id.endsWith('-high')) score += 10;
      else if (id.endsWith('-medium')) score += 5;
      return score;
    };

    candidates.sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    return candidates[0];
  }

  /**
   * Adjusts Astra's planning effort down when shared Codex quota drops below the shared reserve floor.
   * Retained for backward compatibility with existing callers; prefer resolveAstraPlanTarget().
   */
  public resolveAstraEffort(
    requestedAstraEffort: ReasoningEffort,
    snapshot: LiveQuotaSnapshot | null,
    thresholds?: Partial<UsagePolicyThresholds>
  ): { effort: AstraEffort; throttledReason: string | null } {
    const cappedEffort = clampAstraEffort(requestedAstraEffort);
    const capNote = isAboveHighEffort(requestedAstraEffort)
      ? `Capped Astra effort from ${requestedAstraEffort} to high (maximum allowed).`
      : null;

    if (!snapshot || snapshot.codex.health === 'unknown') {
      return { effort: cappedEffort, throttledReason: capNote };
    }
    const reserve5h =
      thresholds?.codexSharedReserve5hPct ?? DEFAULT_USAGE_THRESHOLDS.codexSharedReserve5hPct;
    const reserveWk =
      thresholds?.codexSharedReserveWeeklyPct ??
      DEFAULT_USAGE_THRESHOLDS.codexSharedReserveWeeklyPct;

    const c5 = snapshot.codex.fiveHour.remainingPct;
    const cw = snapshot.codex.weekly.remainingPct;

    if (c5 <= reserve5h || cw <= reserveWk) {
      if (cappedEffort !== 'low') {
        return {
          effort: 'low',
          throttledReason: `Shared Codex reserve reached (5h: ${c5}%, wk: ${cw}%) — throttled Astra effort from ${cappedEffort} to low.${capNote ? ` (${capNote})` : ''}`,
        };
      }
    }
    return { effort: cappedEffort, throttledReason: capNote };
  }

  /**
   * Evaluates whether the shared Codex quota has reached either reserve threshold.
   * Unknown quota snapshots never trigger the reserve switch.
   */
  public isCodexReserveActive(
    snapshot: LiveQuotaSnapshot | null,
    thresholds?: Partial<UsagePolicyThresholds>
  ): {
    active: boolean;
    hasKnownQuota: boolean;
    fiveHourPct: number | null;
    weeklyPct: number | null;
    reserve5hPct: number;
    reserveWeeklyPct: number;
  } {
    const reserve5hPct =
      thresholds?.codexSharedReserve5hPct ?? DEFAULT_USAGE_THRESHOLDS.codexSharedReserve5hPct;
    const reserveWeeklyPct =
      thresholds?.codexSharedReserveWeeklyPct ??
      DEFAULT_USAGE_THRESHOLDS.codexSharedReserveWeeklyPct;

    if (!snapshot || snapshot.codex.health === 'unknown') {
      return {
        active: false,
        hasKnownQuota: false,
        fiveHourPct: null,
        weeklyPct: null,
        reserve5hPct,
        reserveWeeklyPct,
      };
    }

    const fiveHourPct = snapshot.codex.fiveHour.remainingPct;
    const weeklyPct = snapshot.codex.weekly.remainingPct;
    return {
      active: fiveHourPct <= reserve5hPct || weeklyPct <= reserveWeeklyPct,
      hasKnownQuota: true,
      fiveHourPct,
      weeklyPct,
      reserve5hPct,
      reserveWeeklyPct,
    };
  }

  /**
   * Resolves Astra's Codex planner model and effort together before dispatch so an alternate
   * throttle planner (default: gpt-6.2-sol at high) is never lowered by the legacy effort throttle.
   * Unknown quota never triggers the switch; confirmed exhaustion/blocked pools are handled by
   * the caller's existing quota-recovery flow.
   */
  public resolveAstraPlanTarget(params: {
    primaryModel: string;
    primaryEffort: ReasoningEffort;
    throttleMode?: AstraThrottleMode;
    throttleModel?: string;
    throttleEffort?: ReasoningEffort;
    snapshot: LiveQuotaSnapshot | null;
    thresholds?: Partial<UsagePolicyThresholds>;
    discoveredCodexModels?: DiscoveredModel[];
  }): AstraPlanTargetDecision {
    const requestedModelId = params.primaryModel;
    const cappedPrimaryEffort = clampAstraEffort(params.primaryEffort);
    const throttleMode = normalizeAstraThrottleMode(params.throttleMode ?? DEFAULT_ASTRA_THROTTLE_MODE);
    const throttleModelId =
      typeof params.throttleModel === 'string' && params.throttleModel.trim()
        ? params.throttleModel.trim()
        : DEFAULT_ASTRA_THROTTLE_MODEL;
    const rawThrottleEffort = params.throttleEffort ?? DEFAULT_ASTRA_THROTTLE_EFFORT;
    const cappedThrottleEffort = normalizeAstraThrottleEffort(rawThrottleEffort);

    const primaryCapNote = isAboveHighEffort(params.primaryEffort)
      ? `Capped Astra effort from ${params.primaryEffort} to high (maximum allowed).`
      : null;
    const throttleCapNote = isAboveHighEffort(rawThrottleEffort)
      ? `Capped throttle planner effort from ${rawThrottleEffort} to high (maximum allowed).`
      : null;

    const codexCatalog = (params.discoveredCodexModels || []).filter(
      (m) => m.provider === 'codex'
    );
    const getAllowedCodexEfforts = (efforts: string[] | undefined): AstraEffort[] => {
      if (!Array.isArray(efforts) || efforts.length === 0) return [];
      const seen = new Set<AstraEffort>();
      for (const e of efforts) {
        if (typeof e !== 'string') continue;
        const lower = e.trim().toLowerCase();
        if (lower === 'low' || lower === 'medium' || lower === 'high') {
          seen.add(lower);
        }
      }
      return [...seen];
    };
    const pickPrimaryFallbackEffort = (): { effort: AstraEffort; note: string | null } => {
      const primaryEntry = codexCatalog.find((m) => m.id === requestedModelId);
      if (!primaryEntry || !Array.isArray(primaryEntry.efforts) || primaryEntry.efforts.length === 0) {
        return { effort: 'low', note: null };
      }
      const allowed = getAllowedCodexEfforts(primaryEntry.efforts);
      if (allowed.length === 0 || allowed.includes('low')) {
        return { effort: 'low', note: null };
      }
      const lowest = (['medium', 'high'] as const).find((e) => allowed.includes(e)) ?? 'low';
      return {
        effort: lowest,
        note: `${requestedModelId} does not list low effort; using ${lowest}.`,
      };
    };

    const reserve = this.isCodexReserveActive(params.snapshot, params.thresholds);

    if (!reserve.active) {
      const primaryEntry = codexCatalog.find((m) => m.id === requestedModelId);
      return {
        modelId: requestedModelId,
        displayLabel: primaryEntry?.displayName || requestedModelId,
        effort: cappedPrimaryEffort,
        requestedModelId,
        requestedEffort: cappedPrimaryEffort,
        throttleMode,
        throttleModelId,
        throttleEffort: cappedThrottleEffort,
        reserveActive: false,
        usedAlternateModel: false,
        usedLowerEffort: false,
        fallbackToPrimaryLow: false,
        fallbackReason: null,
        reason: primaryCapNote,
      };
    }

    const reservePrefix =
      `Shared Codex reserve reached (5h: ${reserve.fiveHourPct}% <= ${reserve.reserve5hPct}%, ` +
      `wk: ${reserve.weeklyPct}% <= ${reserve.reserveWeeklyPct}%)`;

    // Option to retain the legacy lower-primary-effort behavior
    if (throttleMode === 'lower_effort') {
      const primaryLow = pickPrimaryFallbackEffort();
      const targetEffort = cappedPrimaryEffort === 'low' ? 'low' : primaryLow.effort;
      const lowered = cappedPrimaryEffort !== 'low' && targetEffort === 'low';
      const primaryEntry = codexCatalog.find((m) => m.id === requestedModelId);
      const extraNotes = [primaryLow.note, primaryCapNote].filter(Boolean).join(' ');
      const reason =
        (lowered
          ? `${reservePrefix} — lower-effort mode reduced Astra (${requestedModelId}) effort from ${cappedPrimaryEffort} to low.`
          : targetEffort !== cappedPrimaryEffort
            ? `${reservePrefix} — lower-effort mode adjusted Astra (${requestedModelId}) effort from ${cappedPrimaryEffort} to ${targetEffort}.`
            : `${reservePrefix} — lower-effort mode kept Astra (${requestedModelId}) at ${targetEffort} effort.`) +
        (extraNotes ? ` ${extraNotes}` : '');
      return {
        modelId: requestedModelId,
        displayLabel: primaryEntry?.displayName || requestedModelId,
        effort: targetEffort,
        requestedModelId,
        requestedEffort: cappedPrimaryEffort,
        throttleMode,
        throttleModelId,
        throttleEffort: cappedThrottleEffort,
        reserveActive: true,
        usedAlternateModel: false,
        usedLowerEffort: lowered,
        fallbackToPrimaryLow: false,
        fallbackReason: null,
        reason,
      };
    }

    const buildPrimaryLowFallback = (fallbackReason: string): AstraPlanTargetDecision => {
      const primaryEntry = codexCatalog.find((m) => m.id === requestedModelId);
      const primaryLow = pickPrimaryFallbackEffort();
      const extraNotes = [primaryLow.note, primaryCapNote].filter(Boolean).join(' ');
      return {
        modelId: requestedModelId,
        displayLabel: primaryEntry?.displayName || requestedModelId,
        effort: primaryLow.effort,
        requestedModelId,
        requestedEffort: cappedPrimaryEffort,
        throttleMode,
        throttleModelId,
        throttleEffort: cappedThrottleEffort,
        reserveActive: true,
        usedAlternateModel: false,
        usedLowerEffort: cappedPrimaryEffort !== primaryLow.effort,
        fallbackToPrimaryLow: true,
        fallbackReason,
        reason:
          `${reservePrefix} — ${fallbackReason} Safely falling back to primary ${requestedModelId} at ${primaryLow.effort} effort.` +
          (extraNotes ? ` ${extraNotes}` : ''),
      };
    };

    if (isAboveHighModelVariant(throttleModelId)) {
      return buildPrimaryLowFallback(
        `configured throttle planner "${throttleModelId}" exceeds the high effort ceiling.`
      );
    }

    // Validate against discovered Codex models whenever the catalog is populated
    if (codexCatalog.length > 0) {
      const entry = codexCatalog.find((m) => m.id === throttleModelId);
      if (!entry) {
        return buildPrimaryLowFallback(
          `configured throttle planner "${throttleModelId}" is unavailable in discovered Codex models.`
        );
      }
      if (isAboveHighModelVariant(entry)) {
        return buildPrimaryLowFallback(
          `configured throttle planner "${entry.id}" exceeds the high effort ceiling.`
        );
      }

      let effectiveEffort: AstraEffort = cappedThrottleEffort;
      let effortNote: string | null = null;
      if (Array.isArray(entry.efforts) && entry.efforts.length > 0) {
        const allowed = getAllowedCodexEfforts(entry.efforts);
        if (allowed.length === 0) {
          return buildPrimaryLowFallback(
            `configured throttle planner "${entry.id}" supports no allowed effort within low/medium/high.`
          );
        }
        if (!allowed.includes(cappedThrottleEffort)) {
          const lowerPref: Record<AstraEffort, AstraEffort[]> = {
            low: [],
            medium: ['low'],
            high: ['medium', 'low'],
          };
          const higherPref: Record<AstraEffort, AstraEffort[]> = {
            low: ['medium', 'high'],
            medium: ['high'],
            high: [],
          };
          const lowerMatch = lowerPref[cappedThrottleEffort].find((e) => allowed.includes(e));
          if (lowerMatch) {
            effectiveEffort = lowerMatch;
            effortNote = `${entry.id} lacks ${cappedThrottleEffort} effort; used lower tier ${lowerMatch}.`;
          } else {
            const higherMatch = higherPref[cappedThrottleEffort].find((e) => allowed.includes(e));
            if (!higherMatch) {
              return buildPrimaryLowFallback(
                `configured throttle planner "${entry.id}" has no compatible effort tier.`
              );
            }
            effectiveEffort = higherMatch;
            effortNote = `${entry.id} only supports ${higherMatch} effort within the high ceiling (requested ${cappedThrottleEffort}).`;
          }
        }
      }

      const notes = [effortNote, throttleCapNote, primaryCapNote].filter(Boolean).join(' ');
      const switched = entry.id !== requestedModelId;
      return {
        modelId: entry.id,
        displayLabel: entry.displayName || entry.id,
        effort: effectiveEffort,
        requestedModelId,
        requestedEffort: cappedPrimaryEffort,
        throttleMode,
        throttleModelId: entry.id,
        throttleEffort: cappedThrottleEffort,
        reserveActive: true,
        usedAlternateModel: switched,
        usedLowerEffort: false,
        fallbackToPrimaryLow: false,
        fallbackReason: null,
        reason:
          (switched
            ? `${reservePrefix} — switched Astra planner from ${requestedModelId} (${cappedPrimaryEffort}) to ${entry.id} (${effectiveEffort}).`
            : `${reservePrefix} — kept Astra planner on ${entry.id} at ${effectiveEffort} effort.`) +
          (notes ? ` ${notes}` : ''),
      };
    }

    // Catalog not yet populated: allow configured non-above-high Codex model ID (same as Sol reviewer)
    const notes = [throttleCapNote, primaryCapNote].filter(Boolean).join(' ');
    const switched = throttleModelId !== requestedModelId;
    return {
      modelId: throttleModelId,
      displayLabel: throttleModelId,
      effort: cappedThrottleEffort,
      requestedModelId,
      requestedEffort: cappedPrimaryEffort,
      throttleMode,
      throttleModelId,
      throttleEffort: cappedThrottleEffort,
      reserveActive: true,
      usedAlternateModel: switched,
      usedLowerEffort: false,
      fallbackToPrimaryLow: false,
      fallbackReason: null,
      reason:
        (switched
          ? `${reservePrefix} — switched Astra planner from ${requestedModelId} (${cappedPrimaryEffort}) to ${throttleModelId} (${cappedThrottleEffort}).`
          : `${reservePrefix} — kept Astra planner on ${throttleModelId} at ${cappedThrottleEffort} effort.`) +
        (notes ? ` ${notes}` : ''),
    };
  }
}
