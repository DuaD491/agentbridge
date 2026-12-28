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
  NEON_SYSTEM_INSTRUCTIONS,
  REVIEWER_SYSTEM_INSTRUCTIONS,
  SOL_SYSTEM_INSTRUCTIONS,
  SONNET_SYSTEM_INSTRUCTIONS,
} from '../src/orchestrator/schemas.js';
import {
  AGENT_PROMPT_LABELS,
  AGENT_PROMPT_ROLES,
  DEFAULT_AGENT_PROMPTS,
  PromptStore,
} from '../src/prompts/promptStore.js';
import { TelemetryStore } from '../src/telemetry/store.js';
import type { AstraTurnOutput, DiscoveredModel, ReviewerFamily, SolVerdictOutput } from '../src/types.js';
import { ActiveUsageManager } from '../src/usage/usageManager.js';
import { isQuotaExhaustedError, QuotaExhaustedError } from '../src/usage/quotaError.js';

test('PromptStore exposes only Astra, Helium, and neutral Reviewer, reads edits, and resets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-prompts-'));
  try {
    assert.deepEqual(AGENT_PROMPT_ROLES, ['astra', 'helium', 'reviewer']);
    assert.deepEqual(Object.keys(AGENT_PROMPT_LABELS).sort(), ['astra', 'helium', 'reviewer']);
    assert.equal(DEFAULT_AGENT_PROMPTS.reviewer, REVIEWER_SYSTEM_INSTRUCTIONS);
    assert.doesNotMatch(
      REVIEWER_SYSTEM_INSTRUCTIONS,
      /\b(?:Sol|Sonnet|Neon|Claude|Gemini|Codex)\b/i,
      'default Reviewer prompt must be provider-neutral'
    );

    const store = new PromptStore(dir);
    const migration = store.ensureFiles();
    assert.equal(migration.status, 'created_default');
    assert.deepEqual(migration.conflictingFiles, []);

    for (const role of AGENT_PROMPT_ROLES) {
      assert.ok(fs.existsSync(store.getPath(role)));
      assert.equal(store.isCustomized(role), false);
    }
    // Legacy files are not created on fresh installs
    for (const legacy of ['sol.md', 'sonnet.md', 'neon.md']) {
      assert.equal(fs.existsSync(path.join(store.getDirectory(), legacy)), false);
    }

    fs.writeFileSync(store.getPath('helium'), 'CUSTOM HELIUM RULES');
    assert.equal(store.get('helium'), 'CUSTOM HELIUM RULES');
    assert.equal(store.isCustomized('helium'), true);

    fs.writeFileSync(store.getPath('reviewer'), '   ');
    assert.equal(store.get('reviewer'), DEFAULT_AGENT_PROMPTS.reviewer, 'empty file falls back to default');
    assert.equal(store.isCustomized('reviewer'), false);

    fs.writeFileSync(store.getPath('reviewer'), 'CUSTOM SHARED REVIEWER RULES\r\n');
    assert.equal(store.get('reviewer'), 'CUSTOM SHARED REVIEWER RULES');
    assert.equal(store.isCustomized('reviewer'), true);

    store.reset('helium');
    assert.equal(store.isCustomized('helium'), false);
    store.reset('reviewer');
    assert.equal(store.isCustomized('reviewer'), false);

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

    // Loosened default Astra guidance allows repo inspection, reversible assumptions,
    // clarifying questions on scope/risk ambiguity, and concise outcome-based delegation.
    assert.match(defaultAstra, /inspect workspace files/i);
    assert.match(defaultAstra, /reversible assumptions/i);
    assert.match(defaultAstra, /outcome-based delegation/i);
    assert.match(defaultAstra, /avoid prescribing routine implementation details/i);
    assert.match(defaultAstra, /guessing exact files/i);
    assert.match(defaultAstra, /agentbridge-memory/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PromptStore migrates legacy reviewer prompts safely without deleting or overwriting files', () => {
  // 1. All stock legacy files -> neutral default created, legacy files preserved
  const dirStock = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-mig-stock-'));
  try {
    const promptsDir = path.join(dirStock, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'sol.md'), SOL_SYSTEM_INSTRUCTIONS.replace(/\n/g, '\r\n') + '\r\n');
    fs.writeFileSync(path.join(promptsDir, 'sonnet.md'), SONNET_SYSTEM_INSTRUCTIONS + '\n');
    fs.writeFileSync(path.join(promptsDir, 'neon.md'), '   \n');

    const store = new PromptStore(dirStock);
    const res = store.ensureFiles();
    assert.equal(res.status, 'created_default');
    assert.equal(store.get('reviewer'), DEFAULT_AGENT_PROMPTS.reviewer);
    assert.equal(store.isCustomized('reviewer'), false);
    assert.ok(fs.existsSync(path.join(promptsDir, 'sol.md')));
    assert.ok(fs.existsSync(path.join(promptsDir, 'sonnet.md')));
    assert.ok(fs.existsSync(path.join(promptsDir, 'neon.md')));
  } finally {
    fs.rmSync(dirStock, { recursive: true, force: true });
  }

  // 2. Single distinct custom legacy prompt (even if duplicated across two files with CRLF difference)
  const dirUnique = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-mig-unique-'));
  try {
    const promptsDir = path.join(dirUnique, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'sol.md'), 'CHECK SECURITY FIRST\n');
    fs.writeFileSync(path.join(promptsDir, 'sonnet.md'), SONNET_SYSTEM_INSTRUCTIONS + '\n');
    fs.writeFileSync(path.join(promptsDir, 'neon.md'), 'CHECK SECURITY FIRST\r\n\r\n');

    const store = new PromptStore(dirUnique);
    const res = store.ensureFiles();
    assert.equal(res.status, 'migrated_single_custom');
    assert.deepEqual(res.migratedFrom, ['sol', 'neon']);
    assert.deepEqual(res.conflictingFiles, []);
    assert.equal(store.get('reviewer'), 'CHECK SECURITY FIRST');
    assert.equal(store.isCustomized('reviewer'), true);
    // Legacy files untouched
    assert.equal(fs.readFileSync(path.join(promptsDir, 'sol.md'), 'utf8'), 'CHECK SECURITY FIRST\n');
    assert.equal(fs.readFileSync(path.join(promptsDir, 'neon.md'), 'utf8'), 'CHECK SECURITY FIRST\r\n\r\n');
  } finally {
    fs.rmSync(dirUnique, { recursive: true, force: true });
  }

  // 3. Conflicting legacy customizations -> neutral default, all originals preserved, one-time conflict status
  const dirConflict = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-mig-conflict-'));
  try {
    const promptsDir = path.join(dirConflict, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'sol.md'), 'SOL CUSTOM RULES\n');
    fs.writeFileSync(path.join(promptsDir, 'sonnet.md'), 'SONNET CUSTOM RULES\n');
    fs.writeFileSync(path.join(promptsDir, 'neon.md'), NEON_SYSTEM_INSTRUCTIONS + '\n');

    const store = new PromptStore(dirConflict);
    const first = store.ensureFiles();
    assert.equal(first.status, 'conflict_defaulted');
    assert.deepEqual(first.conflictingFiles, ['sol.md', 'sonnet.md']);
    assert.equal(first.promptsDir, promptsDir);
    assert.equal(store.get('reviewer'), DEFAULT_AGENT_PROMPTS.reviewer);
    assert.equal(store.isCustomized('reviewer'), false);
    assert.equal(fs.readFileSync(path.join(promptsDir, 'sol.md'), 'utf8'), 'SOL CUSTOM RULES\n');
    assert.equal(fs.readFileSync(path.join(promptsDir, 'sonnet.md'), 'utf8'), 'SONNET CUSTOM RULES\n');
    assert.ok(fs.existsSync(path.join(promptsDir, 'neon.md')));

    // Second startup sees existing reviewer.md -> no overwrite, no repeat conflict notice
    const second = store.ensureFiles();
    assert.equal(second.status, 'existing');
    assert.deepEqual(second.conflictingFiles, []);
  } finally {
    fs.rmSync(dirConflict, { recursive: true, force: true });
  }

  // 4. Existing reviewer.md (even empty) is never overwritten
  const dirExisting = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-mig-existing-'));
  try {
    const promptsDir = path.join(dirExisting, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'reviewer.md'), '   ');
    fs.writeFileSync(path.join(promptsDir, 'sol.md'), 'SOL CUSTOM SHOULD NOT OVERWRITE\n');

    const store = new PromptStore(dirExisting);
    const res = store.ensureFiles();
    assert.equal(res.status, 'existing');
    assert.equal(fs.readFileSync(path.join(promptsDir, 'reviewer.md'), 'utf8'), '   ');
    assert.equal(fs.readFileSync(path.join(promptsDir, 'sol.md'), 'utf8'), 'SOL CUSTOM SHOULD NOT OVERWRITE\n');
  } finally {
    fs.rmSync(dirExisting, { recursive: true, force: true });
  }
});

test('Shared Reviewer prompt reaches Sonnet, Neon, and Sol across review, revision, fallback, and read-only follow-ups', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-prompt-wiring-'));
  const telemetry = new TelemetryStore(dir);
  const prompts: Record<string, string> = {
    astra: 'ASTRA-CUSTOM',
    helium: 'HELIUM-CUSTOM',
    reviewer: 'SHARED-REVIEWER-V1',
  };

  const astraDevInstructions: string[] = [];
  const solThreadDevInstructions: Array<{ threadId: string; dev: string; sandbox?: string }> = [];
  const codexFollowupCalls: Array<{ threadId: string; text: string; allowWorkspaceWrite?: boolean }> = [];
  const agyReviewCalls: Array<{
    model: string;
    prompt: string;
    allowDocEdits?: boolean;
    resumeConversationId?: string | null;
  }> = [];
  let heliumPromptSeen = '';
  let solThreadCounter = 0;
  let forceSonnetQuotaFailOnce = false;
  let forceNeonQuotaFailOnce = false;
  let rejectNextReview = true;
  let currentStrategy: 'auto' | 'sol' = 'auto';

  const discoveredModels: DiscoveredModel[] = [
    { id: 'claude-sonnet-5-5-medium', displayName: 'Claude Sonnet 5.5 Medium', provider: 'antigravity' },
    { id: 'gemini-4-neon-medium', displayName: 'Gemini Neon Medium', provider: 'antigravity' },
  ];

  const codex: ICodexDriver = {
    async listModels() {
      return [{ id: 'gpt-6.2-sol', displayName: 'Sol', provider: 'codex' }];
    },
    async startThread(opts) {
      if (!opts.ephemeral) {
        astraDevInstructions.push(opts.developerInstructions ?? '');
        return 'astra-thread';
      }
      const tid = `sol-thread-${++solThreadCounter}`;
      solThreadDevInstructions.push({
        threadId: tid,
        dev: opts.developerInstructions ?? '',
        sandbox: opts.sandbox,
      });
      return tid;
    },
    async runTurn<T>(opts: any) {
      if (opts.threadId === 'astra-thread') {
        const out: AstraTurnOutput = {
          mode: 'delegate_to_helium',
          chat_response: 'ok',
          delegation: {
            task_title: 'Shared prompt test task',
            helium_instructions: {
              objective: 'do it',
              target_files: [],
              invariants_to_preserve: ['Keep invariants intact'],
              verification_commands: [],
            },
            sol_verification: { effort: 'medium', must_verify: ['Verify shared rules'], summary_instructions: 's' },
          },
        };
        return { turnId: 't', rawText: '', parsed: out as T, durationMs: 1 };
      }
      if (!opts.outputSchema) {
        codexFollowupCalls.push({
          threadId: opts.threadId,
          text: opts.text,
          allowWorkspaceWrite: opts.allowWorkspaceWrite,
        });
        return { turnId: 'fu', rawText: 'Sol read-only answer', parsed: 'Sol read-only answer' as T, durationMs: 1 };
      }
      const v: SolVerdictOutput = rejectNextReview
        ? {
            approved: false,
            max_gravity: 'high',
            final_user_response: null,
            docs_updated: [],
            optional_low_notes: [],
            rejection_headline: 'Sol flagged issue',
            issues: [
              {
                id: 'S-1',
                gravity: 'high',
                category: 'future_landmine',
                subcategory: 'logic_bug',
                file: 'a.ts',
                start_line: 1,
                end_line: 1,
                why_it_matters: 'Bug in a.ts',
                suggested_fix: 'Fix it',
              },
            ],
          }
        : {
            approved: true,
            max_gravity: 'none',
            final_user_response: 'Approved by Sol',
            docs_updated: [],
            optional_low_notes: [],
            rejection_headline: null,
            issues: [],
          };
      return { turnId: 'sv', rawText: '', parsed: v as T, durationMs: 1 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() {
      return discoveredModels;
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
      agyReviewCalls.push({
        model: opts.model,
        prompt: opts.prompt,
        allowDocEdits: opts.allowDocEdits,
        resumeConversationId: opts.resumeConversationId,
      });
      if (forceSonnetQuotaFailOnce && opts.model.includes('sonnet')) {
        forceSonnetQuotaFailOnce = false;
        throw new QuotaExhaustedError({
          poolId: 'antigravity_claude',
          provider: 'antigravity',
          reason: 'Sonnet 5h limit hit',
          resetsAtIso: null,
          retryAfterMs: null,
        });
      }
      if (forceNeonQuotaFailOnce && opts.model.includes('neon')) {
        forceNeonQuotaFailOnce = false;
        throw new QuotaExhaustedError({
          poolId: 'antigravity_gemini',
          provider: 'antigravity',
          reason: 'Neon 5h limit hit',
          resetsAtIso: null,
          retryAfterMs: null,
        });
      }
      if (!opts.jsonSchema) {
        return {
          conversationId: opts.resumeConversationId || 'agy-fu-1',
          rawText: 'Agy read-only answer',
          parsed: 'Agy read-only answer' as T,
          durationSeconds: 1,
          totalTokens: 1,
        };
      }
      const v: SolVerdictOutput = rejectNextReview
        ? {
            approved: false,
            max_gravity: 'high',
            final_user_response: null,
            docs_updated: [],
            optional_low_notes: [],
            rejection_headline: 'Agy flagged issue',
            issues: [
              {
                id: 'A-1',
                gravity: 'high',
                category: 'future_landmine',
                subcategory: 'logic_bug',
                file: 'a.ts',
                start_line: 1,
                end_line: 1,
                why_it_matters: 'Bug found',
                suggested_fix: 'Fix it',
              },
            ],
          }
        : {
            approved: true,
            max_gravity: 'none',
            final_user_response: 'all good',
            docs_updated: [],
            optional_low_notes: [],
            rejection_headline: null,
            issues: [],
          };
      return {
        conversationId: opts.model.includes('neon') ? 'neon-conv-1' : 'sonnet-conv-1',
        rawText: '',
        parsed: v as T,
        durationSeconds: 1,
        totalTokens: 1,
      };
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
      { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: '', window: '5h', remaining_fraction: 0.7 }, { id: 'gemini-weekly', name: '', window: 'weekly', remaining_fraction: 0.8 }] },
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: '', window: '5h', remaining_fraction: 1 }, { id: '3p-weekly', name: '', window: 'weekly', remaining_fraction: 1 }] },
    ],
  });

  const orch = new AgentBridgeOrchestrator({
    codex,
    helium,
    telemetry,
    usageManager,
    getDiscoveredModels: () => ({
      codexModels: [{ id: 'gpt-6.2-sol', displayName: 'Sol', provider: 'codex' }],
      heliumModels: discoveredModels,
    }),
    getConfig: () => ({
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: currentStrategy,
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'] as ReviewerFamily[],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    }),
    getPrompt: (role) => prompts[role],
    gitHooks: {
      captureBaseline: async (cwd) => ({ cwd, isGitRepo: true, hasHeadCommit: true, fileDigests: new Map(), hadDirtyFiles: false }),
      captureDelta: async () => ({ changedFiles: ['a.ts'], statusShort: 'M a.ts', diffText: '+x', untrackedSnapshots: [], hadPreExistingDirtyFiles: false }),
    },
  });

  try {
    // 1. Ordinary review on Sonnet uses shared Reviewer prompt
    await orch.handleUserPrompt('build it', dir);
    assert.deepEqual(astraDevInstructions, ['ASTRA-CUSTOM']);
    assert.ok(heliumPromptSeen.startsWith('HELIUM-CUSTOM'));
    assert.ok(agyReviewCalls[0].model.includes('sonnet'));
    assert.ok(agyReviewCalls[0].prompt.startsWith('SHARED-REVIEWER-V1'));
    assert.equal(agyReviewCalls[0].allowDocEdits, true);

    // 2. Follow-up on Sonnet with unchanged prompt preserves native continuation and read-only Q&A framing
    await orch.handleIntervention('sol', 'Why did you reject?');
    assert.equal(agyReviewCalls[1].resumeConversationId, 'sonnet-conv-1');
    assert.equal(agyReviewCalls[1].allowDocEdits, false);
    assert.match(agyReviewCalls[1].prompt, /Read-Only Q&A/i);
    assert.match(agyReviewCalls[1].prompt, /Do NOT issue a new approval or rejection verdict/i);
    assert.match(agyReviewCalls[1].prompt, /do NOT edit any files or documentation/i);
    assert.ok(!agyReviewCalls[1].prompt.includes('SHARED-REVIEWER-V1'), 'unchanged resumed follow-up keeps native prompt');

    // 3. Edit reviewer.md -> resumed Antigravity follow-up preserves native continuation AND applies updated shared prompt
    prompts.reviewer = 'SHARED-REVIEWER-V2';
    await orch.handleIntervention('sol', 'Answer using updated rules');
    assert.equal(agyReviewCalls[2].resumeConversationId, 'sonnet-conv-1');
    assert.equal(agyReviewCalls[2].allowDocEdits, false);
    assert.ok(agyReviewCalls[2].prompt.includes('SHARED-REVIEWER-V2'));
    assert.match(agyReviewCalls[2].prompt, /Supersede Earlier Prompt/i);
    assert.match(agyReviewCalls[2].prompt, /Read-Only Q&A/i);

    // 4. Revision hits quota on Sonnet -> fails over to Neon -> receives V2 shared prompt (task context intact)
    forceSonnetQuotaFailOnce = true;
    rejectNextReview = false;
    await orch.handleIntervention('helium', 'Fix a.ts');
    const sonnetRetry = agyReviewCalls[3];
    const neonFailover = agyReviewCalls[4];
    assert.ok(sonnetRetry.model.includes('sonnet') && sonnetRetry.prompt.startsWith('SHARED-REVIEWER-V2'));
    assert.ok(neonFailover.model.includes('neon') && neonFailover.prompt.startsWith('SHARED-REVIEWER-V2'));
    assert.ok(neonFailover.prompt.includes('Keep invariants intact'));

    // 5. Sol review + follow-up unchanged (native thread reuse) + follow-up after prompt edit (fresh read-only thread with updated prompt)
    currentStrategy = 'sol';
    rejectNextReview = true;
    await orch.handleUserPrompt('build sol task', dir);
    assert.equal(solThreadDevInstructions[0].threadId, 'sol-thread-1');
    assert.equal(solThreadDevInstructions[0].dev, 'SHARED-REVIEWER-V2');

    await orch.handleIntervention('sol', 'Explain Sol finding');
    assert.equal(solThreadDevInstructions.length, 1, 'unchanged Sol follow-up reuses native thread');
    assert.equal(codexFollowupCalls[0].threadId, 'sol-thread-1');
    assert.equal(codexFollowupCalls[0].allowWorkspaceWrite, false);
    assert.match(codexFollowupCalls[0].text, /Read-Only Q&A/i);

    prompts.reviewer = 'SHARED-REVIEWER-V3';
    await orch.handleIntervention('sol', 'Explain with V3');
    assert.equal(solThreadDevInstructions.length, 2, 'edited reviewer prompt creates fresh read-only Codex thread');
    assert.equal(solThreadDevInstructions[1].threadId, 'sol-thread-2');
    assert.equal(solThreadDevInstructions[1].sandbox, 'read-only');
    assert.equal(solThreadDevInstructions[1].dev, 'SHARED-REVIEWER-V3');
    assert.equal(codexFollowupCalls[1].threadId, 'sol-thread-2');
    assert.equal(codexFollowupCalls[1].allowWorkspaceWrite, false);
    assert.match(codexFollowupCalls[1].text, /Read-Only Q&A/i);
    assert.ok(codexFollowupCalls[1].text.includes('Sol flagged issue'));

    // Subsequent follow-up with V3 unchanged reuses sol-thread-2
    await orch.handleIntervention('sol', 'One more question');
    assert.equal(solThreadDevInstructions.length, 2);
    assert.equal(codexFollowupCalls[2].threadId, 'sol-thread-2');

    // Editing Astra prompt mid-session is detected as stale (applies on new session)
    assert.equal(orch.isAstraPromptStale(), false);
    prompts.astra = 'ASTRA-EDITED';
    assert.equal(orch.isAstraPromptStale(), true);
    orch.resetSession();
    assert.equal(orch.isAstraPromptStale(), false);

    // Silence unused import lint check if needed
    assert.equal(isQuotaExhaustedError(new Error('nope')), false);
  } finally {
    orch.dispose();
    telemetry.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
