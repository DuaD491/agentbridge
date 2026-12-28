import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureBaselineSnapshot, capturePostHeliumDelta } from '../src/drivers/gitSnapshot.js';
import { validateImageBuffer } from '../src/chat/imageAttachments.js';
import { ChatSessionStore } from '../src/sessions/chatSessionStore.js';
import {
  ASTRA_TURN_JSON_SCHEMA,
  clampAstraEffort,
  DEFAULT_ASTRA_THROTTLE_EFFORT,
  DEFAULT_ASTRA_THROTTLE_MODE,
  DEFAULT_ASTRA_THROTTLE_MODEL,
  isValidAstraTurnOutput,
  normalizeAstraThrottleEffort,
  normalizeAstraThrottleMode,
  normalizeReviewerEffort,
  parseHeliumReviewEscalation,
  resolveAstraReviewDecision,
  SOL_VERDICT_JSON_SCHEMA,
} from '../src/orchestrator/schemas.js';
import {
  AgentBridgeOrchestrator,
  BridgeConfig,
  ICodexDriver,
  IHeliumDriver,
} from '../src/orchestrator/stateMachine.js';
import { ProjectMemoryStore } from '../src/sessions/projectMemory.js';
import { TelemetryStore } from '../src/telemetry/store.js';
import type { AstraTurnOutput, DiscoveredModel, SolVerdictOutput } from '../src/types.js';
import {
  ActiveUsageManager,
  DEFAULT_REVIEWER_PRIORITY_ORDER,
  DEFAULT_USAGE_THRESHOLDS,
  formatReviewerEffortLabel,
  getReviewerEffortTelemetryValue,
  normalizeReviewerPriorityOrder,
} from '../src/usage/usageManager.js';

function assertStrictOpenAISchema(node: any, trail = 'root'): void {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'object') {
    assert.equal(
      node.additionalProperties,
      false,
      `${trail} must set additionalProperties: false`
    );
    const propKeys = Object.keys(node.properties || {}).sort();
    const reqKeys = [...(node.required || [])].sort();
    assert.deepEqual(reqKeys, propKeys, `${trail} required[] must match properties keys`);
    for (const [k, child] of Object.entries(node.properties || {})) {
      assertStrictOpenAISchema(child, `${trail}.${k}`);
    }
  }
  if (node.items) {
    assertStrictOpenAISchema(node.items, `${trail}[]`);
  }
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((branch: any, idx: number) =>
      assertStrictOpenAISchema(branch, `${trail}.anyOf[${idx}]`)
    );
  }
}

test('ASTRA_TURN_JSON_SCHEMA and SOL_VERDICT_JSON_SCHEMA satisfy strict OpenAI Structured Outputs rules', () => {
  assertStrictOpenAISchema(ASTRA_TURN_JSON_SCHEMA, 'AstraTurnSchema');
  assertStrictOpenAISchema(SOL_VERDICT_JSON_SCHEMA, 'SolVerdictSchema');

  // Hard ceiling: schema enum & parser accept only low | medium | high
  const effortProp =
    ASTRA_TURN_JSON_SCHEMA.properties.delegation.anyOf[1].properties.sol_verification.properties
      .effort;
  assert.deepEqual(effortProp.enum, ['low', 'medium', 'high']);
  assert.ok(!/xhigh|extra high/i.test(effortProp.description) || /never/i.test(effortProp.description));

  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  assert.deepEqual(pkg.contributes.configuration.properties['agentbridge.astraEffort'].enum, [
    'low',
    'medium',
    'high',
  ]);

  const baseDelegation = (effort: string) => ({
    mode: 'delegate_to_helium',
    chat_response: 'ok',
    delegation: {
      task_title: 'T',
      helium_instructions: {
        objective: 'obj',
        target_files: [],
        invariants_to_preserve: [],
        verification_commands: [],
      },
      sol_verification: {
        effort,
        must_verify: [],
        summary_instructions: 'sum',
      },
    },
  });
  assert.equal(isValidAstraTurnOutput(baseDelegation('low')), true);
  assert.equal(isValidAstraTurnOutput(baseDelegation('medium')), true);
  assert.equal(isValidAstraTurnOutput(baseDelegation('high')), true);
  assert.equal(isValidAstraTurnOutput(baseDelegation('xhigh')), false);
  assert.equal(isValidAstraTurnOutput(baseDelegation('max')), false);
  assert.equal(clampAstraEffort('xhigh'), 'high');
  assert.equal(clampAstraEffort('max'), 'high');
  assert.equal(clampAstraEffort('extra high'), 'high');
  assert.equal(clampAstraEffort('high'), 'high');
  assert.equal(clampAstraEffort('medium'), 'medium');
  assert.equal(clampAstraEffort('low'), 'low');
});

test('gitSnapshot isolates Helium changes from pre-existing dirty workspace files', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-git-test-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo });

    fs.writeFileSync(path.join(tmpRepo, 'unrelated.txt'), 'v1\n');
    fs.writeFileSync(path.join(tmpRepo, 'feature.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo });

    fs.writeFileSync(path.join(tmpRepo, 'unrelated.txt'), 'pre-existing dirty edit\n');
    fs.writeFileSync(path.join(tmpRepo, 'old-scratch.txt'), 'ignore me\n');

    const baseline = await captureBaselineSnapshot(tmpRepo);
    assert.equal(baseline.hadDirtyFiles, true);

    fs.writeFileSync(path.join(tmpRepo, 'feature.ts'), 'export const x = 42;\n');
    fs.writeFileSync(path.join(tmpRepo, 'feature.test.ts'), 'assert(x === 42);\n');

    const delta = await capturePostHeliumDelta(baseline);
    assert.deepEqual(delta.changedFiles.sort(), ['feature.test.ts', 'feature.ts']);
    assert.ok(delta.diffText.includes('+export const x = 42;'));
    assert.ok(!delta.diffText.includes('pre-existing dirty edit'));
    assert.equal(delta.untrackedSnapshots.length, 1);
    assert.equal(delta.untrackedSnapshots[0].file, 'feature.test.ts');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('ActiveUsageManager cascades Sonnet -> Neon -> Sol while protecting shared Codex quota & weekly limits', async () => {
  let state = {
    codexUsed5h: 45, // 55% rem
    codexUsedWk: 18, // 82% rem
    claudeRem5h: 1.0, // 100% rem
    claudeRemWk: 1.0, // 100% rem
    geminiRem5h: 0.48, // 48% rem
    geminiRemWk: 0.86, // 86% rem
  };

  const mgr = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: state.codexUsed5h,
      primaryWindowMins: 300,
      primaryResetsAtUnix: Math.floor(Date.now() / 1000) + 7200,
      secondaryUsedPct: state.codexUsedWk,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: Math.floor(Date.now() / 1000) + 400000,
    }),
    readAntigravityUsage: async () => [
      {
        name: 'Gemini Models',
        buckets: [
          { id: 'gemini-5h', name: 'Five Hour', window: '5h', remaining_fraction: state.geminiRem5h },
          { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: state.geminiRemWk },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          { id: '3p-5h', name: 'Five Hour', window: '5h', remaining_fraction: state.claudeRem5h },
          { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: state.claudeRemWk },
        ],
      },
    ],
  });

  // 1. Sonnet healthy -> picks Sonnet (saving shared Codex!)
  const snap1 = await mgr.getQuotaSnapshot(true);
  const d1 = mgr.selectReviewerFromSnapshot({
    snapshot: snap1,
    requestedEffort: 'high',
    strategy: 'auto',
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.equal(d1.family, 'sonnet');
  assert.equal(d1.modelId, 'claude-sonnet-5-5-high');
  assert.equal(d1.provider, 'antigravity');
  assert.equal(snap1.bottleneckPool, 'codex');

  // 2. Sonnet 5h runs out (6% rem), weekly still 80% -> cascades to Gemini Neon so Codex (52%) stays higher!
  state = { ...state, codexUsed5h: 48, claudeRem5h: 0.06, claudeRemWk: 0.8, geminiRem5h: 0.45 };
  const snap2 = await mgr.getQuotaSnapshot(true);
  const d2 = mgr.selectReviewerFromSnapshot({
    snapshot: snap2,
    requestedEffort: 'xhigh',
    strategy: 'auto',
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.equal(d2.family, 'neon');
  assert.equal(d2.modelId, 'gemini-4-neon-high');
  assert.equal(d2.effort, 'high');

  // 3. Sonnet 5h resets to 100%, BUT Sonnet weekly is low (12% <= 15%) -> protects weekly limit & uses Neon!
  state = { ...state, claudeRem5h: 1.0, claudeRemWk: 0.12, geminiRem5h: 0.42 };
  const snap3 = await mgr.getQuotaSnapshot(true);
  const d3 = mgr.selectReviewerFromSnapshot({
    snapshot: snap3,
    requestedEffort: 'medium',
    strategy: 'auto',
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.equal(d3.family, 'neon');
  assert.equal(d3.modelId, 'gemini-4-neon-medium');

  // 4. Both Sonnet 5h (5%) AND Gemini 5h (14% <= 18% Helium reserve) low -> falls back to Codex Sol!
  state = { ...state, claudeRem5h: 0.05, claudeRemWk: 0.6, geminiRem5h: 0.14, codexUsed5h: 40 };
  const snap4 = await mgr.getQuotaSnapshot(true);
  const d4 = mgr.selectReviewerFromSnapshot({
    snapshot: snap4,
    requestedEffort: 'high',
    strategy: 'auto',
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.equal(d4.family, 'sol');
  assert.equal(d4.modelId, 'gpt-6.2-sol');
  assert.equal(d4.provider, 'codex');

    // 5. Shared Codex drops below 25% reserve -> Astra effort throttles down to 'low'
  state = { ...state, codexUsed5h: 80 }; // 20% remaining
  const snap5 = await mgr.getQuotaSnapshot(true);
  const astraEff = mgr.resolveAstraEffort('high', snap5);
  assert.equal(astraEff.effort, 'low');
  assert.ok(astraEff.throttledReason?.includes('Shared Codex reserve'));

  // 6. Legacy xhigh/max Astra effort caps at 'high' when healthy and throttles to 'low' when Codex is low
  const astraMaxLow = mgr.resolveAstraEffort('max', snap5);
  assert.equal(astraMaxLow.effort, 'low');
  state = { ...state, codexUsed5h: 30 }; // 70% remaining
  const snapHealthy = await mgr.getQuotaSnapshot(true);
  const astraXhighHealthy = mgr.resolveAstraEffort('xhigh', snapHealthy);
  assert.equal(astraXhighHealthy.effort, 'high');
  assert.equal(mgr.resolveAstraEffort('medium', snapHealthy).effort, 'medium');
  assert.equal(mgr.resolveAstraEffort('low', snapHealthy).effort, 'low');
});

test('End-to-end auto-offload to Sonnet + session tracking & lazy Astra sync', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-sonnet-e2e-'));
  const store = new TelemetryStore(tmpDir);

  const codexTurnModels: string[] = [];
  const agyReviewModels: string[] = [];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: 45,
      primaryWindowMins: 300,
      primaryResetsAtUnix: Math.floor(Date.now() / 1000) + 5000,
      secondaryUsedPct: 20,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: Math.floor(Date.now() / 1000) + 300000,
    }),
    readAntigravityUsage: async () => [
      {
        name: 'Gemini Models',
        buckets: [
          { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.48 },
          { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.85 },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.95 },
          { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 },
        ],
      },
    ],
  });

  const mockCodex: ICodexDriver = {
    async listModels(): Promise<DiscoveredModel[]> {
      return [];
    },
    async startThread(opts) {
      return opts.ephemeral ? 'thread-sol' : 'thread-astra-main';
    },
    async runTurn<T>(opts: any) {
      codexTurnModels.push(opts.model);
      const planOut: AstraTurnOutput = {
        mode: 'delegate_to_helium',
        chat_response: 'Delegating JWT check.',
        delegation: {
          task_title: 'Implement JWT expiry check',
          helium_instructions: {
            objective: 'Add expiry check in auth.ts',
            target_files: ['src/auth.ts'],
            invariants_to_preserve: [],
            verification_commands: ['npm test'],
          },
          sol_verification: {
            effort: 'high',
            must_verify: ['Expiry tolerance'],
            summary_instructions: 'Summarize JWT expiry changes.',
          },
        },
      };
      return { turnId: 't-astra-1', rawText: JSON.stringify(planOut), parsed: planOut as T, durationMs: 80 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium() {
      return {
        conversationId: 'agy-helium-1',
        status: 'SUCCESS',
        responseText: 'Implemented JWT check and passed tests.',
        durationSeconds: 3.5,
        stepsSummary: ['edit_file'],
      };
    },
    async runReview<T>(opts: any) {
      agyReviewModels.push(opts.model);
      const verdict: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'Verified by Sonnet: JWT expiry validation added and all tests pass.',
        docs_updated: [
          {
            file: 'docs/auth.md',
            summary: 'Documented JWT expiry validation and clock-skew tolerance.',
            location_source: 'agents_md',
          },
        ],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return {
        conversationId: 'agy-sonnet-rev-1',
        rawText: JSON.stringify(verdict),
        parsed: verdict as T,
        durationSeconds: 2.8,
        totalTokens: 4200,
      };
    },
  };

  const cfg: BridgeConfig = {
    astraModel: 'gpt-6.3-astra',
    astraEffort: 'medium',
    astraThrottleMode: 'alternate_model',
    astraThrottleModel: 'gpt-6.2-sol',
    astraThrottleEffort: 'high',
    heliumModel: 'gemini-helium-high',
    reviewPassEnabled: true,
    reviewerEffort: 'medium',
    reviewerStrategy: 'auto',
    reviewerPriorityOrder: [...DEFAULT_REVIEWER_PRIORITY_ORDER],
    solModel: 'gpt-6.2-sol',
    heliumSkipPermissions: true,
    thresholds: DEFAULT_USAGE_THRESHOLDS,
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    getConfig: () => cfg,
    gitHooks: {
      captureBaseline: async (cwd) => ({
        cwd,
        isGitRepo: true,
        hasHeadCommit: true,
        fileDigests: new Map(),
        hadDirtyFiles: false,
      }),
      captureDelta: async () => ({
        changedFiles: ['src/auth.ts'],
        statusShort: ' M src/auth.ts',
        diffText: '+checkExpiry(token)',
        untrackedSnapshots: [],
        hadPreExistingDirtyFiles: false,
      }),
    },
  });

  try {
    await orchestrator.handleUserPrompt('Add JWT expiry check', tmpDir);

    // Codex ran ONLY once (for Astra planning); review was offloaded 100% to Claude Sonnet 5.5 via Antigravity!
    // Configured reviewerEffort ('medium') overrides Astra's proposed 'high'.
    assert.deepEqual(codexTurnModels, ['gpt-6.3-astra']);
    assert.deepEqual(agyReviewModels, ['claude-sonnet-5-5-medium']);

    const summary = await store.getSummary();
    assert.equal(summary.codexReviewsOffloadedCount, 1);
    assert.equal(summary.recentSessions.length, 1);
    assert.equal(summary.recentSessions[0].sonnetReviews, 1);
    assert.equal(summary.recentSessions[0].codexReviewsOffloaded, 1);
    assert.equal(summary.recentRoutingDecisions.length, 1);
    assert.equal(summary.recentRoutingDecisions[0].chosenFamily, 'sonnet');
    assert.ok(summary.bottleneckBreakdown.some((b) => b.pool === 'codex'));
  } finally {
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Rejection & 3-agent intervention: Reviewer catches high-gravity landmine -> user questions reviewer -> sends Helium to revise -> approves', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-orch-reject-'));
  const store = new TelemetryStore(tmpDir);

  let solReviewPass = 0;
  const seenCodexEfforts: Array<{ threadId: string; effort?: string }> = [];
  const heliumResumeIds: Array<string | null | undefined> = [];
  let rejectedEvents = 0;

  const mockCodex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread(opts) {
      return opts.ephemeral ? `thread-sol-${++solReviewPass}` : 'thread-astra-main';
    },
    async runTurn<T>(opts: any) {
      seenCodexEfforts.push({ threadId: opts.threadId, effort: opts.effort });
      if (opts.threadId === 'thread-astra-main') {
        const planOut: AstraTurnOutput = {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating rate limiter.',
          delegation: {
            task_title: 'Rate limiter middleware',
            helium_instructions: {
              objective: 'Implement Redis sliding window',
              target_files: ['src/rate.ts'],
              invariants_to_preserve: [],
              verification_commands: ['npm test'],
            },
            sol_verification: {
              effort: 'xhigh',
              must_verify: ['Atomicity'],
              summary_instructions: 'Summarize rate limiter.',
            },
          },
        };
        return { turnId: 'ta1', rawText: JSON.stringify(planOut), parsed: planOut as T, durationMs: 40 };
      }

      if (!opts.outputSchema) {
        return {
          turnId: 'ts-followup',
          rawText: 'Yes, separate GET and INCR calls allow parallel requests to bypass the cap.',
          parsed: 'Yes, separate GET and INCR calls allow parallel requests to bypass the cap.' as T,
          durationMs: 30,
        };
      }

      if (solReviewPass === 1) {
        const rejectVerdict: SolVerdictOutput = {
          approved: false,
          max_gravity: 'high',
          final_user_response: null,
          docs_updated: [],
          optional_low_notes: [],
          rejection_headline: 'Non-atomic Redis check/increment race condition',
          issues: [
            {
              id: 'ISS-1',
              gravity: 'high',
              category: 'future_landmine',
              subcategory: 'concurrency_bug',
              file: 'src/rate.ts',
              start_line: 18,
              end_line: 25,
              why_it_matters: 'Concurrent burst bypasses rate limit.',
              suggested_fix: 'Use atomic Lua script.',
            },
          ],
        };
        return { turnId: 'ts1', rawText: JSON.stringify(rejectVerdict), parsed: rejectVerdict as T, durationMs: 60 };
      }

      const approveVerdict: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'Rate limiter now uses an atomic Lua script and passes concurrency tests.',
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return { turnId: 'ts2', rawText: JSON.stringify(approveVerdict), parsed: approveVerdict as T, durationMs: 60 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium(opts) {
      heliumResumeIds.push(opts.resumeConversationId);
      return {
        conversationId: 'agy-conv-fixed-99',
        status: 'SUCCESS',
        responseText: 'Updated src/rate.ts.',
        durationSeconds: 3.1,
        stepsSummary: [],
      };
    },
  };

  const orchestrator = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'xhigh', // Legacy above-high setting must be clamped to 'high'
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
        changedFiles: ['src/rate.ts'],
        statusShort: ' M src/rate.ts',
        diffText: '+redis.eval(LUA_SCRIPT)',
        untrackedSnapshots: [],
        hadPreExistingDirtyFiles: false,
      }),
    },
  });

  orchestrator.on('solRejected', () => {
    rejectedEvents += 1;
  });

  try {
    await orchestrator.handleUserPrompt('Build Redis rate limiter', tmpDir);
    assert.equal(rejectedEvents, 1);
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');

    await orchestrator.handleIntervention('sol', 'Is this really exploitable?');
    assert.equal(orchestrator.getStateSnapshot().phase, 'awaiting_intervention');

    await orchestrator.handleIntervention('helium', 'Switch to a Lua script.');
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.deepEqual(heliumResumeIds, [null, 'agy-conv-fixed-99']);

    // Astra planning stays capped at 'high' (independent of reviewerEffort),
    // while reviewer turns (Sol review #1, Sol follow-up, Sol review #2) use configured reviewerEffort ('medium').
    for (const call of seenCodexEfforts) {
      const expected = call.threadId === 'thread-astra-main' ? 'high' : 'medium';
      assert.equal(call.effort, expected, `Expected ${call.threadId} effort ${expected}, got ${call.effort}`);
    }
    assert.equal(orchestrator.getStateSnapshot().config.astraEffort, 'high');
    assert.equal(orchestrator.getStateSnapshot().config.reviewerEffort, 'medium');

    const summary = await store.getSummary();
    assert.equal(summary.totalTasks, 1);
    assert.equal(summary.approvedAfterRevisions, 1);
    assert.equal(summary.totalSolReviews, 2);
    assert.equal(summary.reviewsWithCaughtIssues, 1);
    assert.equal(summary.solCatchRatePct, 50);
    assert.equal(summary.gravityCounts.high, 1);
    assert.equal(summary.categoryCounts.future_landmine, 1);
  } finally {
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('package.json settings, schema review decision, and priority order normalization', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['agentbridge.reviewPassEnabled'].type, 'boolean');
  assert.equal(props['agentbridge.reviewPassEnabled'].default, true);
  assert.equal(props['agentbridge.reviewerPriorityOrder'].type, 'array');
  assert.equal(props['agentbridge.reviewerPriorityOrder'].uniqueItems, true);
  assert.equal(props['agentbridge.reviewerPriorityOrder'].minItems, 3);
  assert.equal(props['agentbridge.reviewerPriorityOrder'].maxItems, 3);
  assert.deepEqual(props['agentbridge.reviewerPriorityOrder'].default, ['sonnet', 'neon', 'sol']);
  assert.deepEqual(props['agentbridge.reviewerPriorityOrder'].items.enum, ['sonnet', 'neon', 'sol']);

  // Schema requires review_needed & review_reason for strict OpenAI outputs
  const delProps = ASTRA_TURN_JSON_SCHEMA.properties.delegation.anyOf[1];
  assert.ok(delProps.required.includes('review_needed'));
  assert.ok(delProps.required.includes('review_reason'));
  assert.equal(delProps.properties.review_needed.type, 'boolean');
  assert.equal(delProps.properties.review_reason.type, 'string');

  // Legacy/missing decision defaults conservatively to requiring review
  assert.deepEqual(
    resolveAstraReviewDecision({
      task_title: 'Legacy',
      helium_instructions: { objective: 'x', target_files: [], invariants_to_preserve: [], verification_commands: [] },
      sol_verification: { effort: 'medium', must_verify: [], summary_instructions: 's' },
    }).reviewNeeded,
    true
  );
  assert.equal(
    resolveAstraReviewDecision({
      task_title: 'Small',
      review_needed: false,
      review_reason: 'Single CSS spacing tweak.',
      helium_instructions: { objective: 'x', target_files: [], invariants_to_preserve: [], verification_commands: [] },
      sol_verification: { effort: 'low', must_verify: [], summary_instructions: 's' },
    }).reviewNeeded,
    false
  );
  assert.equal(
    isValidAstraTurnOutput({
      mode: 'delegate_to_helium',
      chat_response: 'ok',
      delegation: {
        task_title: 'Bad',
        review_needed: 'yes',
        helium_instructions: { objective: 'x', target_files: [], invariants_to_preserve: [], verification_commands: [] },
        sol_verification: { effort: 'medium', must_verify: [], summary_instructions: 's' },
      },
    }),
    false
  );

  // Priority normalization handles missing, duplicate, invalid, case, and non-array inputs
  assert.deepEqual(normalizeReviewerPriorityOrder(undefined), ['sonnet', 'neon', 'sol']);
  assert.deepEqual(normalizeReviewerPriorityOrder(['sol', 'sol', 'invalid', 123]), ['sol', 'sonnet', 'neon']);
  assert.deepEqual(normalizeReviewerPriorityOrder([' NEON ', 'SOL']), ['neon', 'sol', 'sonnet']);
  assert.deepEqual(normalizeReviewerPriorityOrder(['sol', 'neon', 'sonnet']), ['sol', 'neon', 'sonnet']);

  // Escalation marker parsing
  const esc = parseHeliumReviewEscalation('Summary text\nAGENTBRIDGE_REQUIRE_REVIEW: modifies auth permissions\nDone.');
  assert.equal(esc.escalated, true);
  assert.equal(esc.reason, 'modifies auth permissions');
  assert.ok(!esc.cleanedText.includes('AGENTBRIDGE_REQUIRE_REVIEW'));
});

test('ActiveUsageManager honors custom reviewerPriorityOrder without hardcoded Sonnet bias, preserving reserves & pins', async () => {
  let state = {
    codexUsed5h: 20, // 80% rem
    codexUsedWk: 20, // 80% rem
    claudeRem5h: 0.9, // 90% rem
    claudeRemWk: 0.9, // 90% rem
    geminiRem5h: 0.85, // 85% rem
    geminiRemWk: 0.85, // 85% rem
  };
  const mgr = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: state.codexUsed5h,
      primaryWindowMins: 300,
      primaryResetsAtUnix: null,
      secondaryUsedPct: state.codexUsedWk,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: null,
    }),
    readAntigravityUsage: async () => [
      {
        name: 'Gemini Models',
        buckets: [
          { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: state.geminiRem5h },
          { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: state.geminiRemWk },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: state.claudeRem5h },
          { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: state.claudeRemWk },
        ],
      },
    ],
  });

  const snap1 = await mgr.getQuotaSnapshot(true);
  // All 3 healthy -> custom order sol -> neon -> sonnet picks Sol directly!
  const pickSol = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap1,
    requestedEffort: 'high',
    strategy: 'auto',
    reviewerPriorityOrder: ['sol', 'neon', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.ok(pickSol);
  assert.equal(pickSol.family, 'sol');
  assert.equal(pickSol.effort, 'high');
  assert.match(pickSol.reason, /sol -> neon -> sonnet/);

  // Custom order neon -> sol -> sonnet picks Neon directly!
  const pickNeon = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap1,
    requestedEffort: 'medium',
    strategy: 'auto',
    reviewerPriorityOrder: ['neon', 'sol', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.ok(pickNeon);
  assert.equal(pickNeon.family, 'neon');

  // Pinned sonnet stays first preference even when priority order starts with sol
  const pickPinned = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap1,
    requestedEffort: 'medium',
    strategy: 'sonnet',
    reviewerPriorityOrder: ['sol', 'neon', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.ok(pickPinned);
  assert.equal(pickPinned.family, 'sonnet');
  assert.match(pickPinned.reason, /Fallback order: sol -> neon -> sonnet/);

  // When pinned sonnet is excluded/unavailable, fallback follows configured order (sol -> neon)
  const pickPinnedFallback = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap1,
    requestedEffort: 'medium',
    strategy: 'sonnet',
    reviewerPriorityOrder: ['sol', 'neon', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
    excludedFamilies: ['sonnet'],
  });
  assert.ok(pickPinnedFallback);
  assert.equal(pickPinnedFallback.family, 'sol');
  assert.match(pickPinnedFallback.reason, /Pinned Sonnet unavailable; failed over \(sol -> neon -> sonnet\)/);

  // Reserve protection still holds: Codex at 20% (<= 25% reserve) yields to healthy Neon!
  state = { ...state, codexUsed5h: 80 };
  const snap2 = await mgr.getQuotaSnapshot(true);
  const pickAfterReserve = mgr.selectEligibleReviewerFromSnapshot({
    snapshot: snap2,
    requestedEffort: 'high',
    strategy: 'auto',
    reviewerPriorityOrder: ['sol', 'neon', 'sonnet'],
    configuredSolModel: 'gpt-6.2-sol',
  });
  assert.ok(pickAfterReserve);
  assert.equal(pickAfterReserve.family, 'neon');
  assert.match(pickAfterReserve.reason, /Codex 5h at shared reserve/);
});

test('Review skip flows: setting disabled overrides Astra, Astra skip works, Helium escalation runs review, failed run is not success, and metrics stay separate', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-skip-review-'));
  const store = new TelemetryStore(tmpDir);

  let reviewCalls = 0;
  let quotaReads = 0;
  let heliumPrompts: string[] = [];
  let nextAstraReviewNeeded = true;
  let nextAstraReviewReason = 'Changes permission checks.';
  let nextHeliumStatus: 'SUCCESS' | 'FAILED' = 'SUCCESS';
  let nextHeliumText = 'Updated button spacing. Ran npm test: pass. No limitations.';
  let reviewPassEnabled = false;
  const astraInputs: string[] = [];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => {
      quotaReads += 1;
      return {
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: 30,
        primaryWindowMins: 300,
        primaryResetsAtUnix: null,
        secondaryUsedPct: 20,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: null,
      };
    },
    readAntigravityUsage: async () => {
      quotaReads += 1;
      return [
        { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.8 }, { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 }] },
        { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.8 }, { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8 }] },
      ];
    },
  });

  const mockCodex: ICodexDriver = {
    async listModels() { return []; },
    async startThread(opts) { return opts.ephemeral ? 'sol-t' : 'astra-t'; },
    async runTurn<T>(opts: any) {
      astraInputs.push(String(opts.text));
      const planOut: AstraTurnOutput = {
        mode: 'delegate_to_helium',
        chat_response: 'Delegating task.',
        delegation: {
          task_title: 'Task',
          review_needed: nextAstraReviewNeeded,
          review_reason: nextAstraReviewReason,
          helium_instructions: {
            objective: 'Edit file',
            target_files: ['src/a.ts'],
            invariants_to_preserve: [],
            verification_commands: ['npm test'],
          },
          sol_verification: {
            effort: 'medium',
            must_verify: ['Verify permissions'],
            summary_instructions: 'Summarize changes.',
          },
        },
      };
      return { turnId: 'ta', rawText: '', parsed: planOut as T, durationMs: 10 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() { return []; },
    async runHelium(opts) {
      heliumPrompts.push(opts.prompt);
      return {
        conversationId: 'h1',
        status: nextHeliumStatus,
        responseText: nextHeliumText,
        durationSeconds: 1.2,
        stepsSummary: [],
        rawError: nextHeliumStatus === 'FAILED' ? 'Build exited 1' : undefined,
      };
    },
    async runReview<T>() {
      reviewCalls += 1;
      const v: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'Reviewed and approved after escalation.',
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return { conversationId: 'r1', rawText: '', parsed: v as T, durationSeconds: 1, totalTokens: 100 };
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
      reviewPassEnabled,
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/a.ts'], statusShort: ' M src/a.ts', diffText: '+a', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    // 1. Setting disabled overrides Astra's review_needed: true, even if Helium emits escalation marker
    reviewPassEnabled = false;
    nextAstraReviewNeeded = true;
    nextHeliumText = 'Final summary from Helium.\nAGENTBRIDGE_REQUIRE_REVIEW: extra risk';
    const quotaBefore = quotaReads;
    await orchestrator.handleUserPrompt('First task', tmpDir);

    assert.equal(reviewCalls, 0);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.equal(orchestrator.getStateSnapshot().previewRouting, null);
    assert.ok(heliumPrompts[0].includes('Final User-Facing Summary (No Independent Review)'));
    assert.ok(!heliumPrompts[0].includes('AGENTBRIDGE_REQUIRE_REVIEW:'));

    const tl1 = orchestrator.getStateSnapshot().timeline;
    const heliumReports1 = tl1.filter((e) => e.kind === 'helium_report');
    const heliumFinals1 = tl1.filter((e) => e.kind === 'helium_final');
    const solApproved1 = tl1.filter((e) => e.kind === 'sol_approved');
    assert.equal(heliumReports1.length, 0, 'no duplicate helium_report when skipped');
    assert.equal(solApproved1.length, 0, 'no synthetic approval entry');
    assert.equal(heliumFinals1.length, 1);
    assert.equal(heliumFinals1[0].reviewSkipped, true);
    assert.equal(heliumFinals1[0].reviewSkipSource, 'setting');
    assert.ok(quotaReads >= quotaBefore); // planning + helium reads only

    // 2. Setting enabled + Astra skips review (small isolated change) -> completes directly AND drains sync note from #1
    reviewPassEnabled = true;
    nextAstraReviewNeeded = false;
    nextAstraReviewReason = 'One small isolated CSS tweak.';
    nextHeliumText = 'Adjusted padding in a.ts. npm test passed.';
    await orchestrator.handleUserPrompt('Second task', tmpDir);

    assert.ok(astraInputs[1].includes('skipped by setting disabled'), 'previous skipped task queued Astra sync note');
    assert.equal(reviewCalls, 0);
    assert.ok(heliumPrompts[1].includes('AGENTBRIDGE_REQUIRE_REVIEW:'), 'Astra-skip prompt allows Helium escalation');
    const finals2 = orchestrator.getStateSnapshot().timeline.filter((e) => e.kind === 'helium_final');
    assert.equal(finals2.length, 2);
    assert.equal(finals2[1].reviewSkipSource, 'astra');
    assert.equal(finals2[1].reviewSkipReason, 'One small isolated CSS tweak.');

    // 3. Setting enabled + Astra skips + Helium escalates -> independent review runs!
    nextHeliumText = 'Changed auth middleware.\nAGENTBRIDGE_REQUIRE_REVIEW: touches security permissions';
    await orchestrator.handleUserPrompt('Third task', tmpDir);
    assert.equal(reviewCalls, 1, 'Helium escalation must trigger independent review when enabled');

    // 4. Setting disabled + Helium FAILED -> NOT completed as skipped/success!
    reviewPassEnabled = false;
    nextHeliumStatus = 'FAILED';
    nextHeliumText = 'Failed during tests.';
    await orchestrator.handleUserPrompt('Fourth task', tmpDir);
    assert.equal(orchestrator.getStateSnapshot().phase, 'idle');
    assert.equal(
      orchestrator.getStateSnapshot().timeline.filter((e) => e.kind === 'helium_final').length,
      2,
      'failed run must not push helium_final success card'
    );

    const summary = await store.getSummary();
    assert.equal(summary.completedWithoutReview, 2);
    assert.equal(summary.skippedBySetting, 1);
    assert.equal(summary.skippedByAstra, 1);
    assert.equal(summary.totalSolReviews, 1);
    assert.equal(summary.approvedFirstPass, 1);
    assert.equal(summary.firstPassApprovalRatePct, 100, 'skipped runs must not dilute approval rate');
    assert.equal(summary.recentSuccessfulPrompts.length, 1, 'skipped/failed runs must not enter approved prompts');
  } finally {
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Shared reviewerEffort setting overrides Astra proposal across preview, prompt, review, follow-up, revision, timeline, and telemetry', async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  const revEffortProp = pkg.contributes.configuration.properties['agentbridge.reviewerEffort'];
  assert.equal(revEffortProp.type, 'string');
  assert.deepEqual(revEffortProp.enum, ['low', 'medium', 'high']);
  assert.equal(revEffortProp.default, 'medium');

  // Missing / invalid normalize to 'medium'; above-high clamps to 'high'
  assert.equal(normalizeReviewerEffort(undefined), 'medium');
  assert.equal(normalizeReviewerEffort(null), 'medium');
  assert.equal(normalizeReviewerEffort(''), 'medium');
  assert.equal(normalizeReviewerEffort('turbo'), 'medium');
  assert.equal(normalizeReviewerEffort(42), 'medium');
  assert.equal(normalizeReviewerEffort(' LOW '), 'low');
  assert.equal(normalizeReviewerEffort('High'), 'high');
  assert.equal(normalizeReviewerEffort('xhigh'), 'high');
  assert.equal(normalizeReviewerEffort('max'), 'high');

  // Older/omitted sol_verification.effort payloads remain valid; invalid values still fail
  assert.equal(
    isValidAstraTurnOutput({
      mode: 'delegate_to_helium',
      chat_response: 'ok',
      delegation: {
        task_title: 'Omitted effort',
        helium_instructions: { objective: 'x', target_files: [], invariants_to_preserve: [], verification_commands: [] },
        sol_verification: { must_verify: [], summary_instructions: 's' },
      },
    }),
    true
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-reviewer-effort-'));
  const store = new TelemetryStore(tmpDir);
  let configuredReviewerEffort: any = 'invalid-value';
  const astraInputs: string[] = [];
  const astraEfforts: Array<string | undefined> = [];
  const heliumModels: string[] = [];
  const reviewCalls: Array<{ model: string; resumeConversationId?: string | null }> = [];
  let reviewPass = 0;

  const catalog: DiscoveredModel[] = [
    { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', provider: 'antigravity', isDefault: true },
    { id: 'claude-sonnet-5-5-low', displayName: 'Claude Sonnet 5.5 (Low)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', provider: 'antigravity' },
    { id: 'gemini-4-neon-low', displayName: 'Gemini Neon (Low)', provider: 'antigravity' },
    { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon (Medium)', provider: 'antigravity' },
    { id: 'gemini-4-neon-high', displayName: 'Gemini Neon (High)', provider: 'antigravity' },
  ];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: 20,
      primaryWindowMins: 300,
      primaryResetsAtUnix: null,
      secondaryUsedPct: 20,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: null,
    }),
    readAntigravityUsage: async () => [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 }, { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 }] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 }, { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 }] },
    ],
  });

  const orch = new AgentBridgeOrchestrator({
    codex: {
      async listModels() { return []; },
      async startThread() { return 'astra-t'; },
      async runTurn<T>(opts: any) {
        astraInputs.push(String(opts.text));
        astraEfforts.push(opts.effort);
        const out: AstraTurnOutput = {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating.',
          delegation: {
            task_title: 'Test effort override',
            review_needed: true,
            review_reason: 'Standard feature.',
            helium_instructions: {
              objective: 'Edit x.ts',
              target_files: ['src/x.ts'],
              invariants_to_preserve: [],
              verification_commands: ['npm test'],
            },
            // Astra asks for high — MUST be overridden by configuredReviewerEffort!
            sol_verification: { effort: 'high', must_verify: ['x'], summary_instructions: 'sum' },
          },
        };
        return { turnId: 'ta', rawText: '', parsed: out as T, durationMs: 5 };
      },
      dispose() {},
    },
    helium: {
      async listModels() { return catalog; },
      async runHelium(opts) {
        heliumModels.push(opts.model);
        return { conversationId: 'h1', status: 'SUCCESS', responseText: 'Done.', durationSeconds: 1, stepsSummary: [] };
      },
      async runReview<T>(opts: any) {
        reviewCalls.push({ model: opts.model, resumeConversationId: opts.resumeConversationId });
        if (!opts.jsonSchema) {
          return { conversationId: 'fu-1', rawText: 'Follow-up answer.', parsed: 'Follow-up answer.' as T, durationSeconds: 0.2, totalTokens: 10 };
        }
        reviewPass += 1;
        const v: SolVerdictOutput =
          reviewPass === 1
            ? {
                approved: false,
                max_gravity: 'medium',
                final_user_response: null,
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: 'Fix edge case',
                issues: [{ id: 'I1', gravity: 'medium', category: 'task_inconsistency', subcategory: 'logic_bug', file: 'src/x.ts', start_line: 1, end_line: 1, why_it_matters: 'Edge case', suggested_fix: 'Handle null' }],
              }
            : {
                approved: true,
                max_gravity: 'none',
                final_user_response: 'Approved after fix.',
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: null,
                issues: [],
              };
        return { conversationId: `rev-${reviewPass}`, rawText: '', parsed: v as T, durationSeconds: 0.5, totalTokens: 20 };
      },
    },
    telemetry: store,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'high', // Independent Astra planning effort stays 'high'
      heliumModel: 'gemini-helium-high', // Independent Helium model stays untouched
      reviewPassEnabled: true,
      reviewerEffort: configuredReviewerEffort,
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: catalog }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/x.ts'], statusShort: '', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    await usageManager.getQuotaSnapshot(true);
    // Invalid setting normalizes to 'medium' in preview routing
    const preview = orch.getStateSnapshot().previewRouting;
    assert.equal(preview?.modelId, 'claude-sonnet-5-5-medium');
    assert.equal(preview?.effort, 'medium');

    // Run initial turn -> overrides Astra's 'high' proposal with normalized 'medium'
    await orch.handleUserPrompt('Implement x', tmpDir);
    assert.equal(astraEfforts[0], 'high', 'Astra planning effort stays independent at high');
    assert.ok(astraInputs[0].includes('Configured reviewer thinking effort is "medium"'));
    assert.deepEqual(heliumModels, ['gemini-helium-high']);
    assert.equal(reviewCalls[0].model, 'claude-sonnet-5-5-medium');

    const tl1 = orch.getStateSnapshot().timeline;
    const planEntry = tl1.find((e) => e.kind === 'plan_handoff')!;
    const rejectEntry = tl1.find((e) => e.kind === 'sol_rejected')!;
    assert.equal(planEntry.effort, 'medium');
    assert.ok(planEntry.markdown.includes('(effort: `medium`)'));
    assert.equal(rejectEntry.effort, 'medium');

    // Change setting to 'low' before follow-up -> switches to sonnet-low without bogus quota fallback text
    configuredReviewerEffort = 'low';
    await orch.handleIntervention('sol', 'Explain more');
    assert.equal(reviewCalls[1].model, 'claude-sonnet-5-5-low');
    assert.equal(reviewCalls[1].resumeConversationId, null);
    const switchNotice = orch.getStateSnapshot().timeline.find((e) => e.role === 'system' && e.markdown.includes('Reviewer follow-up updated'));
    assert.ok(switchNotice, 'must note follow-up switched model to match configured effort');

    // Revision review also picks up updated setting ('low')
    await orch.handleIntervention('helium', 'Apply fix');
    assert.equal(reviewCalls[2].model, 'claude-sonnet-5-5-low');
    const approvedEntry = orch.getStateSnapshot().timeline.find((e) => e.kind === 'sol_approved')!;
    assert.equal(approvedEntry.effort, 'low');

    // Telemetry records effective effort ('medium', 'low'), not Astra's 'high'
    const summary = await store.getSummary();
    assert.deepEqual(
      summary.recentRoutingDecisions.map((d) => d.effort).sort(),
      ['low', 'medium']
    );
    assert.equal(summary.recentSuccessfulPrompts[0].solEffort, 'medium');
    assert.equal(
      formatReviewerEffortLabel({ effort: 'low', requestedEffort: 'medium', effortMode: 'downgraded', modelId: 'gemini-4-neon-low' }),
      'low (requested medium)'
    );
    assert.equal(
      getReviewerEffortTelemetryValue({ effort: 'medium', effortMode: 'fixed', modelId: 'gemini-4-neon' }),
      'fixed'
    );
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Configurable Astra throttle planner switches to gpt-6.2-sol high at reserve, handles modes/unavailability/unknown quota, replans, and restores primary on recovery', async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')
  );
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['agentbridge.astraModel'].default, 'gpt-6.3-astra');
  assert.equal(props['agentbridge.astraEffort'].default, 'medium');
  assert.equal(props['agentbridge.astraThrottleMode'].default, 'alternate_model');
  assert.deepEqual(props['agentbridge.astraThrottleMode'].enum, ['alternate_model', 'lower_effort']);
  assert.equal(props['agentbridge.astraThrottleModel'].default, 'gpt-6.2-sol');
  assert.equal(props['agentbridge.astraThrottleEffort'].default, 'high');
  assert.deepEqual(props['agentbridge.astraThrottleEffort'].enum, ['low', 'medium', 'high']);

  assert.equal(DEFAULT_ASTRA_THROTTLE_MODE, 'alternate_model');
  assert.equal(DEFAULT_ASTRA_THROTTLE_MODEL, 'gpt-6.2-sol');
  assert.equal(DEFAULT_ASTRA_THROTTLE_EFFORT, 'high');
  assert.equal(normalizeAstraThrottleMode(undefined), 'alternate_model');
  assert.equal(normalizeAstraThrottleMode('bogus'), 'alternate_model');
  assert.equal(normalizeAstraThrottleMode('LOWER_EFFORT'), 'lower_effort');
  assert.equal(normalizeAstraThrottleEffort(undefined), 'high');
  assert.equal(normalizeAstraThrottleEffort('invalid'), 'high');
  assert.equal(normalizeAstraThrottleEffort('low'), 'low');
  assert.equal(normalizeAstraThrottleEffort('medium'), 'medium');
  assert.equal(normalizeAstraThrottleEffort('xhigh'), 'high');
  assert.equal(normalizeAstraThrottleEffort('max'), 'high');

  let codexUsed5h = 40; // 60% rem
  let codexUsedWk = 30; // 70% rem
  let failCodexLimits = false;

  const codexCatalog: DiscoveredModel[] = [
    { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'codex', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.1-mini', displayName: 'GPT-6.1 Mini', provider: 'codex', efforts: ['low', 'medium'] },
    { id: 'gpt-6.2-sol-xhigh', displayName: 'GPT-6.2 Sol (xhigh)', provider: 'codex', efforts: ['xhigh'] },
  ];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => {
      if (failCodexLimits) throw new Error('rate limit endpoint unavailable');
      return {
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: codexUsed5h,
        primaryWindowMins: 300,
        primaryResetsAtUnix: null,
        secondaryUsedPct: codexUsedWk,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: null,
      };
    },
    readAntigravityUsage: async () => [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: 0.9 }, { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 }] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '5h', window: '5h', remaining_fraction: 0.9 }, { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.9 }] },
    ],
  });

  // 1. Unknown quota MUST NOT trigger throttle switch even when reserve threshold > 50%
  failCodexLimits = true;
  const unknownSnap = await usageManager.getQuotaSnapshot(true);
  assert.equal(unknownSnap.codex.health, 'unknown');
  const unknownDecision = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    snapshot: unknownSnap,
    thresholds: { codexSharedReserve5hPct: 80, codexSharedReserveWeeklyPct: 80 },
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(unknownDecision.reserveActive, false);
  assert.equal(unknownDecision.modelId, 'gpt-6.3-astra');
  assert.equal(unknownDecision.effort, 'medium');
  assert.equal(unknownDecision.usedAlternateModel, false);
  assert.equal(usageManager.resolveAstraEffort('medium', unknownSnap, { codexSharedReserve5hPct: 80 }).effort, 'medium');

  // 2. 5h window AT threshold (25% rem) -> switches to gpt-6.2-sol high (NOT lowered to low)
  failCodexLimits = false;
  codexUsed5h = 75; // 25% rem === default 25% threshold
  codexUsedWk = 30; // 70% rem
  const at5hSnap = await usageManager.getQuotaSnapshot(true);
  const d5h = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    snapshot: at5hSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(d5h.reserveActive, true);
  assert.equal(d5h.usedAlternateModel, true);
  assert.equal(d5h.modelId, 'gpt-6.2-sol');
  assert.equal(d5h.effort, 'high');
  assert.equal(d5h.usedLowerEffort, false);
  assert.equal(d5h.fallbackToPrimaryLow, false);
  assert.ok(d5h.reason?.includes('gpt-6.2-sol'));

  // 3. Weekly window AT threshold (20% rem) -> switches to gpt-6.2-sol high
  codexUsed5h = 30; // 70% rem
  codexUsedWk = 80; // 20% rem === default 20% threshold
  const atWkSnap = await usageManager.getQuotaSnapshot(true);
  const dWk = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    snapshot: atWkSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(dWk.reserveActive, true);
  assert.equal(dWk.modelId, 'gpt-6.2-sol');
  assert.equal(dWk.effort, 'high');

  // 4. lower_effort mode retains previous lower-primary-effort behavior
  const dLower = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    throttleMode: 'lower_effort',
    throttleModel: 'gpt-6.2-sol',
    throttleEffort: 'high',
    snapshot: atWkSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(dLower.reserveActive, true);
  assert.equal(dLower.usedAlternateModel, false);
  assert.equal(dLower.usedLowerEffort, true);
  assert.equal(dLower.modelId, 'gpt-6.3-astra');
  assert.equal(dLower.effort, 'low');

  // 5. Unavailable configured model -> safe primary Low fallback with clear reason
  const dMissing = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    throttleMode: 'alternate_model',
    throttleModel: 'gpt-missing-model',
    throttleEffort: 'high',
    snapshot: atWkSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(dMissing.fallbackToPrimaryLow, true);
  assert.equal(dMissing.usedAlternateModel, false);
  assert.equal(dMissing.modelId, 'gpt-6.3-astra');
  assert.equal(dMissing.effort, 'low');
  assert.ok(dMissing.reason?.includes('gpt-missing-model'));
  assert.ok(dMissing.reason?.includes('unavailable'));

  // 6. Above-high configured throttle variant -> rejected & safely falls back to primary Low
  const dAbove = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    throttleMode: 'alternate_model',
    throttleModel: 'gpt-6.2-sol-xhigh',
    throttleEffort: 'xhigh',
    snapshot: atWkSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(dAbove.fallbackToPrimaryLow, true);
  assert.equal(dAbove.modelId, 'gpt-6.3-astra');
  assert.equal(dAbove.effort, 'low');
  assert.ok(dAbove.reason?.includes('high effort ceiling'));

  // 7. Discovered throttle model lacking 'high' -> downgrades honestly to supported 'medium' (never above high)
  const dCapEffort = usageManager.resolveAstraPlanTarget({
    primaryModel: 'gpt-6.3-astra',
    primaryEffort: 'medium',
    throttleMode: 'alternate_model',
    throttleModel: 'gpt-6.1-mini',
    throttleEffort: 'xhigh',
    snapshot: atWkSnap,
    discoveredCodexModels: codexCatalog,
  });
  assert.equal(dCapEffort.usedAlternateModel, true);
  assert.equal(dCapEffort.modelId, 'gpt-6.1-mini');
  assert.equal(dCapEffort.effort, 'medium');
  assert.ok(dCapEffort.reason?.includes('lacks high effort'));

  // 8. End-to-end: switch on reserve (planning + replanning + review off) -> recover primary on same thread + telemetry + Sol reviewer unchanged
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-throttle-e2e-'));
  const store = new TelemetryStore(tmpDir);
  const startCalls: Array<{ model: string; sandbox?: string; devInstr?: string }> = [];
  const turnCalls: Array<{ threadId: string; model?: string; effort?: string; allowWorkspaceWrite?: boolean; hasSchema: boolean; text: string }> = [];
  const reviewerSolCalls: Array<{ model?: string; effort?: string }> = [];
  const progressSeen: string[] = [];
  let reviewPassEnabled = false;
  let nextMode: 'chat_only' | 'delegate_to_helium' = 'delegate_to_helium';
  let rejectOnce = true;

  const orch = new AgentBridgeOrchestrator({
    codex: {
      async listModels() { return codexCatalog; },
      async startThread(opts) {
        if (opts.ephemeral) {
          reviewerSolCalls.push({ model: opts.model });
          return 'sol-rev-thread';
        }
        startCalls.push({ model: opts.model, sandbox: opts.sandbox, devInstr: opts.developerInstructions });
        return 'astra-shared-thread';
      },
      async runTurn<T>(opts: any) {
        if (opts.threadId === 'sol-rev-thread') {
          reviewerSolCalls[reviewerSolCalls.length - 1].effort = opts.effort;
          const v: SolVerdictOutput = rejectOnce
            ? {
                approved: false,
                max_gravity: 'medium',
                final_user_response: null,
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: 'Need better guard',
                issues: [{ id: 'I1', gravity: 'medium', category: 'future_landmine', subcategory: 'logic_bug', file: 'src/a.ts', start_line: 1, end_line: 1, why_it_matters: 'Null guard', suggested_fix: 'Check null' }],
              }
            : {
                approved: true,
                max_gravity: 'none',
                final_user_response: 'Approved.',
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: null,
                issues: [],
              };
          rejectOnce = false;
          return { turnId: 'ts', rawText: '', parsed: v as T, durationMs: 1 };
        }
        turnCalls.push({
          threadId: opts.threadId,
          model: opts.model,
          effort: opts.effort,
          allowWorkspaceWrite: opts.allowWorkspaceWrite,
          hasSchema: Boolean(opts.outputSchema),
          text: opts.text,
        });
        opts.onProgress?.('planning...');
        const out: AstraTurnOutput =
          nextMode === 'chat_only'
            ? { mode: 'chat_only', chat_response: 'Chat reply.', delegation: null }
            : {
                mode: 'delegate_to_helium',
                chat_response: 'Delegating work.',
                delegation: {
                  task_title: 'Task',
                  review_needed: true,
                  review_reason: 'Check guard.',
                  helium_instructions: { objective: 'Edit', target_files: ['src/a.ts'], invariants_to_preserve: [], verification_commands: [] },
                  sol_verification: { effort: 'medium', must_verify: ['guard'], summary_instructions: 'sum' },
                },
              };
        return { turnId: `ta-${turnCalls.length}`, rawText: '', parsed: out as T, durationMs: 1 };
      },
      dispose() {},
    },
    helium: {
      async listModels() { return []; },
      async runHelium() {
        return { conversationId: 'h1', status: 'SUCCESS', responseText: 'Helium summary.', durationSeconds: 1, stepsSummary: [] };
      },
    },
    telemetry: store,
    usageManager,
    getDiscoveredModels: () => ({ codexModels: codexCatalog, heliumModels: [] }),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      astraThrottleMode: 'alternate_model',
      astraThrottleModel: 'gpt-6.2-sol',
      astraThrottleEffort: 'high',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled,
      reviewerEffort: 'medium',
      reviewerStrategy: 'sol',
      reviewerPriorityOrder: ['sol', 'sonnet', 'neon'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
      thresholds: DEFAULT_USAGE_THRESHOLDS,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/a.ts'], statusShort: '', diffText: '+a', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  orch.on('stateChanged', (snap) => {
    if (snap.liveActivity) progressSeen.push(snap.liveActivity);
  });

  try {
    // Turn 1: Reserve active + review DISABLED -> switches to gpt-6.2-sol high, creates thread read-only with Astra prompt, queues sync note
    codexUsed5h = 80; // 20% rem <= 25%
    codexUsedWk = 50; // 50% rem
    await orch.handleUserPrompt('First task while throttled', tmpDir);

    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].model, 'gpt-6.2-sol');
    assert.equal(startCalls[0].sandbox, 'read-only');
    assert.ok(startCalls[0].devInstr?.includes('You are Astra'), 'must preserve Astra planning prompt, not reviewer prompt');
    assert.equal(turnCalls[0].model, 'gpt-6.2-sol');
    assert.equal(turnCalls[0].effort, 'high');
    assert.equal(turnCalls[0].hasSchema, true);
    assert.equal(turnCalls[0].allowWorkspaceWrite, undefined);
    assert.ok(progressSeen.some((p) => p.includes('gpt-6.2-sol') && p.includes('high')));
    const plan1 = orch.getStateSnapshot().timeline.find((e) => e.kind === 'plan_handoff')!;
    assert.equal(plan1.model, 'gpt-6.2-sol');
    assert.equal(plan1.planningEffort, 'high');
    assert.ok(plan1.routingReason?.includes('gpt-6.2-sol'));

    // Turn 2: Review ENABLED + reviewer Sol pinned at medium (stays medium!) -> rejection -> replan (astra_escalation) still uses gpt-6.2-sol high on SAME thread and receives pending sync note from Turn 1
    reviewPassEnabled = true;
    await orch.handleUserPrompt('Second task with Sol review', tmpDir);
    assert.equal(turnCalls[1].threadId, 'astra-shared-thread');
    assert.equal(turnCalls[1].model, 'gpt-6.2-sol');
    assert.equal(turnCalls[1].effort, 'high');
    assert.ok(turnCalls[1].text.includes('completed without independent review'), 'pending sync note must be delivered across switch');
    assert.equal(reviewerSolCalls[0].model, 'gpt-6.2-sol');
    assert.equal(reviewerSolCalls[0].effort, 'medium', 'Sol reviewer remains independently at medium');

    // Replan while still in reserve
    await orch.handleIntervention('astra', 'Replan to handle null');
    assert.equal(turnCalls[2].threadId, 'astra-shared-thread');
    assert.equal(turnCalls[2].model, 'gpt-6.2-sol');
    assert.equal(turnCalls[2].effort, 'high');
    assert.equal(reviewerSolCalls[1].effort, 'medium');

    // Turn 3: Both windows recover (>25% 5h and >20% weekly) -> restores primary gpt-6.3-astra medium on SAME thread
    codexUsed5h = 30; // 70% rem
    codexUsedWk = 30; // 70% rem
    nextMode = 'chat_only';
    await orch.handleUserPrompt('Follow-up after recovery', tmpDir);
    assert.equal(turnCalls[3].threadId, 'astra-shared-thread');
    assert.equal(turnCalls[3].model, 'gpt-6.3-astra');
    assert.equal(turnCalls[3].effort, 'medium');
    assert.ok(turnCalls[3].text.includes('succeeded'), 'pending sync note must be delivered on return to primary');

    const bundle = await store.exportBundle();
    const planningTurns = (bundle.agentTurns as any[]).filter(
      (t) => t.stage === 'astra_planning' || t.stage === 'astra_escalation'
    );
    assert.equal(planningTurns.length, 4);
    assert.ok(planningTurns.every((t) => t.provider === 'codex' && t.used_fallback === 0), 'alternate Codex planner must NOT be marked as Antigravity fallback');
    assert.ok(planningTurns.some((t) => t.model_id === 'gpt-6.2-sol' && t.effort === 'high' && t.stage === 'astra_planning'));
    assert.ok(planningTurns.some((t) => t.model_id === 'gpt-6.2-sol' && t.effort === 'high' && t.stage === 'astra_escalation'));
    assert.ok(planningTurns.some((t) => t.model_id === 'gpt-6.3-astra' && t.effort === 'medium' && t.stage === 'astra_planning'));
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Role-specific task context projection, reviewer continuity across revisions, skipped review record, and expired Astra thread recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-ctx-proj-'));
  const store = new TelemetryStore(tmpDir);
  const projectMemory = new ProjectMemoryStore(tmpDir);
  projectMemory.addEntry(tmpDir, {
    category: 'convention',
    text: 'Always use strict TypeScript and run npm test.',
  });

  const astraPrompts: string[] = [];
  const heliumPrompts: string[] = [];
  const reviewPrompts: string[] = [];
  let reviewPass = 0;
  let astraTurn = 0;
  let expireAstraOnce = false;
  let astraThreadStarts = 0;

  const codex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread(opts) {
      if (!opts.ephemeral) {
        astraThreadStarts += 1;
        return `astra-th-${astraThreadStarts}`;
      }
      return `sol-th-${Date.now()}-${Math.random()}`;
    },
    isThreadLoaded() {
      return !expireAstraOnce;
    },
    async resumeThread() {
      expireAstraOnce = false;
      throw new Error('thread not found: expired');
    },
    async runTurn<T>(opts: any) {
      if (opts.outputSchema === (SOL_VERDICT_JSON_SCHEMA as any)) {
        reviewPrompts.push(opts.text);
        reviewPass += 1;
        const verdict: SolVerdictOutput =
          reviewPass === 1
            ? {
                approved: false,
                max_gravity: 'high',
                final_user_response: null,
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: 'Missing null guard in handler',
                issues: [
                  {
                    id: 'iss-null-1',
                    gravity: 'high',
                    category: 'future_landmine',
                    subcategory: 'logic_bug',
                    file: 'src/handler.ts',
                    start_line: 12,
                    end_line: 14,
                    why_it_matters: 'Crashes on undefined input.',
                    suggested_fix: 'Check for null/undefined before dereferencing.',
                  },
                ],
              }
            : {
                approved: true,
                max_gravity: 'none',
                final_user_response: 'Verified null guard and approved.',
                docs_updated: [],
                optional_low_notes: [],
                rejection_headline: null,
                issues: [],
              };
        return { turnId: `r-${reviewPass}`, rawText: JSON.stringify(verdict), parsed: verdict as T, durationMs: 5 };
      }

      astraPrompts.push(opts.text);
      astraTurn += 1;
      const out: AstraTurnOutput =
        astraTurn === 1
          ? {
              mode: 'delegate_to_helium',
              chat_response: 'Delegating handler update.',
              delegation: {
                task_title: 'Fix handler safety',
                review_needed: true,
                review_reason: 'Logic bug risk',
                helium_instructions: {
                  objective: 'Handle missing payloads cleanly.',
                  target_files: ['src/handler.ts'],
                  invariants_to_preserve: ['Keep exported signature'],
                  verification_commands: ['npm test'],
                },
                sol_verification: {
                  effort: 'medium',
                  must_verify: ['Null input returns 400'],
                  summary_instructions: 'Summarize change.',
                },
              },
            }
          : astraTurn === 2
            ? {
                mode: 'delegate_to_helium',
                chat_response: 'Small doc tweak without review.',
                delegation: {
                  task_title: 'Update comment',
                  review_needed: false,
                  review_reason: 'Single comment edit.',
                  helium_instructions: {
                    objective: 'Clarify comment.',
                    target_files: ['src/handler.ts'],
                    invariants_to_preserve: [],
                    verification_commands: [],
                  },
                  sol_verification: {
                    effort: 'low',
                    must_verify: [],
                    summary_instructions: 'Summarize.',
                  },
                },
              }
            : {
                mode: 'chat_only',
                chat_response: 'Recovered with full task history.',
                delegation: null,
              };
      return { turnId: `a-${astraTurn}`, rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium(opts) {
      heliumPrompts.push(opts.prompt);
      const pass = heliumPrompts.length;
      return {
        conversationId: `h-${pass}`,
        status: 'SUCCESS',
        responseText: pass === 1 ? 'Updated handler. Did not run tests yet.' : 'Added null guard. npm test passed (exit code 0).',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry: store,
    projectMemoryStore: projectMemory,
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
        changedFiles: ['src/handler.ts'],
        statusShort: 'M src/handler.ts',
        diffText: '+if (!input) return 400;',
        untrackedSnapshots: [],
        hadPreExistingDirtyFiles: false,
      }),
    },
  });

  try {
    await orch.handleUserPrompt('Harden handler', tmpDir);

    // Astra received project memory framed as subordinate quoted data
    assert.ok(astraPrompts[0].includes('Quoted Stored Data (Subordinate to Current User Instructions'));
    assert.ok(astraPrompts[0].includes('Always use strict TypeScript and run npm test.'));

    // Helium pass 1 received project memory + requirements
    assert.ok(heliumPrompts[0].includes('Always use strict TypeScript and run npm test.'));
    assert.ok(heliumPrompts[0].includes('Handle missing payloads cleanly.'));

    // Reviewer pass 1 received acceptance criteria, test provenance (not_run), and fresh-evidence rule
    assert.ok(reviewPrompts[0].includes('Always use strict TypeScript and run npm test.'));
    assert.ok(reviewPrompts[0].includes('Null input returns 400'));
    assert.ok(reviewPrompts[0].includes('not_run'));
    assert.ok(reviewPrompts[0].includes('never substitute for checking the latest workspace evidence') || reviewPrompts[0].includes('Never let a remembered approval substitute for checking the latest workspace evidence'));

    // Revise via Helium -> pass 2 gets actionable open finding & reviewer pass 2 sees addressed_claimed + helium_reported test
    await orch.handleIntervention('helium', 'Guard null explicitly');
    assert.ok(heliumPrompts[1].includes('[open]'));
    assert.ok(heliumPrompts[1].includes('Crashes on undefined input.'));
    assert.ok(reviewPrompts[1].includes('[addressed_claimed]'));
    assert.ok(reviewPrompts[1].includes('helium_reported'));
    assert.ok(reviewPrompts[1].includes('Missing null guard in handler'));

    // Skipped review task records completed_no_review in task history
    await orch.handleUserPrompt('Tweak comment', tmpDir);
    const histAfterSkip = orch.getStateSnapshot().memory.taskHistory;
    assert.equal(histAfterSkip[0].status, 'completed_no_review');
    assert.equal(histAfterSkip[1].status, 'approved_after_revisions');

    // Simulate expired Astra thread -> recreated thread STILL gets project memory + task overview + decisions
    expireAstraOnce = true;
    await orch.handleUserPrompt('What did we finish?', tmpDir);
    assert.equal(astraThreadStarts, 2);
    assert.ok(astraPrompts[2].includes('Always use strict TypeScript and run npm test.'));
    assert.ok(astraPrompts[2].includes('Fix handler safety'));
    assert.ok(astraPrompts[2].includes('Guard null explicitly'));
    assert.ok(astraPrompts[2].includes('Update comment'));
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Shared reviewer prompt is used by Sol reviews and read-only follow-up Q&A keeps context and framing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-shared-sol-followup-'));
  const store = new TelemetryStore(tmpDir);
  const solDevInstructions: string[] = [];
  const followupCalls: Array<{ text: string; allowWorkspaceWrite?: boolean; sandbox?: string }> = [];
  let lastSandbox = '';

  const mockCodex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread(opts) {
      lastSandbox = opts.sandbox ?? '';
      if (opts.ephemeral) {
        solDevInstructions.push(opts.developerInstructions ?? '');
        return `sol-t-${solDevInstructions.length}`;
      }
      return 'astra-t';
    },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 'astra-t') {
        const plan: AstraTurnOutput = {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating.',
          delegation: {
            task_title: 'Check follow-up framing',
            helium_instructions: {
              objective: 'Edit file',
              target_files: ['src/x.ts'],
              invariants_to_preserve: ['Keep behavior'],
              verification_commands: [],
            },
            sol_verification: { effort: 'medium', must_verify: ['Check edge case'], summary_instructions: 'Done' },
          },
        };
        return { turnId: 'a1', rawText: '', parsed: plan as T, durationMs: 5 };
      }
      if (!opts.outputSchema) {
        followupCalls.push({
          text: opts.text,
          allowWorkspaceWrite: opts.allowWorkspaceWrite,
          sandbox: lastSandbox,
        });
        return { turnId: 'f1', rawText: 'Plain Q&A answer.', parsed: 'Plain Q&A answer.' as T, durationMs: 5 };
      }
      const rej: SolVerdictOutput = {
        approved: false,
        max_gravity: 'medium',
        final_user_response: null,
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: 'Edge case missed',
        issues: [
          {
            id: 'ISS-1',
            gravity: 'medium',
            category: 'task_inconsistency',
            subcategory: 'logic_bug',
            file: 'src/x.ts',
            start_line: 3,
            end_line: 3,
            why_it_matters: 'Zero input unhandled.',
            suggested_fix: 'Handle zero.',
          },
        ],
      };
      return { turnId: 'r1', rawText: '', parsed: rej as T, durationMs: 5 };
    },
    dispose() {},
  };

  const mockHelium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium() {
      return { conversationId: 'h1', status: 'SUCCESS', responseText: 'Updated', durationSeconds: 1, stepsSummary: [] };
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    getPrompt: (role) => (role === 'reviewer' ? 'ONE-SHARED-REVIEWER-RULE' : role.toUpperCase()),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/x.ts'], statusShort: 'M src/x.ts', diffText: '+code', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    await orch.handleUserPrompt('Fix edge case', tmpDir);
    assert.deepEqual(solDevInstructions, ['ONE-SHARED-REVIEWER-RULE']);

    await orch.handleIntervention('sol', 'Why is zero a problem?');
    assert.equal(followupCalls.length, 1);
    assert.equal(followupCalls[0].allowWorkspaceWrite, false);
    assert.match(followupCalls[0].text, /Read-Only Q&A/i);
    assert.match(followupCalls[0].text, /Do NOT issue a new approval or rejection verdict/i);
    assert.match(followupCalls[0].text, /do NOT edit any files or documentation/i);
    assert.equal(orch.getStateSnapshot().phase, 'awaiting_intervention');
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator records actual model, role, and effort for throttle planner, Helium fallback, reviewer, and survives journal failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-usage-labels-'));
  const store = new TelemetryStore(tmpDir);
  let clockMs = Date.parse('2026-12-23T11:00:00.000Z');
  const now = () => {
    clockMs += 100;
    return clockMs;
  };
  let codex5hUsed = 80; // 20% remaining -> triggers throttle planner (gpt-6.2-sol high)
  let claude5hRem = 0.8;
  let gemini5hRem = 0.7;

  const usageManager = new ActiveUsageManager(
    {
      readCodexRateLimits: async () => ({
        ordinaryUsageAllowed: true,
        planType: 'plus',
        primaryUsedPct: codex5hUsed,
        primaryWindowMins: 300,
        primaryResetsAtUnix: Math.floor((clockMs + 3 * 3600_000) / 1000),
        primaryValid: true,
        secondaryUsedPct: 30,
        secondaryWindowMins: 10080,
        secondaryResetsAtUnix: Math.floor((clockMs + 5 * 86_400_000) / 1000),
        secondaryValid: true,
      }),
      readAntigravityUsage: async () => [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: gemini5hRem, reset_time: new Date(clockMs + 4 * 3600_000).toISOString() },
            { id: 'gemini-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.75, reset_time: new Date(clockMs + 6 * 86_400_000).toISOString() },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: '5h', window: '5h', remaining_fraction: claude5hRem, reset_time: new Date(clockMs + 4 * 3600_000).toISOString() },
            { id: '3p-weekly', name: 'wk', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(clockMs + 6 * 86_400_000).toISOString() },
          ],
        },
      ],
    },
    { now }
  );

  const codexModels: DiscoveredModel[] = [
    { id: 'gpt-6.3-astra', displayName: 'Astra', provider: 'codex', efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.2-sol', displayName: 'Sol', provider: 'codex', efforts: ['low', 'medium', 'high'] },
  ];
  const heliumModels: DiscoveredModel[] = [
    { id: 'gemini-helium-high', displayName: 'Gemini Helium (High)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-high', displayName: 'Claude Sonnet 5.5 (High)', provider: 'antigravity' },
    { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 (Medium)', provider: 'antigravity' },
  ];

  const mockCodex: ICodexDriver = {
    listModels: async () => codexModels,
    startThread: async () => 't-throttle',
    runTurn: async () => {
      codex5hUsed += 2; // 2 pp consumed
      return {
        turnId: 'turn-1',
        rawText: '{}',
        durationMs: 100,
        parsed: {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating.',
          delegation: {
            task_title: 'Test actual model labeling',
            review_needed: true,
            review_reason: 'Verify labeling',
            helium_instructions: {
              objective: 'Do work',
              target_files: ['src/a.ts'],
              invariants_to_preserve: [],
              verification_commands: [],
            },
            sol_verification: {
              effort: 'medium',
              must_verify: ['done'],
              summary_instructions: 'summarize',
            },
          },
        } as unknown as any,
      };
    },
    dispose: () => {},
  };

  let heliumAttempt = 0;
  const mockHelium: IHeliumDriver = {
    listModels: async () => heliumModels,
    runHelium: async (opts) => {
      heliumAttempt += 1;
      if (heliumAttempt === 1) {
        return {
          conversationId: 'h-1',
          status: 'FAILED',
          responseText: '',
          durationSeconds: 1,
          stepsSummary: [],
          quotaExhausted: {
            poolId: 'antigravity_gemini',
            provider: 'antigravity',
            reason: 'Gemini quota reached',
            resetsAtIso: null,
            retryAfterMs: 60_000,
          },
        };
      }
      assert.equal(opts.model, 'claude-sonnet-5-5-high');
      claude5hRem = 0.76; // 4 pp consumed on claude pool by fallback coding
      return {
        conversationId: 'h-2',
        status: 'SUCCESS',
        responseText: 'Implemented via fallback.',
        durationSeconds: 2,
        stepsSummary: [],
      };
    },
    runReview: async () => {
      claude5hRem = 0.73; // 3 pp consumed by sonnet reviewer
      return {
        conversationId: 'r-1',
        rawText: '{}',
        durationSeconds: 1,
        totalTokens: 100,
        parsed: {
          approved: true,
          max_gravity: 'none',
          final_user_response: 'Approved.',
          docs_updated: [],
          optional_low_notes: [],
          rejection_headline: null,
          issues: [],
        } as unknown as any,
      };
    },
  };

  const orch = new AgentBridgeOrchestrator({
    codex: mockCodex,
    helium: mockHelium,
    telemetry: store,
    usageManager,
    now,
    getDiscoveredModels: () => ({ codexModels, heliumModels }),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      astraThrottleMode: 'alternate_model',
      astraThrottleModel: 'gpt-6.2-sol',
      astraThrottleEffort: 'high',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      reviewerEffort: 'medium',
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      heliumSkipPermissions: true,
    }),
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['src/a.ts'], statusShort: 'M src/a.ts', diffText: '+a', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    await orch.handleUserPrompt('Implement feature with fallback', tmpDir);
    assert.equal(orch.getStateSnapshot().phase, 'idle');

    const summary = await store.getSummary();
    const groups = summary.modelQuotaUsage?.groups ?? [];
    // 1. Throttle planner (gpt-6.2-sol, high, codex)
    const throttleGroup = groups.find((g) => g.role === 'astra_throttle');
    assert.ok(throttleGroup);
    assert.equal(throttleGroup.modelId, 'gpt-6.2-sol');
    assert.equal(throttleGroup.effort, 'high');
    assert.equal(throttleGroup.poolId, 'codex');
    assert.equal(throttleGroup.isThrottlePlanner, true);
    assert.equal(throttleGroup.fiveHour.sampleCount, 1);
    assert.equal(throttleGroup.fiveHour.meanDeltaPct, 2);

    // 2. Primary Helium rejected by quota (kept separate from successful means)
    const heliumReject = groups.find((g) => g.role === 'helium_coding');
    assert.ok(heliumReject);
    assert.equal(heliumReject.modelId, 'gemini-helium-high');
    assert.equal(heliumReject.quotaRejectedTurns, 1);
    assert.equal(heliumReject.successTurns, 0);
    assert.equal(heliumReject.fiveHour.meanDeltaPct, null);

    // 3. Fallback Helium coding (actual fallback model claude-sonnet-5-5-high, high, antigravity_claude)
    const heliumFallback = groups.find((g) => g.role === 'helium_fallback');
    assert.ok(heliumFallback);
    assert.equal(heliumFallback.modelId, 'claude-sonnet-5-5-high');
    assert.equal(heliumFallback.effort, 'high');
    assert.equal(heliumFallback.poolId, 'antigravity_claude');
    assert.equal(heliumFallback.usedFallback, true);
    assert.equal(heliumFallback.fiveHour.sampleCount, 1);
    assert.ok(Math.abs((heliumFallback.fiveHour.meanDeltaPct ?? 0) - 4) < 0.05);

    // 4. Reviewer (claude-sonnet-5-5-medium, medium, antigravity_claude)
    const reviewerGroup = groups.find((g) => g.role === 'review');
    assert.ok(reviewerGroup);
    assert.equal(reviewerGroup.modelId, 'claude-sonnet-5-5-medium');
    assert.equal(reviewerGroup.effort, 'medium');
    assert.equal(reviewerGroup.poolId, 'antigravity_claude');
    assert.equal(reviewerGroup.fiveHour.sampleCount, 1);
    assert.ok(Math.abs((reviewerGroup.fiveHour.meanDeltaPct ?? 0) - 3) < 0.05);

    // 5. Journal failure does NOT alter orchestration
    const journal = store.getUsageJournal();
    journal.beginTurn = () => {
      throw new Error('simulated disk failure');
    };
    await orch.handleUserPrompt('Run with failing journal', tmpDir);
    assert.equal(orch.getStateSnapshot().phase, 'idle');
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeValidJpegAttachment(name = 'ui-bug.jpg', width = 640, height = 480) {
  const buf = Buffer.alloc(35);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xe0; buf.writeUInt16BE(16, 4);
  buf.write('JFIF\0', 6, 'ascii');
  buf[11] = 1; buf[12] = 1;
  buf[13] = 0; buf.writeUInt16BE(1, 14); buf.writeUInt16BE(1, 16);
  buf[18] = 0; buf[19] = 0;
  buf[20] = 0xff; buf[21] = 0xc0; buf.writeUInt16BE(11, 22);
  buf[24] = 8;
  buf.writeUInt16BE(height, 25);
  buf.writeUInt16BE(width, 27);
  buf[29] = 1; buf[30] = 1; buf[31] = 0x11; buf[32] = 0;
  buf[33] = 0xff; buf[34] = 0xd9;
  const res = validateImageBuffer({ bytes: buf, name });
  assert.ok(res.ok);
  return res.attachment;
}

test('Orchestrator forwards JPEG/PNG images for image-only and mixed turns, keeps bytes out of storage/telemetry, and handles text-only planner models cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-orch-img-'));
  const sessionStore = new ChatSessionStore(tmpDir);
  const store = new TelemetryStore(tmpDir);
  const jpeg = makeValidJpegAttachment('mockup.jpg', 320, 200);
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const pngRes = validateImageBuffer({ bytes: pngBytes, name: 'screenshot.png' });
  assert.ok(pngRes.ok);
  const png = pngRes.attachment;

  const codexTurns: Array<{ model?: string; text: string; images?: any[] }> = [];
  const heliumPrompts: string[] = [];

  const codex: ICodexDriver = {
    listModels: async () => [],
    startThread: async () => 'thr-img',
    runTurn: async (opts) => {
      codexTurns.push({ model: opts.model, text: opts.text, images: opts.images });
      if (codexTurns.length === 1) {
        return {
          turnId: 't1',
          rawText: '{}',
          durationMs: 10,
          parsed: {
            mode: 'chat_only',
            chat_response: 'I see the image.',
            delegation: null,
          } as any,
        };
      }
      return {
        turnId: 't2',
        rawText: '{}',
        durationMs: 10,
        parsed: {
          mode: 'delegate_to_helium',
          chat_response: 'Delegating visual update.',
          delegation: {
            task_title: 'Update button alignment',
            review_needed: false,
            review_reason: 'Small visual fix.',
            helium_instructions: {
              objective: 'Align the Send button right beside the attach icon as shown.',
              target_files: ['src/webview/webviewHtml.ts'],
              invariants_to_preserve: ['Keep Ctrl+Enter working.'],
              verification_commands: [],
            },
            sol_verification: {
              effort: 'low',
              must_verify: ['Verify alignment matches described mockup.'],
              summary_instructions: 'Summarize update.',
            },
          },
        } as any,
      };
    },
    dispose: () => {},
  };

  const helium: IHeliumDriver = {
    listModels: async () => [],
    runHelium: async (opts) => {
      heliumPrompts.push(opts.prompt);
      return {
        conversationId: 'hel-img',
        status: 'SUCCESS',
        responseText: 'Updated button alignment.',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
  };

  let astraModel = 'gpt-6.3-astra';
  let throttleModel = 'gpt-text-only';
  let reserveActive = false;
  const codexModels: any[] = [
    { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex', inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-text-only', displayName: 'Text Only', provider: 'codex', inputModalities: ['text'], efforts: ['low', 'medium', 'high'] },
    { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'codex', inputModalities: ['text', 'image'], efforts: ['low', 'medium', 'high'] },
  ];

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: reserveActive ? 85 : 20,
      primaryWindowMins: 300,
      primaryResetsAtUnix: Math.floor(Date.now() / 1000) + 3600,
      secondaryUsedPct: 10,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: Math.floor(Date.now() / 1000) + 86400,
    }),
    readAntigravityUsage: async () => [],
  });

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry: store,
    usageManager,
    sessionStore,
    getConfig: () => ({
      astraModel,
      astraEffort: 'medium',
      astraThrottleMode: 'alternate_model',
      astraThrottleModel: throttleModel,
      astraThrottleEffort: 'high',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      reviewPassEnabled: false,
      reviewerEffort: 'medium',
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      heliumSkipPermissions: true,
    }),
    getDiscoveredModels: () => ({ codexModels, heliumModels: [] }),
    gitHooks: {
      captureBaseline: async (ws) => ({ workspacePath: ws, headSha: 'abc', dirtyFiles: [], untrackedFiles: [], timestampIso: new Date().toISOString() } as any),
      captureDelta: async () => ({ changedFiles: [], statusShort: '', diffText: '', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    // 1. Image-only turn succeeds and attaches JPEG to codex.runTurn + metadata-only timeline
    let accepted1 = false;
    await orch.handleUserPrompt('', tmpDir, {
      images: [jpeg],
      onAccepted: () => { accepted1 = true; },
    });
    assert.equal(accepted1, true);
    assert.equal(codexTurns.length, 1);
    assert.equal(codexTurns[0].images?.length, 1);
    assert.equal(codexTurns[0].images?.[0].base64Data, jpeg.base64Data);
    assert.match(codexTurns[0].text, /helium_instructions\.objective/i);

    const userMsg1 = orch.getStateSnapshot().timeline.find((e) => e.role === 'user');
    assert.ok(userMsg1?.attachments?.length === 1);
    assert.equal((userMsg1.attachments[0] as any).base64Data, undefined);
    assert.equal(orch.getStateSnapshot().sessionTitle, 'Image: mockup.jpg');

    // 2. Reserve active with text-only throttle planner falls back to image-capable primary Astra
    reserveActive = true;
    await orch.handleUserPrompt('Fix this layout', tmpDir, { images: [png] });
    assert.equal(codexTurns.length, 2);
    assert.equal(codexTurns[1].model, 'gpt-6.3-astra');
    assert.equal(codexTurns[1].images?.length, 1);
    assert.equal(codexTurns[1].images?.[0].mimeType, 'image/png');
    assert.equal(heliumPrompts.length, 1);
    // Helium prompt contains text brief only — never raw base64
    assert.ok(!heliumPrompts[0].includes(png.base64Data));
    assert.ok(!heliumPrompts[0].includes(jpeg.base64Data));

    // 3. Reserve active with image-capable throttle planner sends image to throttle planner
    throttleModel = 'gpt-6.2-sol';
    await orch.handleUserPrompt('Check spacing', tmpDir, { images: [jpeg] });
    assert.equal(codexTurns.length, 3);
    assert.equal(codexTurns[2].model, 'gpt-6.2-sol');
    assert.equal(codexTurns[2].images?.length, 1);

    // 4. Text-only primary & text-only throttle rejects BEFORE acceptance (never drops image)
    astraModel = 'gpt-text-only';
    throttleModel = 'gpt-text-only';
    let acceptedBad = false;
    await assert.rejects(
      () =>
        orch.handleUserPrompt('Should fail', tmpDir, {
          images: [jpeg],
          onAccepted: () => { acceptedBad = true; },
        }),
      /does not support image inputs/i
    );
    assert.equal(acceptedBad, false);
    assert.equal(codexTurns.length, 3);

    // 5. Verify zero base64 or data URLs leaked into persisted session JSON or telemetry export
    const sessionDisk = fs.readFileSync(path.join(tmpDir, 'chat-sessions.json'), 'utf8');
    assert.ok(!sessionDisk.includes(jpeg.base64Data));
    assert.ok(!sessionDisk.includes(png.base64Data));
    assert.doesNotMatch(sessionDisk, /data:image\//i);
    assert.match(sessionDisk, /mockup\.jpg/);

    const telemetryBundle = JSON.stringify(await store.exportBundle());
    assert.ok(!telemetryBundle.includes(jpeg.base64Data));
    assert.ok(!telemetryBundle.includes(png.base64Data));
    assert.doesNotMatch(telemetryBundle, /data:image\//i);
  } finally {
    orch.dispose();
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
