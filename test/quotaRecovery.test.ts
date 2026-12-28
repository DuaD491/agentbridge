import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkspaceSnapshot } from '../src/drivers/gitSnapshot.js';
import { validateImageBuffer } from '../src/chat/imageAttachments.js';
import {
  AgentBridgeOrchestrator,
  type ICodexDriver,
  type IHeliumDriver,
} from '../src/orchestrator/stateMachine.js';
import { ChatSessionStore } from '../src/sessions/chatSessionStore.js';
import { ProjectMemoryStore } from '../src/sessions/projectMemory.js';
import { TelemetryStore } from '../src/telemetry/store.js';
import { UsageJournal } from '../src/telemetry/usageJournal.js';
import type {
  AstraTurnOutput,
  DiscoveredModel,
  SolVerdictOutput,
} from '../src/types.js';
import {
  classifyQuotaError,
  QuotaExhaustedError,
} from '../src/usage/quotaError.js';
import {
  ActiveUsageManager,
  DEFAULT_USAGE_THRESHOLDS,
} from '../src/usage/usageManager.js';

interface FakeTimerEntry {
  id: number;
  fireAt: number;
  fn: () => void;
  cleared: boolean;
}

class DeterministicClock {
  public nowMs: number;
  private nextId = 1;
  public timers: FakeTimerEntry[] = [];

  constructor(startMs = Date.parse('2026-12-20T18:00:00.000Z')) {
    this.nowMs = startMs;
  }

  public now = (): number => this.nowMs;

  public setTimer = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const entry: FakeTimerEntry = {
      id: this.nextId++,
      fireAt: this.nowMs + ms,
      fn,
      cleared: false,
    };
    this.timers.push(entry);
    return entry as unknown as ReturnType<typeof setTimeout>;
  };

  public clearTimer = (handle: ReturnType<typeof setTimeout>): void => {
    const entry = handle as unknown as FakeTimerEntry;
    if (entry) entry.cleared = true;
  };

  public activeTimers(): FakeTimerEntry[] {
    return this.timers.filter((t) => !t.cleared);
  }

  public async advanceBy(ms: number): Promise<void> {
    this.nowMs += ms;
    const due = this.timers
      .filter((t) => !t.cleared && t.fireAt <= this.nowMs)
      .sort((a, b) => a.fireAt - b.fireAt);
    for (const t of due) {
      t.cleared = true;
      t.fn();
    }
    // Wait for async telemetry/store microtasks & macrotasks launched by timer callbacks to settle.
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
}

const DISCOVERED_AGY_MODELS: DiscoveredModel[] = [
  { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', provider: 'antigravity', isDefault: true },
  { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
  { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)', provider: 'antigravity' },
  { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', provider: 'antigravity' },
  { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', provider: 'antigravity' },
];

function makePlanOutput(title = 'Implement feature'): AstraTurnOutput {
  return {
    mode: 'delegate_to_helium',
    chat_response: `Planning ${title}.`,
    delegation: {
      task_title: title,
      helium_instructions: {
        objective: 'Update src/app.ts safely.',
        target_files: ['src/app.ts'],
        invariants_to_preserve: ['Keep public exports'],
        verification_commands: ['npm test'],
      },
      sol_verification: {
        effort: 'medium',
        must_verify: ['Correctness'],
        summary_instructions: 'Summarize changes.',
      },
    },
  };
}

function makeApproveVerdict(text = 'Approved and verified.'): SolVerdictOutput {
  return {
    approved: true,
    max_gravity: 'none',
    final_user_response: text,
    docs_updated: [],
    optional_low_notes: [],
    rejection_headline: null,
    issues: [],
  };
}

function makeRejectVerdict(headline = 'Race condition detected'): SolVerdictOutput {
  return {
    approved: false,
    max_gravity: 'high',
    final_user_response: null,
    docs_updated: [],
    optional_low_notes: [],
    rejection_headline: headline,
    issues: [
      {
        id: 'ISS-1',
        gravity: 'high',
        category: 'future_landmine',
        subcategory: 'concurrency_bug',
        file: 'src/app.ts',
        start_line: 10,
        end_line: 12,
        why_it_matters: 'Shared state race.',
        suggested_fix: 'Guard with a lock.',
      },
    ],
  };
}

test('classifyQuotaError normalizes explicit quota errors and ignores ordinary failures, cancellations, and SUCCESS text', () => {
  const nowMs = Date.parse('2026-12-20T18:00:00.000Z');

  // Codex RPC 429 with retryAfterSeconds
  const codexRpc = classifyQuotaError({
    message: 'Too many requests',
    code: -32029,
    data: { retryAfterSeconds: 180 },
    provider: 'codex',
    poolId: 'codex',
    nowMs,
  });
  assert.ok(codexRpc);
  assert.equal(codexRpc.poolId, 'codex');
  assert.equal(codexRpc.retryAfterMs, 180_000);
  assert.equal(codexRpc.resetsAtIso, new Date(nowMs + 180_000).toISOString());

  // Antigravity RESOURCE_EXHAUSTED with natural reset duration
  const agyErr = classifyQuotaError({
    status: 'RESOURCE_EXHAUSTED',
    stderr: 'Model quota exhausted. Please try again in 12m 30s.',
    provider: 'antigravity',
    poolId: 'antigravity_gemini',
    nowMs,
  });
  assert.ok(agyErr);
  assert.equal(agyErr.retryAfterMs, (12 * 60 + 30) * 1000);

  // Explicit ISO reset timestamp
  const resetIso = '2026-12-20T21:00:00.000Z';
  const isoErr = classifyQuotaError({
    message: `Usage limit reached. Resets at ${resetIso}`,
    provider: 'codex',
    poolId: 'codex',
    nowMs,
  });
  assert.ok(isoErr);
  assert.equal(isoErr.resetsAtIso, resetIso);

  // Ordinary failures must NOT be classified as quota exhaustion
  assert.equal(
    classifyQuotaError({
      message: 'SyntaxError: Unexpected token at line 429',
      provider: 'codex',
      poolId: 'codex',
      nowMs,
    }),
    null
  );
  assert.equal(
    classifyQuotaError({
      message: 'spawn agy ENOENT',
      stderr: 'Command failed with exit code 1',
      provider: 'antigravity',
      poolId: 'antigravity_gemini',
      nowMs,
    }),
    null
  );

  // Cancellations must NOT be classified as quota exhaustion
  assert.equal(
    classifyQuotaError({
      message: 'Turn cancelled by user: rate limit exceeded test',
      provider: 'codex',
      poolId: 'codex',
      nowMs,
    }),
    null
  );

  // SUCCESS status containing incidental quota discussion must NOT be classified
  assert.equal(
    classifyQuotaError({
      status: 'SUCCESS',
      message: 'Implemented quota exceeded handler and RESOURCE_EXHAUSTED retry logic.',
      provider: 'antigravity',
      poolId: 'antigravity_gemini',
      nowMs,
    }),
    null
  );
});

test('ActiveUsageManager excludes exhausted/blocked pools across shared roles, handles stale snapshots, both windows, and emergency tie-breaker', async () => {
  const clock = new DeterministicClock();
  let state = {
    codexAllowed: true,
    codex5hUsed: 20, // 80% rem
    codexWkUsed: 20, // 80% rem
    claude5hRem: 0.9,
    claudeWkRem: 0.9,
    gemini5hRem: 0.9,
    geminiWkRem: 0.9,
    codex5hReset: Math.floor((clock.nowMs + 3600_000) / 1000),
    codexWkReset: Math.floor((clock.nowMs + 86_400_000) / 1000),
    claude5hReset: new Date(clock.nowMs + 1800_000).toISOString(),
    claudeWkReset: new Date(clock.nowMs + 7 * 86_400_000).toISOString(),
    gemini5hReset: new Date(clock.nowMs + 1800_000).toISOString(),
    geminiWkReset: new Date(clock.nowMs + 172_800_000).toISOString(),
  };

  const mgr = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: state.codexAllowed,
        planType: 'plus',
        primaryUsedPct: state.codex5hUsed,
        primaryWindowMins: 300,
        primaryResetsAtUnix: state.codex5hReset,
        secondaryUsedPct: state.codexWkUsed,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: state.codexWkReset,
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: state.gemini5hRem, reset_time: state.gemini5hReset },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: state.geminiWkRem, reset_time: state.geminiWkReset },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: state.claude5hRem, reset_time: state.claude5hReset },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: state.claudeWkRem, reset_time: state.claudeWkReset },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  // Stale snapshot still says Claude has 90%, then runtime quota block fires
  const snap1 = await mgr.getQuotaSnapshot(true);
  assert.equal(snap1.claude.fiveHour.remainingPct, 90);

  mgr.markPoolBlocked({
    poolId: 'antigravity_claude',
    provider: 'antigravity',
    reason: '429 rate limit exceeded',
    resetsAtIso: null,
    retryAfterMs: 60_000,
  });
  // Refresh still reports stale 90% -> block MUST remain active!
  const snap2 = await mgr.getQuotaSnapshot(true);
  assert.equal(mgr.isPoolConfirmedExhausted('antigravity_claude', snap2, clock.now()), true);

  // Pinned sonnet strategy MUST fail over to Neon when Claude pool is blocked
  const pinnedFailover = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap2,
    requestedEffort: 'medium',
    strategy: 'sonnet',
    configuredSolModel: 'gpt-6.2-sol',
    nowMs: clock.now(),
  });
  assert.ok(pinnedFailover);
  assert.equal(pinnedFailover.family, 'neon');

  // Alternative Helium model MUST come from a different non-exhausted pool (cannot pick Claude while blocked!)
  const noAlt = mgr.findAlternativeHeliumModel({
    currentModel: 'gemini-helium-high',
    discoveredModels: DISCOVERED_AGY_MODELS,
    snapshot: snap2,
    nowMs: clock.now(),
  });
  assert.equal(noAlt, null);

  // Both windows respected: Claude weekly exhausted (1%) even though 5h is 100% -> uses weekly reset time!
  mgr.clearPoolBlock('antigravity_claude');
  state.claude5hRem = 1.0;
  state.claudeWkRem = 0.01;
  const snap3 = await mgr.getQuotaSnapshot(true);
  const nextClaude = mgr.getPoolNextEligible('antigravity_claude', snap3, clock.now());
  assert.equal(nextClaude.resetsAtIso, state.claudeWkReset);

  // Emergency tie-breaker MUST NOT pick exhausted pools, and returns null when all 3 are exhausted
  state.gemini5hRem = 0.01;
  state.codexAllowed = false;
  const snap4 = await mgr.getQuotaSnapshot(true);
  assert.equal(
    mgr.selectEligibleReviewerFromSnapshot({
      snapshot: snap4,
      requestedEffort: 'high',
      strategy: 'auto',
      configuredSolModel: 'gpt-6.2-sol',
      nowMs: clock.now(),
    }),
    null
  );

  // Unknown reading is NOT confirmed exhausted
  const unknownMgr = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => {
        throw new Error('network hiccup');
      },
      readAntigravityUsage: async () => {
        throw new Error('agy unavailable');
      },
    },
    { now: clock.now }
  );
  const unknownSnap = await unknownMgr.getQuotaSnapshot(true);
  assert.equal(unknownSnap.codex.health, 'unknown');
  assert.equal(unknownMgr.isPoolConfirmedExhausted('codex', unknownSnap, clock.now()), false);
});

test('Pinned reviewer quota hit fails over across Sonnet -> Neon without rerunning Helium or double-counting reviews', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-rev-failover-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let heliumCalls = 0;
  const reviewModels: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 30,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      const plan = makePlanOutput('Fix caching');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 10 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      heliumCalls += 1;
      return {
        conversationId: 'h-1',
        status: 'SUCCESS',
        responseText: 'Fixed caching.',
        durationSeconds: 1.2,
        stepsSummary: [],
      };
    },
    async runReview<T>(opts: any) {
      reviewModels.push(opts.model);
      if (opts.model.includes('sonnet')) {
        throw new QuotaExhaustedError({
          poolId: 'antigravity_claude',
          provider: 'antigravity',
          reason: 'Sonnet 429 rate limit exceeded',
          resetsAtIso: null,
          retryAfterMs: 120_000,
        });
      }
      const verdict = makeApproveVerdict('Verified by Neon!');
      return {
        conversationId: 'rev-neon',
        rawText: JSON.stringify(verdict),
        parsed: verdict as T,
        durationSeconds: 1.0,
        totalTokens: 100,
      };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'sonnet', // Pinned!
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+cache()', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Fix caching', tmpDir);

    assert.equal(heliumCalls, 1, 'Helium must NOT rerun on reviewer failover');
    assert.deepEqual(reviewModels, ['claude-sonnet-5-5-medium', 'gemini-4-neon-medium']);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');

    const summary = await store.getSummary();
    assert.equal(summary.totalSolReviews, 1, 'Quota-failed review must NOT double-count');
    assert.equal(summary.recentSessions[0].sonnetReviews, 0);
    assert.equal(summary.recentSessions[0].neonReviews, 1);

    const tl = orchestrator.getStateSnapshot().timeline;
    assert.ok(tl.some((e) => e.role === 'system' && e.markdown.includes('Quota fallback (Reviewer)')));
    assert.ok(tl.some((e) => e.kind === 'sol_approved' && e.model === 'gemini-4-neon-medium'));
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Helium quota hit preserves original baseline, supplies continuation context, does not verify quota-failed output, and fails over to a different Antigravity pool', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-helium-failover-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  const capturedBaselines: WorkspaceSnapshot[] = [];
  const heliumCalls: Array<{ model: string; prompt: string; skipPermissions?: boolean; resumeConversationId?: string | null }> = [];
  const reviewPrompts: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 30,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.5 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      const plan = makePlanOutput('Refactor parser');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 10 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium(opts) {
      heliumCalls.push({
        model: opts.model,
        prompt: opts.prompt,
        skipPermissions: opts.skipPermissions,
        resumeConversationId: opts.resumeConversationId,
      });
      if (opts.model === 'gemini-helium-high') {
        return {
          conversationId: 'h-gemini-partial',
          status: 'FAILED',
          responseText: 'QUOTA_PARTIAL_SHOULD_NOT_BE_VERIFIED',
          durationSeconds: 0.8,
          stepsSummary: ['edit_file'],
          quotaExhausted: {
            poolId: 'antigravity_gemini',
            provider: 'antigravity',
            reason: 'Gemini RESOURCE_EXHAUSTED',
            resetsAtIso: null,
            retryAfterMs: 120_000,
          },
        };
      }
      return {
        conversationId: 'h-sonnet-done',
        status: 'SUCCESS',
        responseText: 'Inspected partial changes and completed parser refactor.',
        durationSeconds: 2.0,
        stepsSummary: ['edit_file'],
      };
    },
    async runReview<T>(opts: any) {
      reviewPrompts.push(opts.prompt);
      const verdict = makeApproveVerdict('Verified complete refactor.');
      return {
        conversationId: 'rev-1',
        rawText: JSON.stringify(verdict),
        parsed: verdict as T,
        durationSeconds: 0.5,
        totalTokens: 100,
      };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: false, // Ensure permission setting is preserved!
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => {
        const snap: WorkspaceSnapshot = {
          cwd,
          isGitRepo: true,
          hasHeadCommit: true,
          fileDigests: new Map([['preexisting.ts', 'abc']]),
          hadDirtyFiles: true,
        };
        capturedBaselines.push(snap);
        return snap;
      },
      captureDelta: async (baseline) => {
        assert.equal(baseline, capturedBaselines[0], 'Original baseline must be preserved');
        return {
          changedFiles: ['src/app.ts'],
          statusShort: ' M src/app.ts',
          diffText: '+partial()+rest()',
          untrackedSnapshots: [],
          hadPreExistingDirtyFiles: true,
        };
      },
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Refactor parser', tmpDir);

    assert.equal(capturedBaselines.length, 1);
    assert.equal(heliumCalls.length, 2);
    assert.equal(heliumCalls[0].model, 'gemini-helium-high');
    assert.equal(heliumCalls[1].model, 'claude-sonnet-5-5-high');
    assert.equal(heliumCalls[1].skipPermissions, false, 'Permissions must stay identical');
    assert.equal(heliumCalls[1].resumeConversationId, null, 'Must not resume conversation on exhausted pool');
    assert.ok(heliumCalls[1].prompt.includes('inspect the existing workspace state'));
    assert.ok(heliumCalls[1].prompt.includes('src/app.ts'));
    assert.equal(reviewPrompts.length, 1);
    assert.ok(!reviewPrompts[0].includes('QUOTA_PARTIAL_SHOULD_NOT_BE_VERIFIED'));
    assert.ok(reviewPrompts[0].includes('Inspected partial changes and completed parser refactor.'));
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra read-only fallback preserves structured contract, and pauses when Codex is exhausted with no valid fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-astra-fallback-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let codexAllowed = true;
  let fallbackAllowDocEdits: boolean | undefined;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: codexAllowed,
        planType: 'plus',
        primaryUsedPct: codexAllowed ? 10 : 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 60_000) / 1000),
        secondaryUsedPct: 10,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.7 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.7 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      codexAllowed = false;
      throw new QuotaExhaustedError({
        poolId: 'codex',
        provider: 'codex',
        reason: 'Codex usage limit reached',
        resetsAtIso: new Date(clock.nowMs + 60_000).toISOString(),
        retryAfterMs: 60_000,
      });
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      throw new Error('should not be called for chat_only');
    },
    async runReview<T>(opts: any) {
      fallbackAllowDocEdits = opts.allowDocEdits;
      const out: AstraTurnOutput = {
        mode: 'chat_only',
        chat_response: 'Answered via read-only fallback planner.',
        delegation: null,
      };
      return {
        conversationId: 'plan-fb-1',
        rawText: JSON.stringify(out),
        parsed: out as T,
        durationSeconds: 0.5,
        totalTokens: 50,
      };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Explain architecture', tmpDir);

    assert.equal(fallbackAllowDocEdits, false, 'Read-only Astra fallback must never grant write privileges');
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    const lastAstra = orchestrator
      .getStateSnapshot()
      .timeline.find((e) => e.role === 'astra');
    assert.ok(lastAstra);
    assert.equal(lastAstra.model, 'claude-sonnet-5-5-medium');
    assert.ok(lastAstra.markdown.includes('Answered via read-only fallback planner.'));
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Waiting for quota auto-resumes ONLY the review stage, guards concurrent retries, and cancels cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-wait-resume-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let astraCalls = 0;
  let heliumCalls = 0;
  let reviewCalls = 0;
  let allExhausted = true;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: !allExhausted,
        planType: 'plus',
        primaryUsedPct: allExhausted ? 100 : 20,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 60_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: allExhausted ? 0.0 : 0.7 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: allExhausted ? 0.0 : 0.7 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  // Start healthy so Astra + Helium complete, then exhaust all pools right before review
  allExhausted = false;

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      astraCalls += 1;
      const plan = makePlanOutput('Add retry logic');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 10 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      heliumCalls += 1;
      allExhausted = true; // Exhaust every pool before review starts!
      return {
        conversationId: 'h-1',
        status: 'SUCCESS',
        responseText: 'Implemented retry logic.',
        durationSeconds: 1.0,
        stepsSummary: [],
      };
    },
    async runReview<T>() {
      reviewCalls += 1;
      const verdict = makeApproveVerdict('Approved after quota recovery.');
      return {
        conversationId: 'rev-1',
        rawText: JSON.stringify(verdict),
        parsed: verdict as T,
        durationSeconds: 0.5,
        totalTokens: 100,
      };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+retry()', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Add retry logic', tmpDir);

    const waitSnap = orchestrator.getStateSnapshot();
    assert.equal(waitSnap.phase, 'waiting_for_quota');
    assert.equal(waitSnap.quotaWait?.stage, 'sol_reviewing');
    assert.equal(waitSnap.quotaWait?.affectedAgent, 'Reviewer');
    assert.equal(clock.activeTimers().length, 1);

    // Recover pools and fire timer + concurrent manual retry -> review must run EXACTLY ONCE!
    allExhausted = false;
    const p1 = orchestrator.retryWaitingQuota();
    const p2 = orchestrator.retryWaitingQuota();
    await Promise.all([p1, p2]);
    await clock.advanceBy(120_000);

    assert.equal(astraCalls, 1, 'Astra must NOT rerun');
    assert.equal(heliumCalls, 1, 'Helium must NOT rerun');
    assert.equal(reviewCalls, 1, 'Review must execute exactly once across concurrent retries & timer');
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Session switch invalidates stale quota timers and cancelling sol_followup wait preserves intervention state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-cancel-wait-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let exhaustAfterReject = false;
  let followupCalls = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: !exhaustAfterReject,
        planType: 'plus',
        primaryUsedPct: exhaustAfterReject ? 100 : 20,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 60_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: exhaustAfterReject ? 0 : 0.7 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: exhaustAfterReject ? 0 : 0.7 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.7 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      const plan = makePlanOutput('Build queue');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 10 };
    },
    dispose() {},
  };

  let reviewPass = 0;
  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      return {
        conversationId: 'h-1',
        status: 'SUCCESS',
        responseText: 'Built queue.',
        durationSeconds: 1.0,
        stepsSummary: [],
      };
    },
    async runReview<T>() {
      reviewPass += 1;
      if (reviewPass === 1) {
        const reject = makeRejectVerdict('Race condition');
        return { conversationId: 'rev-1', rawText: JSON.stringify(reject), parsed: reject as T, durationSeconds: 0.5, totalTokens: 50 };
      }
      followupCalls += 1;
      return { conversationId: 'rev-1', rawText: 'Explanation.', parsed: 'Explanation.' as T, durationSeconds: 0.5, totalTokens: 20 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+q()', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Build queue', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');

    // Now exhaust all pools and ask reviewer a follow-up question
    exhaustAfterReject = true;
    await orchestrator.handleIntervention('sol', 'Why is this a race?');
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
    assert.equal(orchestrator.getStateSnapshot().quotaWait?.stage, 'sol_followup');

    // Cancel while waiting -> MUST return to awaiting_intervention with verdict intact!
    orchestrator.cancelActiveRun();
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');
    assert.equal(orchestrator.getStateSnapshot().activeTask?.verdict?.rejection_headline, 'Race condition');
    assert.equal(clock.activeTimers().length, 0);

    // Re-enter wait, then switch session via resetSession -> timer cleared, nothing resumes into new session
    await orchestrator.handleIntervention('sol', 'Why is this a race again?');
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
    assert.equal(clock.activeTimers().length, 1);

    orchestrator.resetSession();
    assert.equal(clock.activeTimers().length, 0);
    exhaustAfterReject = false;
    await clock.advanceBy(300_000);
    assert.equal(followupCalls, 0);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Regression tests for review findings #1, #2, #3, #4, #6, #7, #8, #9
// ---------------------------------------------------------------------------

test('Resetting session during in-flight quota read prevents old run from registering a wait or leaking into the new session (#1)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-race-reset-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let resolveQuota!: (v: any) => void;
  let quotaCalls = 0;
  let codexTurnCalls = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: () => {
        quotaCalls += 1;
        if (quotaCalls === 1) {
          return new Promise((resolve) => { resolveQuota = resolve; });
        }
        return Promise.resolve({
          ordinaryUsageAllowed: true,
          planType: 'plus',
          primaryUsedPct: 10,
          primaryWindowMins: 300,
          primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
          secondaryUsedPct: 10,
          secondaryWindowMins: 10080,
          secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
        });
      },
      readAntigravityUsage: async () => [],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-old'; },
    async runTurn<T>() {
      codexTurnCalls += 1;
      const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'STALE_LEAK', delegation: null };
      return { turnId: 't1', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return []; },
    async runHelium() { throw new Error('unexpected'); },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    const promptPromise = orchestrator.handleUserPrompt('Old workspace prompt', '/old-ws');
    // Wait until quota read is actually in-flight
    for (let i = 0; i < 5 && !resolveQuota; i++) await Promise.resolve();
    assert.ok(resolveQuota, 'Quota read should be in-flight');

    // User switches to a brand-new session BEFORE quota read finishes
    orchestrator.resetSession();
    const newSessionId = orchestrator.getSessionId();

    // Now the stale quota read resolves with Codex exhausted!
    resolveQuota({
      ordinaryUsageAllowed: false,
      planType: 'plus',
      primaryUsedPct: 100,
      primaryWindowMins: 300,
      primaryResetsAtUnix: Math.floor((clock.nowMs + 60_000) / 1000),
      secondaryUsedPct: 10,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
    });
    await promptPromise;

    assert.equal(orchestrator.getSessionId(), newSessionId);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.equal(orchestrator.getStateSnapshot().quotaWait, null);
    assert.equal(orchestrator.getStateSnapshot().timeline.length, 0);
    assert.equal(clock.activeTimers().length, 0);
    assert.equal(codexTurnCalls, 0);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wait timer schedules from earliest compatible pool (including skipped pre-dispatch pools) and resumes when it recovers first (#2)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-earliest-pool-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  const oneMinIso = new Date(clock.nowMs + 60_000).toISOString();
  const fourHourMs = 4 * 3600_000;
  let geminiRecovered = false;
  let codexBlocked = true;
  const reviewModels: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: !codexBlocked,
        planType: 'plus',
        primaryUsedPct: codexBlocked ? 100 : 20,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 7 * 86_400_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 7 * 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: geminiRecovered ? 0.8 : 0.0, reset_time: oneMinIso },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(clock.nowMs + 7 * 86_400_000).toISOString() },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.8, reset_time: new Date(clock.nowMs + fourHourMs).toISOString() },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(clock.nowMs + 7 * 86_400_000).toISOString() },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      const plan = makePlanOutput('Earliest pool test');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      // Right before review: Gemini is already exhausted (1m reset), Codex is exhausted (7d reset).
      // Only Sonnet is attempted and throws a 4-hour retry hint!
      codexBlocked = true;
      return { conversationId: 'h-1', status: 'SUCCESS', responseText: 'Done.', durationSeconds: 0.5, stepsSummary: [] };
    },
    async runReview<T>(opts: any) {
      reviewModels.push(opts.model);
      if (opts.model.includes('sonnet')) {
        throw new QuotaExhaustedError({
          poolId: 'antigravity_claude',
          provider: 'antigravity',
          reason: 'Sonnet 4h limit',
          resetsAtIso: new Date(clock.nowMs + fourHourMs).toISOString(),
          retryAfterMs: fourHourMs,
        });
      }
      const v = makeApproveVerdict('Approved by recovered Gemini Neon!');
      return { conversationId: 'rev-neon', rawText: JSON.stringify(v), parsed: v as T, durationSeconds: 0.5, totalTokens: 10 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    // Allow Astra to run on Codex before exhausting Codex for review
    codexBlocked = false;
    await orchestrator.handleUserPrompt('Run task', tmpDir);

    const wait = orchestrator.getStateSnapshot().quotaWait;
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
    assert.ok(wait);
    assert.equal(
      wait.nextRetryAtIso,
      oneMinIso,
      'Must schedule for Gemini 1-minute reset instead of Sonnet 4-hour retry hint'
    );

    // Gemini recovers after 1 minute; Sonnet is still blocked for ~4 hours
    geminiRecovered = true;
    await clock.advanceBy(60_000);

    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.deepEqual(reviewModels, ['claude-sonnet-5-5-medium', 'gemini-4-neon-medium']);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getPoolNextEligible ignores healthy weekly window when only 5h is exhausted, uses later reset when both exhausted, and uses backoff when limiting window is unknown (#3)', async () => {
  const clock = new DeterministicClock();
  const oneMinIso = new Date(clock.nowMs + 60_000).toISOString();
  const sevenDayIso = new Date(clock.nowMs + 7 * 86_400_000).toISOString();

  let primaryUsed = 100;
  let secondaryUsed = 20;

  const mgr = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: false,
        planType: 'plus',
        primaryUsedPct: primaryUsed,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor(Date.parse(oneMinIso) / 1000),
        secondaryUsedPct: secondaryUsed,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor(Date.parse(sevenDayIso) / 1000),
      }),
      readAntigravityUsage: async () => [],
    },
    { now: clock.now }
  );

  // Case 1: Only 5h exhausted + !ordinaryUsageAllowed -> waits 1m, NOT 7d!
  const snap1 = await mgr.getQuotaSnapshot(true);
  const next1 = mgr.getPoolNextEligible('codex', snap1, clock.now(), 1);
  assert.equal(next1.resetsAtIso, oneMinIso);

  // Case 2: Both 5h and weekly exhausted -> waits for later weekly reset (7d)
  secondaryUsed = 100;
  const snap2 = await mgr.getQuotaSnapshot(true);
  const next2 = mgr.getPoolNextEligible('codex', snap2, clock.now(), 1);
  assert.equal(next2.resetsAtIso, sevenDayIso);

  // Case 3: !ordinaryUsageAllowed but neither window <= 2% (limiting window unknown) -> bounded backoff, NOT 7d!
  primaryUsed = 40;
  secondaryUsed = 40;
  const snap3 = await mgr.getQuotaSnapshot(true);
  const next3 = mgr.getPoolNextEligible('codex', snap3, clock.now(), 1);
  assert.equal(next3.resetsAtIso, null);
  assert.equal(next3.nextRetryAtMs, clock.now() + 30_000);
});

test('Repeated quota errors without reset hints escalate exponential backoff across successive timer retries up to cap and reset on success (#4)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-backoff-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let codexAttempts = 0;
  let shouldSucceed = false;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => { throw new Error('unknown usage'); },
      readAntigravityUsage: async () => { throw new Error('unknown usage'); },
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      codexAttempts += 1;
      if (!shouldSucceed) {
        throw new QuotaExhaustedError({
          poolId: 'codex',
          provider: 'codex',
          reason: 'Rate limited without reset hint',
          resetsAtIso: null,
          retryAfterMs: null,
        });
      }
      const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'Recovered!', delegation: null };
      return { turnId: 'ok', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return []; },
    async runHelium() { throw new Error('unused'); },
    // Omit runReview so Astra waits for Codex recovery deterministically
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Hello', tmpDir);

    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const w = orchestrator.getStateSnapshot().quotaWait;
      assert.ok(w, `expected waiting state on attempt ${i + 1}`);
      const delay = Date.parse(w.nextRetryAtIso) - clock.now();
      delays.push(delay);
      await clock.advanceBy(delay);
    }

    assert.deepEqual(delays, [30_000, 60_000, 120_000, 300_000, 600_000, 900_000]);
    assert.ok(codexAttempts >= 6);

    // Next attempt succeeds -> failure streak resets to 0
    shouldSucceed = true;
    const wFinal = orchestrator.getStateSnapshot().quotaWait!;
    await clock.advanceBy(Date.parse(wFinal.nextRetryAtIso) - clock.now());
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.equal(usageManager.getPoolFailureCount('codex'), 0);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Reviewer fallback respects discovered Antigravity model catalog when preferred effort variant is missing (#6)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-rev-catalog-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  const ONLY_SONNET_MEDIUM: DiscoveredModel[] = [
    { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', provider: 'antigravity' },
  ];
  const dispatchedModels: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: false,
        planType: 'plus',
        primaryUsedPct: 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.01 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.5 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const snap = await usageManager.getQuotaSnapshot(true);
  const decision = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'high',
    strategy: 'sol', // Sol is exhausted -> fails over to Sonnet!
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: ONLY_SONNET_MEDIUM,
    nowMs: clock.now(),
  });
  assert.ok(decision);
  assert.equal(decision.family, 'sonnet');
  assert.equal(
    decision.modelId,
    'claude-sonnet-5-5-medium',
    'Must select discovered Sonnet Medium instead of missing hardcoded Sonnet High'
  );

  // Also test missing entire family cascades to another available family
  const ONLY_NEON: DiscoveredModel[] = [
    { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)', provider: 'antigravity' },
  ];
  const snap2 = await usageManager.getQuotaSnapshot(true);
  // Gemini exhausted too + no Sonnet in catalog + Sol exhausted -> null (none eligible)
  assert.equal(
    usageManager.selectEligibleReviewerFromSnapshot({
      snapshot: snap2,
      requestedEffort: 'high',
      strategy: 'auto',
      configuredSolModel: 'gpt-6.2-sol',
      discoveredAntigravityModels: ONLY_NEON,
      nowMs: clock.now(),
    }),
    null
  );

  dispatchedModels.push(decision.modelId);
  assert.deepEqual(dispatchedModels, ['claude-sonnet-5-5-medium']);
  store.dispose();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Quota error from thread/resume preserves saved Astra thread ID and enters waiting instead of calling startThread (#7)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-resume-quota-'));
  const store = new TelemetryStore(tmpDir);
  const sessionStore = new ChatSessionStore(tmpDir);
  const clock = new DeterministicClock();

  sessionStore.upsert({
    sessionId: 'sess-saved-1',
    title: 'Saved Astra Chat',
    workspacePath: tmpDir,
    astraThreadId: 'thread-preserved-42',
    astraPromptHash: null,
    pendingAstraSyncNotes: ['Task X finished earlier'],
    timeline: [{ id: 'm1', timestamp: new Date(clock.nowMs).toISOString(), role: 'user', kind: 'message', markdown: 'Hi' }],
    createdAt: new Date(clock.nowMs).toISOString(),
    updatedAt: new Date(clock.nowMs).toISOString(),
  });

  let startThreadCalls = 0;
  let resumeCalls = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 20,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    isThreadLoaded() { return false; },
    async resumeThread() {
      resumeCalls += 1;
      throw new QuotaExhaustedError({
        poolId: 'codex',
        provider: 'codex',
        reason: 'thread/resume rate limited',
        resetsAtIso: new Date(clock.nowMs + 120_000).toISOString(),
        retryAfterMs: 120_000,
      });
    },
    async startThread() {
      startThreadCalls += 1;
      return 'should-never-be-created';
    },
    async runTurn<T>() {
      throw new Error('should not run turn when resume hit quota');
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return []; },
    async runHelium() { throw new Error('unused'); },
    // Omit runReview so Astra pauses for Codex recovery
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    sessionStore,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    orchestrator.loadSavedSession('sess-saved-1');
    await orchestrator.handleUserPrompt('Continue our chat', tmpDir);

    assert.equal(resumeCalls, 1);
    assert.equal(startThreadCalls, 0, 'Must NOT replace saved thread when thread/resume hit quota');
    assert.equal(orchestrator.getMemoryState().astraThreadId, 'thread-preserved-42');
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unsent Astra sync notes stay durable across Antigravity fallback and reload during waiting_for_quota (#8)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-sync-notes-'));
  const store = new TelemetryStore(tmpDir);
  const sessionStore = new ChatSessionStore(tmpDir);
  const clock = new DeterministicClock();
  let codexAvailable = false;
  const codexReceivedTexts: string[] = [];

  sessionStore.upsert({
    sessionId: 'sess-sync-1',
    title: 'Sync Notes Chat',
    workspacePath: tmpDir,
    astraThreadId: 'thread-sync-1',
    astraPromptHash: null,
    pendingAstraSyncNotes: ['EARLIER_COMPLETED_TASK_NOTE'],
    timeline: [{ id: 'm1', timestamp: new Date(clock.nowMs).toISOString(), role: 'user', kind: 'message', markdown: 'Init' }],
    createdAt: new Date(clock.nowMs).toISOString(),
    updatedAt: new Date(clock.nowMs).toISOString(),
  });

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: codexAvailable,
        planType: 'plus',
        primaryUsedPct: codexAvailable ? 15 : 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 120_000) / 1000),
        secondaryUsedPct: 15,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 'thread-sync-1'; },
    async runTurn<T>(opts: any) {
      codexReceivedTexts.push(opts.text);
      const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'Codex back online.', delegation: null };
      return { turnId: 't-ok', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() { throw new Error('unused'); },
    async runReview<T>() {
      const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'FALLBACK_REPLY_TEXT', delegation: null };
      return { conversationId: 'fb-1', rawText: JSON.stringify(out), parsed: out as T, durationSeconds: 0.4, totalTokens: 20 };
    },
  };

  const orch1 = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    sessionStore,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    orch1.loadSavedSession('sess-sync-1');
    // Fallback handles turn 1 while Codex is down
    await orch1.handleUserPrompt('Question while Codex down', tmpDir);

    const savedAfterFallback = sessionStore.get('sess-sync-1')!;
    assert.equal(savedAfterFallback.pendingAstraSyncNotes.length, 2);
    assert.ok(savedAfterFallback.pendingAstraSyncNotes[0].includes('EARLIER_COMPLETED_TASK_NOTE'));
    assert.ok(savedAfterFallback.pendingAstraSyncNotes[1].includes('FALLBACK_REPLY_TEXT'));

    // Codex recovers on turn 2 -> receives BOTH the earlier note AND the fallback recap in order!
    codexAvailable = true;
    await orch1.handleUserPrompt('Follow-up after recovery', tmpDir);
    assert.equal(codexReceivedTexts.length, 1);
    const earlierIdx = codexReceivedTexts[0].indexOf('EARLIER_COMPLETED_TASK_NOTE');
    const fallbackIdx = codexReceivedTexts[0].indexOf('FALLBACK_REPLY_TEXT');
    assert.ok(earlierIdx >= 0 && fallbackIdx > earlierIdx);
    assert.equal(sessionStore.get('sess-sync-1')!.pendingAstraSyncNotes.length, 0);
  } finally {
    orch1.dispose();
  }

  // Sub-test: reload while planning is waiting preserves unsent notes on disk
  sessionStore.upsert({
    sessionId: 'sess-wait-disk',
    title: 'Reload Wait Test',
    workspacePath: tmpDir,
    astraThreadId: 'thread-wait-disk',
    astraPromptHash: null,
    pendingAstraSyncNotes: ['MUST_SURVIVE_RELOAD_NOTE'],
    timeline: [],
    createdAt: new Date(clock.nowMs).toISOString(),
    updatedAt: new Date(clock.nowMs).toISOString(),
  });
  codexAvailable = false;
  const orch2 = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: { async listModels() { return []; }, async runHelium() { throw new Error('unused'); } },
    telemetry: store,
    usageManager,
    sessionStore,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    orch2.loadSavedSession('sess-wait-disk');
    await orch2.handleUserPrompt('Blocked prompt', tmpDir);
    assert.equal(orch2.getStateSnapshot().phase, 'waiting_for_quota');
    assert.deepEqual(sessionStore.get('sess-wait-disk')!.pendingAstraSyncNotes, ['MUST_SURVIVE_RELOAD_NOTE']);
  } finally {
    orch2.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Failed revision review keeps original reviewer thread ID and verdict intact after cancelling wait (#9)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-thread-atomic-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let startThreadSeq = 0;
  let solReviewAttempts = 0;
  const followupThreadIds: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 20,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread(opts) {
      if (!opts.ephemeral) return 'thread-astra-main';
      return `thread-sol-${++startThreadSeq}`;
    },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 'thread-astra-main') {
        const plan = makePlanOutput('Atomic thread task');
        return { turnId: 'ta', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 5 };
      }
      if (!opts.outputSchema) {
        followupThreadIds.push(opts.threadId);
        return { turnId: 'tf', rawText: 'Original thread reply.', parsed: 'Original thread reply.' as T, durationMs: 5 };
      }
      solReviewAttempts += 1;
      if (solReviewAttempts === 1) {
        const rej = makeRejectVerdict('Original rejection finding');
        return { turnId: 'tr1', rawText: JSON.stringify(rej), parsed: rej as T, durationMs: 5 };
      }
      // Revision review fails with quota AFTER startThread returned thread-sol-2!
      throw new QuotaExhaustedError({
        poolId: 'codex',
        provider: 'codex',
        reason: 'Revision review hit 429',
        resetsAtIso: new Date(clock.nowMs + 120_000).toISOString(),
        retryAfterMs: 120_000,
      });
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return []; },
    async runHelium() {
      return { conversationId: 'h-1', status: 'SUCCESS', responseText: 'Edited.', durationSeconds: 0.5, stepsSummary: [] };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'sol',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Do atomic thread task', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');
    assert.equal(orchestrator.getMemoryState().reviewerConversationId, 'thread-sol-1');

    // Send revision to Helium -> revision review starts thread-sol-2 then hits quota -> waits
    await orchestrator.handleIntervention('helium', 'Fix it');
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');

    // Cancel wait -> reviewer thread ID MUST still be thread-sol-1 (NOT thread-sol-2!)
    orchestrator.cancelActiveRun();
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');
    assert.equal(orchestrator.getMemoryState().reviewerConversationId, 'thread-sol-1');
    assert.equal(
      orchestrator.getStateSnapshot().activeTask?.verdict?.rejection_headline,
      'Original rejection finding'
    );

    // Clear block so follow-up executes on the original reviewer thread
    usageManager.clearPoolBlock('codex');
    await orchestrator.handleIntervention('sol', 'Explain your original finding');
    assert.deepEqual(followupThreadIds, ['thread-sol-1']);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Regression tests for round-2 review findings #1, #2, #3, #4, #6, #7
// ---------------------------------------------------------------------------

test('Stopping an actively running resumed Astra turn transitions cleanly to idle and accepts new prompts (R2 #1)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-stop-resumed-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let codexBlocked = true;
  let turnCall = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: !codexBlocked,
        planType: 'plus',
        primaryUsedPct: codexBlocked ? 100 : 10,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 60_000) / 1000),
        secondaryUsedPct: 10,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>(opts: any) {
      turnCall += 1;
      if (turnCall === 1) {
        // Stay pending until user presses Stop
        return new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('Turn cancelled by user')), { once: true });
        });
      }
      const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'New prompt succeeded!', delegation: null };
      return { turnId: 't2', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: { async listModels() { return []; }, async runHelium() { throw new Error('unused'); } },
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('First prompt', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');

    // Pool recovers and user resumes Astra turn (which stays in-flight)
    codexBlocked = false;
    const resumePromise = orchestrator.retryWaitingQuota();
    for (let i = 0; i < 6 && turnCall === 0; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.equal(orchestrator.getStateSnapshot().phase, 'astra_planning');

    // Press Stop while resumed Astra turn is actively running!
    orchestrator.cancelActiveRun();
    await resumePromise;

    assert.equal(orchestrator.getStateSnapshot().phase, 'idle', 'Phase must NOT remain stuck in astra_planning');

    // Chat must immediately accept a new prompt
    await orchestrator.handleUserPrompt('Second prompt', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.ok(orchestrator.getStateSnapshot().timeline.some((e) => e.markdown.includes('New prompt succeeded!')));
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Resetting session while approval finalization is pending prevents old approval from mutating new chat (R2 #2)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-finalize-race-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let resolveFinalize!: () => void;
  let notifyFinalizeStarted!: () => void;
  const finalizeStarted = new Promise<void>((resolve) => { notifyFinalizeStarted = resolve; });

  const origFinalize = store.finalizeTask.bind(store);
  store.finalizeTask = async (params) => {
    await new Promise<void>((resolve) => {
      resolveFinalize = resolve;
      notifyFinalizeStarted();
    });
    return origFinalize(params);
  };

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread(opts) { return opts.ephemeral ? 't-sol' : 't-astra'; },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 't-sol') {
        const v = makeApproveVerdict('STALE_APPROVAL_MUST_NOT_LEAK');
        return { turnId: 't-rev', rawText: JSON.stringify(v), parsed: v as T, durationMs: 5 };
      }
      const plan = makePlanOutput('Finalize race');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      return { conversationId: 'h-1', status: 'SUCCESS', responseText: 'Done.', durationSeconds: 0.5, stepsSummary: [] };
    },
    async runReview<T>() {
      const v = makeApproveVerdict('STALE_APPROVAL_MUST_NOT_LEAK');
      return { conversationId: 'r-1', rawText: JSON.stringify(v), parsed: v as T, durationSeconds: 0.5, totalTokens: 10 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    const runPromise = orchestrator.handleUserPrompt('Run task', tmpDir);
    await finalizeStarted;
    assert.ok(resolveFinalize, 'finalizeTask should be pending');

    // User switches to a new session while finalizeTask is awaiting
    orchestrator.resetSession();
    const newSessionId = orchestrator.getSessionId();

    // Now the stale finalizeTask resolves!
    resolveFinalize();
    await runPromise;

    assert.equal(orchestrator.getSessionId(), newSessionId);
    assert.equal(orchestrator.getStateSnapshot().timeline.length, 0, 'Stale approval must NOT appear in new session');
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Helium wait schedule includes temporarily blocked fallback pool and resumes when it recovers first (R2 #3)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-helium-wait-pool-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  const fourHourMs = 4 * 3600_000;
  const oneMinMs = 60_000;
  const heliumModelsCalled: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 10,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 10,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.8 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  // Pre-block Gemini for 4 hours and Claude for 1 minute (snapshot is stale 80%)
  usageManager.markPoolBlocked({
    poolId: 'antigravity_gemini',
    provider: 'antigravity',
    reason: 'Gemini 4h cooldown',
    resetsAtIso: new Date(clock.nowMs + fourHourMs).toISOString(),
    retryAfterMs: fourHourMs,
  });
  usageManager.markPoolBlocked({
    poolId: 'antigravity_claude',
    provider: 'antigravity',
    reason: 'Claude 1m cooldown',
    resetsAtIso: new Date(clock.nowMs + oneMinMs).toISOString(),
    retryAfterMs: oneMinMs,
  });

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread() { return 't-astra'; },
    async runTurn<T>() {
      const plan = makePlanOutput('Blocked Helium pools');
      return { turnId: 't1', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium(opts) {
      heliumModelsCalled.push(opts.model);
      return { conversationId: 'h-claude', status: 'SUCCESS', responseText: 'Completed on Claude.', durationSeconds: 0.5, stepsSummary: [] };
    },
    async runReview<T>() {
      const v = makeApproveVerdict('Approved!');
      return { conversationId: 'r-1', rawText: JSON.stringify(v), parsed: v as T, durationSeconds: 0.5, totalTokens: 10 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Implement feature', tmpDir);

    const wait = orchestrator.getStateSnapshot().quotaWait;
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
    assert.ok(wait);
    assert.ok(wait.affectedPools.includes('antigravity_claude'), 'Temporarily blocked Claude pool must be scheduled');
    assert.equal(
      Date.parse(wait.nextRetryAtIso),
      clock.now() + oneMinMs,
      'Must schedule for Claude 1-minute cooldown instead of Gemini 4-hour cooldown'
    );

    await clock.advanceBy(oneMinMs);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.deepEqual(heliumModelsCalled, ['claude-sonnet-5-5-high']);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Astra fallback failing delegation contract excludes that pool, tries Gemini planner, and does not redispatch invalid Claude planner (R2 #4 & #7)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-astra-incompat-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  const plannerModelsCalled: string[] = [];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: false,
        planType: 'plus',
        primaryUsedPct: 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 120_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() { throw new Error('unused'); },
    async runReview<T>(opts: any) {
      plannerModelsCalled.push(opts.model);
      if (opts.model.includes('sonnet')) {
        // Invalid structured delegation contract!
        return {
          conversationId: 'bad-claude',
          rawText: '{}',
          parsed: { mode: 'delegate_to_helium', chat_response: 'oops', delegation: null } as unknown as T,
          durationSeconds: 0.2,
          totalTokens: 10,
        };
      }
      // Valid structured contract from Gemini Neon fallback planner!
      const valid: AstraTurnOutput = { mode: 'chat_only', chat_response: 'Planned safely by Gemini fallback.', delegation: null };
      return { conversationId: 'good-gemini', rawText: JSON.stringify(valid), parsed: valid as T, durationSeconds: 0.3, totalTokens: 20 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: {
      async listModels() { return []; },
      async startThread() { return 't-astra'; },
      async runTurn() { throw new Error('codex exhausted'); },
      dispose() {},
    },
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Plan something', tmpDir);

    assert.deepEqual(plannerModelsCalled, ['claude-sonnet-5-5-medium', 'gemini-4-neon-medium']);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');

    // Verify telemetry recorded the actual fallback provider/model/stage/outcome (R2 #7)
    const bundle = await store.exportBundle();
    const agentTurns = bundle.agentTurns as Array<Record<string, any>>;
    assert.equal(agentTurns.length, 1);
    assert.equal(agentTurns[0].stage, 'astra_planning');
    assert.equal(agentTurns[0].provider, 'antigravity');
    assert.equal(agentTurns[0].model_id, 'gemini-4-neon-medium');
    assert.equal(Number(agentTurns[0].used_fallback), 1);
    assert.equal(agentTurns[0].outcome, 'chat_only');
    // Verification counters MUST remain 0!
    assert.equal((bundle.summary as any).totalSolReviews, 0);
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Reviewer follow-up fallback records actual provider/model in agentTurns without incrementing verification counters (R2 #7)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-followup-tel-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let codexAvailable = true;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: codexAvailable,
        planType: 'plus',
        primaryUsedPct: codexAvailable ? 15 : 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 15,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread(opts) { return opts.ephemeral ? 't-sol-1' : 't-astra-1'; },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 't-astra-1') {
        const plan = makePlanOutput('Followup telemetry');
        return { turnId: 'ta', rawText: JSON.stringify(plan), parsed: plan as T, durationMs: 5 };
      }
      const rej = makeRejectVerdict('Original Sol rejection');
      return { turnId: 'tr', rawText: JSON.stringify(rej), parsed: rej as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium() {
      return { conversationId: 'h-1', status: 'SUCCESS', responseText: 'Edited.', durationSeconds: 0.4, stepsSummary: [] };
    },
    async runReview<T>() {
      return { conversationId: 'fu-sonnet', rawText: 'Sonnet follow-up reply.', parsed: 'Sonnet follow-up reply.' as T, durationSeconds: 0.3, totalTokens: 15 };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'sol', // Initial review runs on Sol
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/app.ts'], statusShort: ' M src/app.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Do task', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');

    // Now Codex goes down -> follow-up falls back to Claude Sonnet!
    codexAvailable = false;
    await orchestrator.handleIntervention('sol', 'Explain the issue');
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');

    const bundle = await store.exportBundle();
    assert.equal((bundle.summary as any).totalSolReviews, 1, 'Follow-up must NOT increment verification review count');
    const agentTurns = bundle.agentTurns as Array<Record<string, any>>;
    const followupTurn = agentTurns.find((t) => t.stage === 'sol_followup');
    assert.ok(followupTurn, 'sol_followup must be recorded in agentTurns');
    assert.equal(followupTurn.provider, 'antigravity');
    assert.equal(followupTurn.model_id, 'claude-sonnet-5-5-medium');
    assert.equal(Number(followupTurn.used_fallback), 1);
    assert.equal(followupTurn.outcome, 'answered');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('With empty unverified Antigravity catalog, recovery enters waiting instead of dispatching hardcoded model IDs (R2 #6)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-unverified-cat-'));
  const store = new TelemetryStore(tmpDir);
  const clock = new DeterministicClock();
  let agyDispatches = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: false,
        planType: 'plus',
        primaryUsedPct: 100,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 120_000) / 1000),
        secondaryUsedPct: 10,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const orchestrator = new AgentBridgeOrchestrator({
    codex: {
      async listModels() { return []; },
      async startThread() { return 't-astra'; },
      async runTurn() { throw new Error('exhausted'); },
      dispose() {},
    },
    helium: {
      async listModels() { return []; },
      async runHelium() { agyDispatches += 1; throw new Error('must not dispatch'); },
      async runReview() { agyDispatches += 1; throw new Error('must not dispatch'); },
    },
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }), // Empty unverified catalog!
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await orchestrator.handleUserPrompt('Hello', tmpDir);
    assert.equal(agyDispatches, 0, 'Must NOT dispatch hardcoded Antigravity model IDs without verified catalog');
    assert.equal(orchestrator.getStateSnapshot().phase, 'waiting_for_quota');
  } finally {
    orchestrator.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Above-high model variants are excluded from reviewer selection (including pinned) and Astra planning fallback', async () => {
  const clock = new DeterministicClock();
  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 30,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const snap = await usageManager.getQuotaSnapshot(true);

  // 1. Catalog has ONLY neon xhigh + sonnet high -> pinned neon MUST fail over to sonnet (not pick xhigh or unverified neon-high)
  const onlyNeonXhighCatalog: DiscoveredModel[] = [
    { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', provider: 'antigravity' },
  ];
  assert.equal(
    usageManager.resolveReviewerModelForFamily({
      family: 'neon',
      effort: 'high',
      configuredSolModel: 'gpt-6.2-sol',
      discoveredAntigravityModels: onlyNeonXhighCatalog,
      requireVerifiedCatalog: false,
    }),
    null,
    'Neon with only xhigh variant must return null even when requireVerifiedCatalog is false'
  );
  const pinnedNeon = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'medium',
    strategy: 'neon',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: onlyNeonXhighCatalog,
    nowMs: clock.now(),
  });
  assert.ok(pinnedNeon);
  assert.equal(pinnedNeon.family, 'sonnet');
  assert.equal(pinnedNeon.modelId, 'claude-sonnet-5-5-high');

  // 2. Display-name XHigh variant is also excluded even without -xhigh suffix in ID
  const mixedNeonCatalog: DiscoveredModel[] = [
    { id: 'gemini-4-neon-default', displayName: 'Gemini Neon (XHigh)', provider: 'antigravity' },
    { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)', provider: 'antigravity' },
    { id: 'gemini-4-neon-max', displayName: 'Gemini Neon (Max)', provider: 'antigravity' },
    { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)', provider: 'antigravity' },
  ];
  const neonPicked = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'high',
    strategy: 'neon',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: mixedNeonCatalog,
    nowMs: clock.now(),
  });
  assert.ok(neonPicked);
  assert.equal(neonPicked.modelId, 'gemini-4-neon-medium');
  assert.equal(neonPicked.displayLabel, 'Gemini Neon (Medium)');

  // 3. Pinned Sol with above-high model ID fails over to eligible Antigravity reviewer instead of dispatching xhigh
  const solFailover = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'high',
    strategy: 'sol',
    configuredSolModel: 'gpt-6.2-sol-xhigh',
    discoveredAntigravityModels: mixedNeonCatalog,
    nowMs: clock.now(),
  });
  assert.ok(solFailover);
  assert.equal(solFailover.family, 'neon');
  assert.equal(solFailover.modelId, 'gemini-4-neon-medium');

  // 4. Astra planning fallback excludes above-high variants even when they would score higher
  const planAlt = usageManager.findAlternativePlanningModel({
    requestedEffort: 'high',
    discoveredModels: [
      { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)', provider: 'antigravity' },
      { id: 'claude-sonnet-5-5-max', displayName: 'Claude Sonnet 5.5 (Max)', provider: 'antigravity' },
      { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', provider: 'antigravity' },
    ],
    snapshot: snap,
    nowMs: clock.now(),
  });
  assert.ok(planAlt);
  assert.equal(planAlt.modelId, 'gemini-helium-high');

  const planOnlyAboveHigh = usageManager.findAlternativePlanningModel({
    requestedEffort: 'high',
    discoveredModels: [
      { id: 'gemini-4-neon-xhigh', displayName: 'Gemini Neon (XHigh)', provider: 'antigravity' },
      { id: 'claude-sonnet-5-5-extra-high', displayName: 'Claude Sonnet 5.5 (Extra High)', provider: 'antigravity' },
    ],
    snapshot: snap,
    nowMs: clock.now(),
  });
  assert.equal(planOnlyAboveHigh, null);

  // 5. Unrelated Helium coding fallback remains intact and can still pick xhigh models from another pool
  const heliumAlt = usageManager.findAlternativeHeliumModel({
    currentModel: 'gemini-helium-high',
    discoveredModels: [
      { id: 'claude-sonnet-5-5-xhigh', displayName: 'Claude Sonnet 5.5 (XHigh)', provider: 'antigravity' },
    ],
    snapshot: snap,
    nowMs: clock.now(),
  });
  assert.ok(heliumAlt);
  assert.equal(heliumAlt.modelId, 'claude-sonnet-5-5-xhigh');
});

test('Custom reviewerPriorityOrder governs preview, initial review, failover, and Helium fallback carries final summary instructions when review is skipped', async () => {
  const clock = new DeterministicClock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-priority-failover-'));
  const store = new TelemetryStore(dir);
  const reviewSequence: string[] = [];
  const heliumRuns: Array<{ model: string; prompt: string }> = [];
  let reviewPassEnabled = true;
  let neonThrowsQuota = true;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 20, // 80% rem
        primaryWindowMins: 300,
        primaryResetsAtUnix: null,
        secondaryUsedPct: 20, // 80% rem
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: null,
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const codex: ICodexDriver = {
    async listModels() { return []; },
    async startThread(opts) { return opts.ephemeral ? 'sol-thread' : 'astra-thread'; },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 'astra-thread') {
        const out: AstraTurnOutput = {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating.',
          delegation: {
            task_title: 'Priority test',
            review_needed: true,
            review_reason: 'Standard feature.',
            helium_instructions: {
              objective: 'Implement feature',
              target_files: ['src/f.ts'],
              invariants_to_preserve: [],
              verification_commands: ['npm test'],
            },
            sol_verification: { effort: 'medium', must_verify: ['Check f'], summary_instructions: 'Done.' },
          },
        };
        return { turnId: 'ta', rawText: '', parsed: out as T, durationMs: 5 };
      }
      reviewSequence.push(`codex:${opts.model}`);
      const v: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'Approved by Sol fallback per priority order.',
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return { turnId: 'ts', rawText: '', parsed: v as T, durationMs: 5 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() { return DISCOVERED_AGY_MODELS; },
    async runHelium(opts) {
      heliumRuns.push({ model: opts.model, prompt: opts.prompt });
      if (!reviewPassEnabled && heliumRuns.length === 2) {
        return {
          conversationId: null,
          status: 'FAILED',
          responseText: '',
          durationSeconds: 0.2,
          stepsSummary: [],
          quotaExhausted: {
            poolId: 'antigravity_gemini',
            provider: 'antigravity',
            reason: 'Gemini 429 quota exceeded',
            resetsAtIso: null,
            retryAfterMs: 60_000,
          },
        };
      }
      return {
        conversationId: `h-${heliumRuns.length}`,
        status: 'SUCCESS',
        responseText: 'Completed with fallback summary.',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
    async runReview<T>(opts: any) {
      reviewSequence.push(`agy:${opts.model}`);
      if (neonThrowsQuota && /neon/i.test(opts.model)) {
        throw new QuotaExhaustedError({
          poolId: 'antigravity_gemini',
          provider: 'antigravity',
          reason: 'Neon 429 rate limit',
          resetsAtIso: null,
          retryAfterMs: 60_000,
        });
      }
      const v: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'Approved by agy reviewer.',
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return { conversationId: 'r1', rawText: '', parsed: v as T, durationSeconds: 1, totalTokens: 100 };
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled,
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['neon', 'sol', 'sonnet'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: DISCOVERED_AGY_MODELS }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/f.ts'], statusShort: '', diffText: '+f', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    await usageManager.getQuotaSnapshot(true);
    // Preview routing MUST follow neon -> sol -> sonnet
    assert.equal(orch.getStateSnapshot().previewRouting?.family, 'neon');

    // Initial review picks Neon, Neon hits quota -> falls back to SOL (NOT Sonnet!)
    await orch.handleUserPrompt('Run priority test', dir);
    assert.deepEqual(reviewSequence, ['agy:gemini-4-neon-medium', 'codex:gpt-6.2-sol']);
    assert.equal(orch.getStateSnapshot().phase, 'idle');

    // Review disabled + Helium hits quota on primary -> coding fallback receives final summary instructions & completes without review
    usageManager.clearPoolBlock('antigravity_gemini');
    reviewPassEnabled = false;
    await orch.handleUserPrompt('Run fallback summary test', dir);
    assert.equal(reviewSequence.length, 2, 'no reviewer called when review is disabled');
    assert.equal(heliumRuns.length, 3);
    assert.equal(heliumRuns[1].model, 'gemini-helium-high');
    assert.ok(heliumRuns[2].model.includes('sonnet'), 'Helium failed over to Claude coding model');
    assert.ok(
      heliumRuns[2].prompt.includes('Final User-Facing Summary (No Independent Review)'),
      'coding fallback must also receive final user-facing summary instructions'
    );
    assert.equal(orch.getStateSnapshot().phase, 'idle');
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity catalog selection prefers requested tier over hardcoded Neon High, avoids silent escalation, and represents fixed/only-higher capabilities honestly', async () => {
  const clock = new DeterministicClock();
  let codexUsed5h = 20;
  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: codexUsed5h,
        primaryWindowMins: 300,
        primaryResetsAtUnix: null,
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: null,
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.01 }, // Force Neon/Sol
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  const snap = await usageManager.getQuotaSnapshot(true);

  // 1. Non-hardcoded Neon Medium variant beats hardcoded Neon High when requesting medium
  const neonCustomMed = usageManager.resolveReviewerModelForFamily({
    family: 'neon',
    effort: 'medium',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
      { id: 'gemini-4.1-neon-med', displayName: 'Gemini 4.1 Neon (Medium)', provider: 'antigravity' },
    ],
  });
  assert.ok(neonCustomMed);
  assert.equal(neonCustomMed.modelId, 'gemini-4.1-neon-med');
  assert.equal(neonCustomMed.effectiveEffort, 'medium');
  assert.equal(neonCustomMed.effortMode, 'exact');

  // 2. When medium is missing and catalog has [low, high], pick low (never silently escalate to high)
  const neonDowngraded = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'medium',
    strategy: 'neon',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
      { id: 'gemini-4-neon-low', displayName: 'Gemini Neon (Low)', provider: 'antigravity' },
    ],
    nowMs: clock.now(),
  });
  assert.ok(neonDowngraded);
  assert.equal(neonDowngraded.modelId, 'gemini-4-neon-low');
  assert.equal(neonDowngraded.effort, 'low');
  assert.equal(neonDowngraded.requestedEffort, 'medium');
  assert.equal(neonDowngraded.effortMode, 'downgraded');
  assert.match(neonDowngraded.reason, /used lower tier low/);

  // 3. When low is missing and catalog has [untagged/fixed, high], pick untagged instead of escalating to high
  const neonFixed = usageManager.resolveReviewerModelForFamily({
    family: 'neon',
    effort: 'low',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
      { id: 'gemini-4-neon', displayName: 'Gemini Neon', provider: 'antigravity' },
    ],
  });
  assert.ok(neonFixed);
  assert.equal(neonFixed.modelId, 'gemini-4-neon');
  assert.equal(neonFixed.effortMode, 'fixed');
  assert.match(neonFixed.effortNote || '', /fixed\/unspecified effort/);

  // 4. When ONLY higher variant (high) exists in family, report effort='high' and higher_only honestly
  const neonOnlyHigh = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: snap,
    requestedEffort: 'medium',
    strategy: 'neon',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredAntigravityModels: [
      { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
    ],
    nowMs: clock.now(),
  });
  assert.ok(neonOnlyHigh);
  assert.equal(neonOnlyHigh.modelId, 'gemini-4-neon-high');
  assert.equal(neonOnlyHigh.effort, 'high');
  assert.equal(neonOnlyHigh.requestedEffort, 'medium');
  assert.equal(neonOnlyHigh.effortMode, 'higher_only');
  assert.match(neonOnlyHigh.reason, /unavailable in catalog/);

  // 5. Codex Sol with fixed single effort tier reports fixed mode & actual tier honestly
  const solFixed = usageManager.resolveReviewerModelForFamily({
    family: 'sol',
    effort: 'high',
    configuredSolModel: 'gpt-6.2-sol',
    discoveredCodexModels: [
      { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'codex', efforts: ['medium'] },
    ],
  });
  assert.ok(solFixed);
  assert.equal(solFixed.effectiveEffort, 'medium');
  assert.equal(solFixed.effortMode, 'fixed');
  assert.match(solFixed.effortNote || '', /fixed effort \(medium; requested high\)/);

  // 6. Quota-driven reduction still throttles Sol high -> medium in conservation mode
  codexUsed5h = 85; // 15% rem <= 25% reserve
  const tightSnap = await usageManager.getQuotaSnapshot(true);
  const solThrottled = usageManager.selectEligibleReviewerFromSnapshot({
    snapshot: tightSnap,
    requestedEffort: 'high',
    strategy: 'auto',
    reviewerPriorityOrder: ['sol', 'neon', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
    thresholds: { neonMin5hForHeliumReservePct: 95 }, // Force Sol conservation tier
    nowMs: clock.now(),
  });
  assert.ok(solThrottled);
  assert.equal(solThrottled.family, 'sol');
  assert.equal(solThrottled.effort, 'medium');
  assert.equal(solThrottled.requestedEffort, 'high');
  assert.equal(solThrottled.effortMode, 'downgraded');
  assert.match(solThrottled.reason, /throttled high -> medium/);
});

test('Confirmed Codex exhaustion/block skips alternate Codex throttle planner (shared pool) and wait retry resolves live reserve vs recovered primary', async () => {
  const clock = new DeterministicClock();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-throttle-quota-'));
  const store = new TelemetryStore(tmpDir);

  let codexUsed5h = 99; // 1% rem -> confirmed exhausted!
  let codexUsedWk = 30; // 70% rem
  const codexResetUnix = Math.floor((clock.nowMs + 60_000) / 1000);
  const codexCalls: Array<{ model?: string; effort?: string }> = [];
  let agyPlanCalls = 0;

  const codexCatalog: DiscoveredModel[] = [
    { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'codex', efforts: ['low', 'medium', 'high'] },
  ];

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: codexUsed5h,
        primaryWindowMins: 300,
        primaryResetsAtUnix: codexResetUnix,
        secondaryUsedPct: codexUsedWk,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clock.nowMs + 86_400_000) / 1000),
      }),
      readAntigravityUsage: async () => [
        { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.01, reset_time: new Date(clock.nowMs + 120_000).toISOString() }, { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 }] },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.01, reset_time: new Date(clock.nowMs + 120_000).toISOString() }, { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 }] },
      ],
    },
    { now: clock.now }
  );

  const orch = new AgentBridgeOrchestrator({
    codex: {
      async listModels() { return codexCatalog; },
      async startThread() { return 'astra-thr-1'; },
      async runTurn<T>(opts: any) {
        codexCalls.push({ model: opts.model, effort: opts.effort });
        const out: AstraTurnOutput = { mode: 'chat_only', chat_response: 'Planned on Codex.', delegation: null };
        return { turnId: `t-${codexCalls.length}`, rawText: '', parsed: out as T, durationMs: 5 };
      },
      dispose() {},
    },
    helium: {
      async listModels() { return DISCOVERED_AGY_MODELS; },
      async runHelium() {
        return { conversationId: 'h1', status: 'SUCCESS', responseText: 'ok', durationSeconds: 1, stepsSummary: [] };
      },
      async runReview<T>() {
        agyPlanCalls += 1;
        throw new Error('Should not run Antigravity when all pools exhausted');
      },
    },
    telemetry: store,
    usageManager,
    getDiscoveredModels: () => ({ codexModels: codexCatalog, heliumModels: DISCOVERED_AGY_MODELS }),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      astraThrottleMode: 'alternate_model',
      astraThrottleModel: 'gpt-6.2-sol',
      astraThrottleEffort: 'high',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: true,
      reviewerEffort: 'medium',
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  try {
    // 1. Codex confirmed exhausted -> MUST enter waiting_for_quota without calling gpt-6.2-sol!
    await orch.handleUserPrompt('Plan while Codex exhausted', tmpDir);
    assert.equal(orch.getStateSnapshot().phase, 'waiting_for_quota');
    assert.equal(codexCalls.length, 0, 'alternate Codex planner shares exhausted pool and must NOT be dispatched');
    assert.equal(agyPlanCalls, 0);
    assert.equal(orch.getStateSnapshot().codexPoolExhausted, true);

    // 2. Codex recovers to 20% rem (usable, at/below 25% reserve) -> auto-resume selects gpt-6.2-sol at high!
    codexUsed5h = 80;
    await clock.advanceBy(61_000);
    assert.equal(orch.getStateSnapshot().phase, 'idle');
    assert.deepEqual(codexCalls, [{ model: 'gpt-6.2-sol', effort: 'high' }]);

    // 3. Codex fully recovers above both thresholds -> next turn restores gpt-6.3-astra at medium!
    codexUsed5h = 20;
    await orch.handleUserPrompt('Follow-up after full recovery', tmpDir);
    assert.deepEqual(codexCalls, [
      { model: 'gpt-6.2-sol', effort: 'high' },
      { model: 'gpt-6.3-astra', effort: 'medium' },
    ]);
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Project memory and task record continuity survive reviewer cross-family failover and follow-up fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-mem-failover-'));
  const store = new TelemetryStore(tmpDir);
  const projectMemory = new ProjectMemoryStore(tmpDir);
  projectMemory.addEntry(tmpDir, {
    category: 'decision',
    text: 'Do not break public CLI flags.',
  });

  const reviewPrompts: string[] = [];
  let sonnetHit = false;
  let neonCallCount = 0;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 10,
        primaryWindowMins: 300,
        primaryResetsAtUnix: null,
        secondaryUsedPct: 10,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: null,
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '', window: '5h', remaining_fraction: 0.9 },
            { id: '3p-weekly', name: '', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '', window: '5h', remaining_fraction: 0.9 },
            { id: 'gemini-weekly', name: '', window: 'weekly', remaining_fraction: 0.9 },
          ],
        },
      ],
    }
  );

  const codex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread() {
      return 'astra-mf';
    },
    async runTurn<T>() {
      const out: AstraTurnOutput = {
        mode: 'delegate_to_helium',
        chat_response: 'Delegating.',
        delegation: {
          task_title: 'Preserve CLI flags',
          review_needed: true,
          review_reason: 'Public contract.',
          helium_instructions: {
            objective: 'Add new option without removing old flags.',
            target_files: ['src/cli.ts'],
            invariants_to_preserve: ['Keep --verbose'],
            verification_commands: ['npm test'],
          },
          sol_verification: {
            effort: 'medium',
            must_verify: ['Legacy flags still parse'],
            summary_instructions: 'Summarize.',
          },
        },
      };
      return { turnId: 'a1', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() {
      return [
        { id: 'gemini-helium-high', displayName: 'Helium High', provider: 'antigravity' },
        { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 Medium', provider: 'antigravity' },
        { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon Medium', provider: 'antigravity' },
      ];
    },
    async runHelium() {
      return {
        conversationId: 'h-mf',
        status: 'SUCCESS',
        responseText: 'Implemented flag. npm test passed.',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
    async runReview<T>(opts: any) {
      reviewPrompts.push(opts.prompt);
      if (opts.model.includes('sonnet')) {
        sonnetHit = true;
        throw new QuotaExhaustedError({
          poolId: 'antigravity_claude',
          provider: 'antigravity',
          reason: '429 rate limit exceeded',
          resetsAtIso: null,
          retryAfterMs: 60_000,
        });
      }
      neonCallCount += 1;
      if (neonCallCount === 1) {
        const reject = makeRejectVerdict('Legacy --verbose dropped');
        return {
          conversationId: 'neon-mf-1',
          rawText: JSON.stringify(reject),
          parsed: reject as T,
          durationSeconds: 1,
          totalTokens: 10,
        };
      }
      return {
        conversationId: 'neon-mf-1',
        rawText: 'Verified --verbose was dropped in parser.',
        parsed: 'Verified --verbose was dropped in parser.' as T,
        durationSeconds: 1,
        totalTokens: 10,
      };
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry: store,
    usageManager,
    projectMemoryStore: projectMemory,
    getPrompt: (role) => (role === 'reviewer' ? 'SHARED-FAILOVER-REVIEWER-RULES' : role.toUpperCase()),
    getDiscoveredModels: () => ({
      codexModels: [{ id: 'gpt-6.2-sol', displayName: 'Sol', provider: 'codex' }],
      heliumModels: [
        { id: 'gemini-helium-high', displayName: 'Helium High', provider: 'antigravity' },
        { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 Medium', provider: 'antigravity' },
        { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon Medium', provider: 'antigravity' },
      ],
    }),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({
        cwd,
        isGitRepo: true,
        hasHeadCommit: true,
        fileDigests: new Map(),
        hadDirtyFiles: false,
      }),
      captureDelta: async () => ({
        changedFiles: ['src/cli.ts'],
        statusShort: 'M src/cli.ts',
        diffText: '+option',
        untrackedSnapshots: [],
        hadPreExistingDirtyFiles: false,
      }),
    },
  });

  try {
    await orch.handleUserPrompt('Add CLI flag', tmpDir);
    assert.equal(sonnetHit, true);
    assert.equal(orch.getStateSnapshot().phase, 'awaiting_intervention');
    // Both attempted Sonnet and Neon failover received the exact same shared reviewer prompt
    assert.ok(reviewPrompts[0].startsWith('SHARED-FAILOVER-REVIEWER-RULES'));
    assert.ok(reviewPrompts[1].startsWith('SHARED-FAILOVER-REVIEWER-RULES'));
    // Neon failover received project memory, acceptance criteria, and helium_reported test provenance
    assert.ok(reviewPrompts[1].includes('Do not break public CLI flags.'));
    assert.ok(reviewPrompts[1].includes('Legacy flags still parse'));
    assert.ok(reviewPrompts[1].includes('helium_reported'));

    // Follow-up also receives quoted project memory + finding continuity + read-only Q&A framing
    await orch.handleIntervention('sol', 'Why did it fail?');
    assert.ok(reviewPrompts[2].includes('Do not break public CLI flags.'));
    assert.ok(reviewPrompts[2].includes('Legacy --verbose dropped'));
    assert.match(reviewPrompts[2], /Read-Only Q&A/i);
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('UsageJournal: two independent collectors exclude same-pool overlaps, retain different pools, handle incomplete/stale records, and preserve zero deltas', () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-usage-journal-'));
  const baseMs = Date.parse('2026-12-23T10:00:00.000Z');
  const future5h = new Date(baseMs + 4 * 3600_000).toISOString();
  const futureWk = new Date(baseMs + 5 * 86_400_000).toISOString();

  const makeSnap = (
    poolId: 'codex' | 'antigravity_claude' | 'antigravity_gemini',
    provider: 'codex' | 'antigravity',
    fetchedAtMs: number,
    rem5h: number | null,
    remWk: number | null,
    opts?: { reset5h?: string | null; resetWk?: string | null; bucket5h?: string; bucketWk?: string; dur5h?: number; durWk?: number; valid5h?: boolean; validWk?: boolean; accountKey?: string | null }
  ) => ({
    poolId,
    provider,
    fetchedAtMs,
    accountKey: opts?.accountKey ?? null,
    fiveHour: {
      valid: opts?.valid5h ?? rem5h !== null,
      remainingPct: rem5h,
      resetsAtIso: opts?.reset5h !== undefined ? opts.reset5h : future5h,
      windowDurationMins: opts?.dur5h ?? 300,
      bucketId: opts?.bucket5h ?? (poolId === 'codex' ? 'codex-primary' : `${poolId}-5h`),
    },
    weekly: {
      valid: opts?.validWk ?? remWk !== null,
      remainingPct: remWk,
      resetsAtIso: opts?.resetWk !== undefined ? opts.resetWk : futureWk,
      windowDurationMins: opts?.durWk ?? 10080,
      bucketId: opts?.bucketWk ?? (poolId === 'codex' ? 'codex-secondary' : `${poolId}-wk`),
    },
  });

  try {
    const collectorA = new UsageJournal(storageDir, { collectorId: 'win-a', staleInFlightMs: 60_000 });
    const collectorB = new UsageJournal(storageDir, { collectorId: 'win-b', staleInFlightMs: 60_000 });

    // 1. Overlapping same-pool (codex): A finishes before B, B fails -> BOTH excluded (A from mean, B kept separate)
    const ovA = collectorA.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      effort: 'medium',
      startedAtMs: baseMs,
    });
    const ovB = collectorB.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'review',
      stage: 'sol_reviewing',
      modelId: 'gpt-6.2-sol',
      effort: 'medium',
      reviewerFamily: 'sol',
      startedAtMs: baseMs + 200,
    });
    collectorA.finalizeTurn(ovA, {
      outcome: 'success',
      endedAtMs: baseMs + 500,
      providerCallStartedAtMs: baseMs + 50,
      providerCallEndedAtMs: baseMs + 450,
      beforeSnapshot: makeSnap('codex', 'codex', baseMs + 20, 80, 90),
      afterSnapshot: makeSnap('codex', 'codex', baseMs + 480, 70, 88),
    });
    collectorB.finalizeTurn(ovB, {
      outcome: 'provider_error',
      endedAtMs: baseMs + 900,
      providerCallStartedAtMs: baseMs + 250,
      providerCallEndedAtMs: baseMs + 850,
      beforeSnapshot: makeSnap('codex', 'codex', baseMs + 220, 78, 90),
      afterSnapshot: null,
    });

    // 2. Different pools overlapping (codex vs antigravity_gemini) -> BOTH remain countable!
    const diffA = collectorA.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      effort: 'medium',
      startedAtMs: baseMs + 2_000,
    });
    const diffB = collectorB.beginTurn({
      poolId: 'antigravity_gemini',
      provider: 'antigravity',
      role: 'helium_coding',
      stage: 'helium_coding',
      modelId: 'gemini-helium-high',
      effort: 'high',
      startedAtMs: baseMs + 2_100,
    });
    collectorA.finalizeTurn(diffA, {
      outcome: 'success',
      endedAtMs: baseMs + 2_600,
      providerCallStartedAtMs: baseMs + 2_050,
      providerCallEndedAtMs: baseMs + 2_550,
      beforeSnapshot: makeSnap('codex', 'codex', baseMs + 2_020, 70, 88),
      afterSnapshot: makeSnap('codex', 'codex', baseMs + 2_580, 68, 87),
    });
    collectorB.finalizeTurn(diffB, {
      outcome: 'success',
      endedAtMs: baseMs + 2_700,
      providerCallStartedAtMs: baseMs + 2_150,
      providerCallEndedAtMs: baseMs + 2_650,
      beforeSnapshot: makeSnap('antigravity_gemini', 'antigravity', baseMs + 2_120, 60, 80),
      afterSnapshot: makeSnap('antigravity_gemini', 'antigravity', baseMs + 2_680, 60, 80), // legitimate zero delta!
    });

    // 3. Independent windows: 5h crosses reset, weekly valid -> 5h excluded, weekly counted!
    const resetRec = collectorA.beginTurn({
      poolId: 'antigravity_claude',
      provider: 'antigravity',
      role: 'review',
      stage: 'sol_reviewing',
      modelId: 'claude-sonnet-5-5-medium',
      effort: 'medium',
      reviewerFamily: 'sonnet',
      startedAtMs: baseMs + 5_000,
    });
    collectorA.finalizeTurn(resetRec, {
      outcome: 'success',
      endedAtMs: baseMs + 5_500,
      providerCallStartedAtMs: baseMs + 5_050,
      providerCallEndedAtMs: baseMs + 5_450,
      beforeSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 5_020, 40, 80, {
        reset5h: new Date(baseMs + 5_200).toISOString(), // reset passes before afterFetchedAtMs
        resetWk: futureWk,
      }),
      afterSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 5_480, 99, 77, {
        reset5h: new Date(baseMs + 5 * 3600_000).toISOString(),
        resetWk: futureWk,
      }),
    });

    // 4. Independent windows: 5h valid, weekly increasing remaining -> 5h counted, weekly excluded!
    const incRec = collectorA.beginTurn({
      poolId: 'antigravity_claude',
      provider: 'antigravity',
      role: 'review',
      stage: 'sol_reviewing',
      modelId: 'claude-sonnet-5-5-medium',
      effort: 'medium',
      reviewerFamily: 'sonnet',
      startedAtMs: baseMs + 6_000,
    });
    collectorA.finalizeTurn(incRec, {
      outcome: 'success',
      endedAtMs: baseMs + 6_500,
      providerCallStartedAtMs: baseMs + 6_050,
      providerCallEndedAtMs: baseMs + 6_450,
      beforeSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 6_020, 90, 77),
      afterSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 6_480, 86, 79),
    });

    // 5. Unknown reading on 5h, valid weekly on same sonnet group -> weekly adds to mean!
    const unkRec = collectorA.beginTurn({
      poolId: 'antigravity_claude',
      provider: 'antigravity',
      role: 'review',
      stage: 'sol_reviewing',
      modelId: 'claude-sonnet-5-5-medium',
      effort: 'medium',
      reviewerFamily: 'sonnet',
      startedAtMs: baseMs + 7_000,
    });
    collectorA.finalizeTurn(unkRec, {
      outcome: 'success',
      endedAtMs: baseMs + 7_500,
      providerCallStartedAtMs: baseMs + 7_050,
      providerCallEndedAtMs: baseMs + 7_450,
      beforeSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 7_020, null, 75, { valid5h: false }),
      afterSnapshot: makeSnap('antigravity_claude', 'antigravity', baseMs + 7_480, 80, 74),
    });

    // 6. Active in-flight record on codex blocks a completed overlapping turn from being clean
    const activeInfl = collectorB.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      effort: 'medium',
      startedAtMs: baseMs + 10_000,
    });
    const blockedByInfl = collectorA.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      effort: 'medium',
      startedAtMs: baseMs + 10_100,
    });
    collectorA.finalizeTurn(blockedByInfl, {
      outcome: 'success',
      endedAtMs: baseMs + 10_500,
      providerCallStartedAtMs: baseMs + 10_150,
      providerCallEndedAtMs: baseMs + 10_450,
      beforeSnapshot: makeSnap('codex', 'codex', baseMs + 10_120, 68, 87),
      afterSnapshot: makeSnap('codex', 'codex', baseMs + 10_480, 60, 85),
    });

    // 7. After staleInFlightMs elapses, a turn strictly AFTER the crashed window is clean again!
    const afterStale = collectorA.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      effort: 'medium',
      startedAtMs: baseMs + 80_000,
    });
    collectorA.finalizeTurn(afterStale, {
      outcome: 'success',
      endedAtMs: baseMs + 80_500,
      providerCallStartedAtMs: baseMs + 80_050,
      providerCallEndedAtMs: baseMs + 80_450,
      beforeSnapshot: makeSnap('codex', 'codex', baseMs + 80_020, 60, 85),
      afterSnapshot: makeSnap('codex', 'codex', baseMs + 80_480, 56, 83),
    });
    assert.ok(activeInfl);

    // While active (at baseMs + 11_000), afterStale hasn't happened yet; active in-flight is counted.
    const liveSummary = collectorA.getSummary(baseMs + 11_000);
    assert.equal(liveSummary.activeInFlightCount, 1);
    const liveAstra = liveSummary.groups.find((g) => g.modelId === 'gpt-6.3-astra' && g.role === 'astra_planning')!;
    // diffA (2 pp 5h, 1 pp wk) is clean; ovA and blockedByInfl are excluded as overlap; afterStale overlaps active in-flight at t=11s!
    assert.equal(liveAstra.fiveHour.sampleCount, 1);
    assert.equal(liveAstra.fiveHour.meanDeltaPct, 2);
    assert.equal(liveAstra.overlapExcludedTurns, 3);

    // Once stale window passes (baseMs + 10_000 + 60_000 = 70_000), at baseMs + 85_000:
    const summary = collectorB.getSummary(baseMs + 85_000);
    assert.equal(summary.activeInFlightCount, 0);
    assert.equal(summary.incompleteRecordCount, 1);

    const astraGroup = summary.groups.find((g) => g.modelId === 'gpt-6.3-astra' && g.role === 'astra_planning')!;
    assert.equal(astraGroup.successTurns, 4);
    assert.equal(astraGroup.overlapExcludedTurns, 2); // ovA + blockedByInfl
    assert.equal(astraGroup.incompleteTurns, 1); // crashed activeInfl
    assert.equal(astraGroup.fiveHour.sampleCount, 2); // diffA (2) + afterStale (4) -> mean 3
    assert.equal(astraGroup.fiveHour.meanDeltaPct, 3);
    assert.equal(astraGroup.weekly.meanDeltaPct, 1.5); // diffA (1) + afterStale (2) -> mean 1.5

    const solErrorGroup = summary.groups.find((g) => g.modelId === 'gpt-6.2-sol' && g.role === 'review')!;
    assert.equal(solErrorGroup.providerErrorTurns, 1);
    assert.equal(solErrorGroup.successTurns, 0);
    assert.equal(solErrorGroup.fiveHour.sampleCount, 0);
    assert.equal(solErrorGroup.fiveHour.meanDeltaPct, null);

    const geminiGroup = summary.groups.find((g) => g.modelId === 'gemini-helium-high')!;
    assert.equal(geminiGroup.fiveHour.sampleCount, 1);
    assert.equal(geminiGroup.fiveHour.zeroDeltaCount, 1);
    assert.equal(geminiGroup.fiveHour.meanDeltaPct, 0);
    assert.equal(geminiGroup.weekly.meanDeltaPct, 0);

    const sonnetGroup = summary.groups.find((g) => g.modelId === 'claude-sonnet-5-5-medium')!;
    assert.equal(sonnetGroup.fiveHour.sampleCount, 1); // incRec (4 pp)
    assert.equal(sonnetGroup.fiveHour.meanDeltaPct, 4);
    assert.equal(sonnetGroup.fiveHour.excludedResetOrMismatch, 1);
    assert.equal(sonnetGroup.fiveHour.excludedUnknown, 1);
    assert.equal(sonnetGroup.weekly.sampleCount, 2); // resetRec (3 pp) + unkRec (1 pp) -> mean 2
    assert.equal(sonnetGroup.weekly.meanDeltaPct, 2);
    assert.equal(sonnetGroup.weekly.excludedIncreasing, 1);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('ActiveUsageManager.readFreshPoolMeasurement bypasses cache and inflight coalescing, rejects synthetic/missing values, and respects timeout/abort', async () => {
  const clock = new DeterministicClock();
  let codexCalls = 0;
  let resolveSlow!: (v: any) => void;
  const slowPromise = new Promise<any>((resolve) => {
    resolveSlow = resolve;
  });

  const mgr = new ActiveUsageManager(
    {
      readCodexRateLimits: () => {
        codexCalls += 1;
        if (codexCalls === 1) return slowPromise; // inflight call from getQuotaSnapshot
        return Promise.resolve({
          ordinaryUsageAllowed: true,
          planType: 'plus',
          primaryUsedPct: 22.5,
          primaryWindowMins: 300,
          primaryResetsAtUnix: Math.floor((clock.nowMs + 3600_000) / 1000),
          primaryValid: true,
          secondaryUsedPct: 0,
          secondaryWindowMins: 10080,
          secondaryResetsAtUnix: null,
          secondaryValid: false, // missing/invalid secondary must NOT synthesize 100% remaining
        });
      },
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            // Missing weekly bucket must NOT synthesize 100% remaining
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.75 },
          ],
        },
      ],
    },
    { now: clock.now }
  );

  // Start an in-flight getQuotaSnapshot call
  const inflightSnap = mgr.getQuotaSnapshot(true);
  // Fresh pool measurement MUST NOT coalesce into the inflight slowPromise!
  const codexMeas = await mgr.readFreshPoolMeasurement('codex', { timeoutMs: 500 });
  assert.ok(codexMeas);
  assert.equal(codexCalls, 2);
  assert.equal(codexMeas.fiveHour.valid, true);
  assert.equal(codexMeas.fiveHour.remainingPct, 77.5);
  assert.equal(codexMeas.weekly.valid, false);
  assert.equal(codexMeas.weekly.remainingPct, null);

  // Complete inflight call cleanly
  resolveSlow({
    ordinaryUsageAllowed: true,
    planType: 'plus',
    primaryUsedPct: 90,
    primaryWindowMins: 300,
    primaryResetsAtUnix: null,
    secondaryUsedPct: 90,
    secondaryWindowMins: 10080,
    secondaryResetsAtUnix: null,
  });
  await inflightSnap;

  // Missing Antigravity bucket -> invalid (no synthetic 100%)
  const gemMeas = await mgr.readFreshPoolMeasurement('antigravity_gemini', { timeoutMs: 500 });
  assert.ok(gemMeas);
  assert.equal(gemMeas.fiveHour.valid, true);
  assert.equal(gemMeas.fiveHour.remainingPct, 75);
  assert.equal(gemMeas.weekly.valid, false);
  assert.equal(gemMeas.weekly.remainingPct, null);

  // Slow provider bounded by timeout and abort
  const hungMgr = new ActiveUsageManager({
    readCodexRateLimits: () => new Promise(() => {}),
    readAntigravityUsage: () => new Promise(() => {}),
  });
  const t0 = Date.now();
  const timedOut = await hungMgr.readFreshPoolMeasurement('codex', { timeoutMs: 60 });
  assert.equal(timedOut, null);
  assert.ok(Date.now() - t0 < 500);

  const ac = new AbortController();
  const abPromise = hungMgr.readFreshPoolMeasurement('codex', { timeoutMs: 5000, signal: ac.signal });
  setTimeout(() => ac.abort(), 20);
  const aborted = await abPromise;
  assert.equal(aborted, null);
});

test('UsageJournal handles unavailable coordination, bounded retention, conservative account grouping, and metadata-only export', async () => {
  // 1. Unavailable coordination (storage path is a regular file)
  const tmpFile = path.join(os.tmpdir(), `agentbridge-journal-block-${Date.now()}`);
  fs.writeFileSync(tmpFile, 'not a dir', 'utf8');
  try {
    const blocked = new UsageJournal(tmpFile);
    assert.equal(
      blocked.beginTurn({
        poolId: 'codex',
        provider: 'codex',
        role: 'astra_planning',
        stage: 'astra_planning',
        modelId: 'gpt-6.3-astra',
      }),
      null
    );
    const s = blocked.getSummary();
    assert.equal(s.available, false);
    assert.ok(s.unavailableReason);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  // 2. Bounded retention, account grouping, and metadata-only TelemetryStore.exportBundle()
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-journal-meta-'));
  const store = new TelemetryStore(storageDir, { usageJournal: { maxRetainedRecords: 4 } });
  try {
    const j = store.getUsageJournal();
    const baseMs = Date.parse('2026-12-23T12:00:00.000Z');
    // Different known accounts do not overlap
    const acc1 = j.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      accountKey: 'acct-1',
      startedAtMs: baseMs,
    });
    const acc2 = j.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      accountKey: 'acct-2',
      startedAtMs: baseMs + 100,
    });
    j.finalizeTurn(acc1, { outcome: 'success', endedAtMs: baseMs + 500 });
    j.finalizeTurn(acc2, { outcome: 'success', endedAtMs: baseMs + 600 });
    const acctSummary = j.getSummary(baseMs + 700);
    assert.equal(acctSummary.excludedOverlapTotal, 0);

    // Unknown accountKey conservatively overlaps with known accountKey
    const unk = j.beginTurn({
      poolId: 'codex',
      provider: 'codex',
      role: 'astra_planning',
      stage: 'astra_planning',
      modelId: 'gpt-6.3-astra',
      accountKey: null,
      startedAtMs: baseMs + 150,
    });
    j.finalizeTurn(unk, { outcome: 'success', endedAtMs: baseMs + 300 });
    const consSummary = j.getSummary(baseMs + 700);
    assert.ok(consSummary.excludedOverlapTotal >= 2);
    assert.equal(consSummary.hasUnknownAccountScope, true);

    // Add more completed records to trigger bounded retention
    for (let i = 0; i < 6; i += 1) {
      const r = j.beginTurn({
        poolId: 'antigravity_gemini',
        provider: 'antigravity',
        role: 'helium_coding',
        stage: 'helium_coding',
        modelId: 'gemini-helium-high',
        startedAtMs: baseMs + 10_000 + i * 1_000,
      });
      j.finalizeTurn(r, { outcome: 'success', endedAtMs: baseMs + 10_500 + i * 1_000 });
    }
    j.prune(baseMs + 20_000);
    const pruned = j.getMetadataRecords(100);
    assert.equal(pruned.length, 4);

    // Verify metadata-only export contains modelQuotaUsage and no prompt/secret/diff keys
    const bundle = (await store.exportBundle()) as any;
    assert.ok(bundle.modelQuotaUsage);
    assert.equal(bundle.modelQuotaUsage.metadataOnly, true);
    assert.ok(Array.isArray(bundle.modelQuotaUsage.recentRecords));
    const serialized = JSON.stringify(bundle.modelQuotaUsage);
    assert.doesNotMatch(serialized, /userPrompt|diffText|transcript|apiKey|workspacePath/i);
  } finally {
    store.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('Quota recovery retains attached images in memory for Codex retry, never falls back to text-only Antigravity, and clears images on cancel', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-quota-img-'));
  const store = new TelemetryStore(storageDir);
  const pngRes = validateImageBuffer({
    bytes: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    ),
    name: 'retry-shot.png',
  });
  assert.ok(pngRes.ok);
  const image = pngRes.attachment;

  let codexExhausted = true;
  let antigravityFallbackCalls = 0;
  const codexCalls: Array<{ text: string; images?: any[] }> = [];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: !codexExhausted,
      planType: 'plus',
      primaryUsedPct: codexExhausted ? 100 : 10,
      primaryWindowMins: 300,
      primaryResetsAtUnix: Math.floor(Date.now() / 1000) + 60,
      secondaryUsedPct: 10,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: Math.floor(Date.now() / 1000) + 86400,
    }),
    readAntigravityUsage: async () => [
      {
        name: 'Claude',
        buckets: [
          { id: 'c5', name: '5h', window: '5h', remaining_fraction: 0.9 },
          { id: 'cw', name: 'weekly', window: 'weekly', remaining_fraction: 0.9 },
        ],
      },
    ],
  });

  const codex: ICodexDriver = {
    listModels: async () => [],
    startThread: async () => 'thr-qimg',
    runTurn: async (opts) => {
      codexCalls.push({ text: opts.text, images: opts.images });
      return {
        turnId: 't-ok',
        rawText: '{}',
        durationMs: 10,
        parsed: {
          mode: 'chat_only',
          chat_response: 'Got the retried image!',
          delegation: null,
        } as any,
      };
    },
    dispose: () => {},
  };

  const helium: IHeliumDriver = {
    listModels: async () => [],
    runHelium: async () => {
      throw new Error('should not run helium');
    },
    runReview: async () => {
      antigravityFallbackCalls += 1;
      throw new Error('text-only Antigravity fallback must NEVER run for image turns');
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    }),
    getDiscoveredModels: () => ({
      codexModels: [{ id: 'gpt-6.3-astra', displayName: 'Astra', provider: 'codex', inputModalities: ['text', 'image'] }],
      heliumModels: [{ id: 'claude-sonnet-5-5-medium', displayName: 'Sonnet', provider: 'antigravity' }],
    }),
    setTimer: () => ({} as any),
    clearTimer: () => {},
  });

  try {
    await orch.handleUserPrompt('Inspect this screenshot', storageDir, { images: [image] });
    assert.equal(antigravityFallbackCalls, 0);
    assert.equal(codexCalls.length, 0);
    assert.equal(orch.getStateSnapshot().phase, 'waiting_for_quota');
    assert.deepEqual(orch.getStateSnapshot().quotaWait?.affectedPools, ['codex']);
    assert.equal(orch.getStateSnapshot().quotaWait?.attachmentCount, 1);
    assert.match(orch.getStateSnapshot().quotaWait?.reason || '', /Antigravity fallback cannot receive image attachments/i);

    // Codex recovers -> retry sends the EXACT retained image to Codex!
    codexExhausted = false;
    await orch.retryWaitingQuota();
    assert.equal(antigravityFallbackCalls, 0);
    assert.equal(codexCalls.length, 1);
    assert.equal(codexCalls[0].images?.length, 1);
    assert.equal(codexCalls[0].images?.[0].base64Data, image.base64Data);
    assert.equal(orch.getStateSnapshot().phase, 'idle');

    // Cancel clears retained transient images immediately
    codexExhausted = true;
    await orch.handleUserPrompt('Cancel me', storageDir, { images: [image] });
    assert.equal(orch.getStateSnapshot().phase, 'waiting_for_quota');
    const pendingImagesBefore = (orch as any).pendingResume?.images;
    assert.equal(pendingImagesBefore?.length, 1);
    orch.cancelActiveRun();
    assert.equal((orch as any).pendingResume, null);
    assert.equal(pendingImagesBefore.length, 0);
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});
