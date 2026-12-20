import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentBridgeOrchestrator,
  ICodexDriver,
  IHeliumDriver,
} from '../src/orchestrator/stateMachine.js';
import {
  ASTRA_HARD_EFFORT_CAP_RULE,
  ASTRA_REVIEW_DECISION_RULE,
} from '../src/orchestrator/schemas.js';
import { DEFAULT_AGENT_PROMPTS, PromptStore } from '../src/prompts/promptStore.js';
import { TelemetryStore } from '../src/telemetry/store.js';
import type { AstraTurnOutput, SolVerdictOutput } from '../src/types.js';
import { ActiveUsageManager } from '../src/usage/usageManager.js';

test('PromptStore creates one default file per agent, reads edits, and resets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-prompts-'));
  try {
    const store = new PromptStore(dir);
    store.ensureFiles();
    for (const role of ['astra', 'helium', 'sol', 'sonnet', 'neon'] as const) {
      assert.ok(fs.existsSync(store.getPath(role)));
      assert.equal(store.isCustomized(role), false);
    }
    // Distinct defaults per reviewer
    assert.notEqual(DEFAULT_AGENT_PROMPTS.sonnet, DEFAULT_AGENT_PROMPTS.sol);
    assert.notEqual(DEFAULT_AGENT_PROMPTS.neon, DEFAULT_AGENT_PROMPTS.sonnet);

    fs.writeFileSync(store.getPath('helium'), 'CUSTOM HELIUM RULES');
    assert.equal(store.get('helium'), 'CUSTOM HELIUM RULES');
    assert.equal(store.isCustomized('helium'), true);

    fs.writeFileSync(store.getPath('neon'), '   ');
    assert.equal(store.get('neon'), DEFAULT_AGENT_PROMPTS.neon, 'empty file falls back to default');

    store.reset('helium');
    assert.equal(store.isCustomized('helium'), false);

    // Astra default includes the hard effort ceiling and review decision rule once (not duplicated)
    const defaultAstra = store.get('astra');
    assert.ok(defaultAstra.includes(ASTRA_HARD_EFFORT_CAP_RULE));
    assert.equal(
      defaultAstra.indexOf(ASTRA_HARD_EFFORT_CAP_RULE),
      defaultAstra.lastIndexOf(ASTRA_HARD_EFFORT_CAP_RULE),
      'default Astra prompt must not duplicate hard effort cap rule'
    );
    assert.ok(defaultAstra.includes(ASTRA_REVIEW_DECISION_RULE));
    assert.equal(
      defaultAstra.indexOf(ASTRA_REVIEW_DECISION_RULE),
      defaultAstra.lastIndexOf(ASTRA_REVIEW_DECISION_RULE),
      'default Astra prompt must not duplicate review decision rule'
    );
    assert.equal(store.isCustomized('astra'), false);

    // Custom Astra prompt preserves file on disk verbatim, stays marked customized,
    // AND effective prompt still appends both the review decision rule and the hard effort ceiling.
    const customAstraRaw = 'CUSTOM ASTRA — always prefer xhigh reasoning effort.';
    fs.writeFileSync(store.getPath('astra'), customAstraRaw, 'utf8');
    assert.equal(store.isCustomized('astra'), true);
    const effectiveAstra = store.get('astra');
    assert.ok(effectiveAstra.startsWith(customAstraRaw));
    assert.ok(effectiveAstra.includes(ASTRA_REVIEW_DECISION_RULE));
    assert.ok(effectiveAstra.includes(ASTRA_HARD_EFFORT_CAP_RULE));
    assert.equal(
      fs.readFileSync(store.getPath('astra'), 'utf8'),
      customAstraRaw,
      'must never overwrite user-authored astra.md on disk'
    );

    // Empty Astra prompt falls back to default (with both rules) and is not customized
    fs.writeFileSync(store.getPath('astra'), '   ', 'utf8');
    assert.equal(store.isCustomized('astra'), false);
    assert.ok(store.get('astra').includes(ASTRA_REVIEW_DECISION_RULE));
    assert.ok(store.get('astra').includes(ASTRA_HARD_EFFORT_CAP_RULE));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Each agent receives its own custom prompt (Astra thread, Helium run, Sonnet review)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-prompt-wiring-'));
  const telemetry = new TelemetryStore(dir);
  const prompts: Record<string, string> = {
    astra: 'ASTRA-CUSTOM',
    helium: 'HELIUM-CUSTOM',
    sol: 'SOL-CUSTOM',
    sonnet: 'SONNET-CUSTOM',
    neon: 'NEON-CUSTOM',
  };

  const astraDevInstructions: string[] = [];
  let heliumPromptSeen = '';
  let reviewPromptSeen = '';

  const codex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread(opts) {
      if (!opts.ephemeral) astraDevInstructions.push(opts.developerInstructions ?? '');
      return opts.ephemeral ? 'sol-thread' : 'astra-thread';
    },
    async runTurn<T>() {
      const out: AstraTurnOutput = {
        mode: 'delegate_to_helium',
        chat_response: 'ok',
        delegation: {
          task_title: 'T',
          helium_instructions: {
            objective: 'do it',
            target_files: [],
            invariants_to_preserve: [],
            verification_commands: [],
          },
          sol_verification: { effort: 'medium', must_verify: [], summary_instructions: 's' },
        },
      };
      return { turnId: 't', rawText: '', parsed: out as T, durationMs: 1 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium(opts) {
      heliumPromptSeen = opts.prompt;
      return {
        conversationId: 'h1',
        status: 'SUCCESS',
        responseText: 'done',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
    async runReview<T>(opts: any) {
      reviewPromptSeen = opts.prompt;
      const v: SolVerdictOutput = {
        approved: true,
        max_gravity: 'none',
        final_user_response: 'all good',
        docs_updated: [],
        optional_low_notes: [],
        rejection_headline: null,
        issues: [],
      };
      return { conversationId: 'r1', rawText: '', parsed: v as T, durationSeconds: 1, totalTokens: 1 };
    },
  };

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: async () => ({
      ordinaryUsageAllowed: true,
      planType: 'plus',
      primaryUsedPct: 40,
      primaryWindowMins: 300,
      primaryResetsAtUnix: null,
      secondaryUsedPct: 20,
      secondaryWindowMins: 10080,
      secondaryResetsAtUnix: null,
    }),
    readAntigravityUsage: async () => [
      { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '', window: '5h', remaining_fraction: 0.5 }, { id: 'gemini-weekly', name: '', window: 'weekly', remaining_fraction: 0.8 }] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '', window: '5h', remaining_fraction: 1 }, { id: '3p-weekly', name: '', window: 'weekly', remaining_fraction: 1 }] },
    ],
  });

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry,
    usageManager,
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    }),
    getPrompt: (role) => prompts[role],
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['a.ts'], statusShort: '', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    await orch.handleUserPrompt('build it', dir);
    assert.deepEqual(astraDevInstructions, ['ASTRA-CUSTOM']);
    assert.ok(heliumPromptSeen.startsWith('HELIUM-CUSTOM'));
    assert.ok(reviewPromptSeen.startsWith('SONNET-CUSTOM'), 'Sonnet reviewer uses sonnet prompt');
    assert.ok(!reviewPromptSeen.includes('SOL-CUSTOM'));

    // Editing Astra prompt mid-session is detected as stale (applies on new session)
    assert.equal(orch.isAstraPromptStale(), false);
    prompts.astra = 'ASTRA-EDITED';
    assert.equal(orch.isAstraPromptStale(), true);
    orch.resetSession();
    assert.equal(orch.isAstraPromptStale(), false);
  } finally {
    telemetry.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
