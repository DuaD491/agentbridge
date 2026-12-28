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
import { ChatSessionStore } from '../src/sessions/chatSessionStore.js';
import {
  canonicalizeWorkspacePath,
  extractMemoryProposals,
  MAX_PROJECT_MEMORY_ENTRIES,
  ProjectMemoryStore,
} from '../src/sessions/projectMemory.js';
import { TelemetryStore } from '../src/telemetry/store.js';
import type { AstraTurnOutput } from '../src/types.js';

function makeMockHelium(): IHeliumDriver {
  return {
    async listModels() {
      return [];
    },
    async runHelium() {
      return {
        conversationId: 'h1',
        status: 'SUCCESS',
        responseText: 'ok',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
  };
}

test('ChatSessionStore persists sessions across workspaces, marks current repo, and survives restart with thread/resume', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-sessions-'));
  const repoA = '/tmp/fake-repo-alpha';
  const repoB = '/tmp/fake-repo-beta';

  const telemetry1 = new TelemetryStore(storageDir);
  const store1 = new ChatSessionStore(storageDir);

  let threadSeq = 0;
  const loadedInProc1 = new Set<string>();

  const codex1: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread() {
      const id = `astra-thread-${++threadSeq}`;
      loadedInProc1.add(id);
      return id;
    },
    isThreadLoaded(id) {
      return loadedInProc1.has(id);
    },
    async resumeThread(opts) {
      loadedInProc1.add(opts.threadId);
      return opts.threadId;
    },
    async runTurn<T>() {
      const out: AstraTurnOutput = {
        mode: 'chat_only',
        chat_response: 'Astra reply',
        delegation: null,
      };
      return { turnId: 't1', rawText: JSON.stringify(out), parsed: out as T, durationMs: 10 };
    },
    dispose() {},
  };

  try {
    // Session 1 in Repo A
    const orch1 = new AgentBridgeOrchestrator({
      codex: codex1,
      helium: makeMockHelium(),
      telemetry: telemetry1,
      sessionStore: store1,
      getConfig: () => ({
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        heliumModel: 'gemini-helium-high',
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
      }),
    });

    await orch1.handleUserPrompt('Help me design auth in alpha', repoA);
    const repoASessionId = orch1.getSessionId();

    // Session 2 in Repo B
    orch1.resetSession();
    await orch1.handleUserPrompt('Optimize SQL queries in beta', repoB);

    // Both sessions are visible regardless of which workspace is open, with current workspace marked!
    const listFromA = store1.listSummaries(repoA);
    assert.equal(listFromA.length, 2);
    const entryA = listFromA.find((s) => s.workspacePath === repoA);
    const entryB = listFromA.find((s) => s.workspacePath === repoB);
    assert.equal(entryA?.isCurrentWorkspace, true);
    assert.equal(entryB?.isCurrentWorkspace, false);

    telemetry1.dispose();

    // Simulate VS Code restart: brand-new store, orchestrator, and Codex process (empty loadedThreads!)
    const telemetry2 = new TelemetryStore(storageDir);
    const store2 = new ChatSessionStore(storageDir);
    const resumedThreadIds: string[] = [];
    const startedInProc2: string[] = [];
    const loadedInProc2 = new Set<string>();

    const codex2: ICodexDriver = {
      async listModels() {
        return [];
      },
      async startThread() {
        const id = `fresh-thread-${startedInProc2.length + 1}`;
        startedInProc2.push(id);
        loadedInProc2.add(id);
        return id;
      },
      isThreadLoaded(id) {
        return loadedInProc2.has(id);
      },
      async resumeThread(opts) {
        resumedThreadIds.push(opts.threadId);
        loadedInProc2.add(opts.threadId);
        return opts.threadId;
      },
      async runTurn<T>() {
        const out: AstraTurnOutput = {
          mode: 'chat_only',
          chat_response: 'Continued after restart!',
          delegation: null,
        };
        return { turnId: 't2', rawText: JSON.stringify(out), parsed: out as T, durationMs: 10 };
      },
      dispose() {},
    };

    const orch2 = new AgentBridgeOrchestrator({
      codex: codex2,
      helium: makeMockHelium(),
      telemetry: telemetry2,
      sessionStore: store2,
      getConfig: () => ({
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        heliumModel: 'gemini-helium-high',
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
      }),
    });

    const restored = orch2.restoreWorkspaceSession(repoA);
    assert.equal(restored, true);
    assert.equal(orch2.getSessionId(), repoASessionId);
    assert.equal(orch2.getStateSnapshot().timeline.length, 2);

    // Sending a message after restart resumes `astra-thread-1` instead of starting a new thread!
    await orch2.handleUserPrompt('Continue our auth discussion', repoA);
    assert.deepEqual(resumedThreadIds, ['astra-thread-1']);
    assert.deepEqual(startedInProc2, []);

    telemetry2.dispose();
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('Existing Codex chats can be listed, imported, and resumed with Astra instructions', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-import-'));
  const telemetry = new TelemetryStore(storageDir);
  const store = new ChatSessionStore(storageDir);
  const resumed: Array<{ threadId: string; devInst?: string }> = [];

  const codex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread() {
      throw new Error('Should resume imported Codex thread instead of starting new');
    },
    isThreadLoaded() {
      return false;
    },
    async resumeThread(opts) {
      resumed.push({ threadId: opts.threadId, devInst: opts.developerInstructions });
      return opts.threadId;
    },
    async listThreads() {
      return [
        {
          id: 'codex-ext-99',
          title: 'Locate Codex and agy installs',
          preview: 'where do i have codex and agy installed?',
          cwd: '/home/vladlohr/agentbridge',
          model: 'gpt-6.2-sol',
          source: 'vscode',
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
      ];
    },
    async readThread(threadId) {
      return {
        summary: {
          id: threadId,
          title: 'Locate Codex and agy installs',
          preview: 'where do i have codex and agy installed?',
          cwd: '/home/vladlohr/agentbridge',
          model: 'gpt-6.2-sol',
          source: 'vscode',
          createdAtIso: new Date().toISOString(),
          updatedAtIso: new Date().toISOString(),
        },
        messages: [
          { role: 'user', text: 'where do i have codex?', timestampIso: new Date().toISOString() },
          { role: 'astra', text: 'Under ~/.vscode-server/extensions.', timestampIso: new Date().toISOString() },
        ],
      };
    },
    async runTurn<T>() {
      const out: AstraTurnOutput = {
        mode: 'chat_only',
        chat_response: 'Continued existing Codex chat inside AgentBridge!',
        delegation: null,
      };
      return { turnId: 't-imp', rawText: JSON.stringify(out), parsed: out as T, durationMs: 10 };
    },
    dispose() {},
  };

  try {
    const orch = new AgentBridgeOrchestrator({
      codex,
      helium: makeMockHelium(),
      telemetry,
      sessionStore: store,
      getPrompt: () => 'ASTRA-BRIDGE-PROMPT',
      getConfig: () => ({
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        heliumModel: 'gemini-helium-high',
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
      }),
    });

    const list = await orch.listExternalCodexThreads('/home/vladlohr/agentbridge');
    assert.equal(list.length, 1);
    assert.equal(list[0].isCurrentWorkspace, true);
    assert.equal(list[0].alreadyImported, false);

    const ok = await orch.importCodexThread('codex-ext-99');
    assert.equal(ok, true);
    assert.equal(orch.getStateSnapshot().timeline.length, 2);

    await orch.handleUserPrompt('Follow up in AgentBridge', '/home/vladlohr/agentbridge');
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].threadId, 'codex-ext-99');
    assert.equal(resumed[0].devInst, 'ASTRA-BRIDGE-PROMPT');

    const listAfter = await orch.listExternalCodexThreads('/home/vladlohr/agentbridge');
    assert.equal(listAfter[0].alreadyImported, true);
  } finally {
    telemetry.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('ProjectMemoryStore persists bounded memory by canonical root, isolates workspaces, rejects secrets, and tolerates malformed data', () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-projmem-'));
  const realRepoA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-repo-a-'));
  const realRepoB = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-repo-b-'));
  const symlinkA = path.join(os.tmpdir(), `agentbridge-link-a-${Date.now()}`);
  fs.symlinkSync(realRepoA, symlinkA);

  try {
    const store = new ProjectMemoryStore(storageDir);
    assert.equal(canonicalizeWorkspacePath(realRepoA), canonicalizeWorkspacePath(symlinkA));
    assert.equal(canonicalizeWorkspacePath('   '), null);
    assert.equal(store.formatForPrompt(null), null);
    assert.equal(store.formatForPrompt(''), null);

    // Add via real path, read via symlink -> same canonical workspace identity
    const addedA = store.addEntry(realRepoA, {
      category: 'verification_command',
      text: 'Run npm run typecheck && npm test before approving.',
    });
    assert.equal(addedA.ok, true);
    const viaLink = store.getEntries(symlinkA);
    assert.equal(viaLink.length, 1);
    assert.equal(viaLink[0].text, 'Run npm run typecheck && npm test before approving.');

    // Workspace B is strictly isolated
    assert.equal(store.getEntries(realRepoB).length, 0);
    assert.equal(store.formatForPrompt(realRepoB), null);
    store.addEntry(realRepoB, { category: 'convention', text: 'Use pytest -q for tests.' });

    // Secret-like content refused
    const secretRes = store.addEntry(realRepoA, {
      category: 'requirement',
      text: 'api_key=sk-1234567890abcdefghijklmnop',
    });
    assert.equal(secretRes.ok, false);

    // Unresolved workspace refused
    const unresRes = store.addEntry('', { category: 'decision', text: 'No workspace' });
    assert.equal(unresRes.ok, false);

    // Proposal extraction rejects secrets & bad categories, strips valid fenced blocks
    const parsed = extractMemoryProposals(
      'Here is my note.\n```agentbridge-memory\n[{"action":"add","category":"decision","text":"Keep one visible chat."},{"action":"add","category":"invalid_cat","text":"Drop me"},{"action":"add","category":"requirement","text":"token=ghp_123456789012345678901234"}]\n```\nDone.'
    );
    assert.equal(parsed.proposals.length, 1);
    assert.equal(parsed.proposals[0].category, 'decision');
    assert.equal(parsed.rejectedCount, 2);
    assert.ok(!parsed.cleanedText.includes('agentbridge-memory'));

    // Bounds enforcement
    for (let i = 0; i < MAX_PROJECT_MEMORY_ENTRIES + 10; i++) {
      store.addEntry(realRepoA, { category: 'convention', text: `Rule number ${i}` });
    }
    assert.ok(store.getEntries(realRepoA).length <= MAX_PROJECT_MEMORY_ENTRIES);

    // Reload survives disk persistence and isolates A vs B
    const store2 = new ProjectMemoryStore(storageDir);
    assert.equal(store2.getEntries(realRepoB).length, 1);
    assert.equal(store2.getEntries(realRepoB)[0].text, 'Use pytest -q for tests.');

    // Malformed file tolerated cleanly
    fs.writeFileSync(path.join(storageDir, 'project-memory.json'), '{not valid json', 'utf8');
    const store3 = new ProjectMemoryStore(storageDir);
    assert.equal(store3.getEntries(realRepoA).length, 0);

    // Legacy / malformed entries skipped safely
    fs.writeFileSync(
      path.join(storageDir, 'project-memory.json'),
      JSON.stringify({
        version: 1,
        workspaces: [
          { workspacePath: realRepoA, entries: [null, { category: 'bogus', text: 'x' }, { category: 'convention', text: 'Valid legacy entry' }] },
        ],
      }),
      'utf8'
    );
    const store4 = new ProjectMemoryStore(storageDir);
    assert.equal(store4.getEntries(realRepoA).length, 1);
    assert.equal(store4.getEntries(realRepoA)[0].text, 'Valid legacy entry');
  } finally {
    fs.rmSync(symlinkA, { force: true });
    fs.rmSync(realRepoA, { recursive: true, force: true });
    fs.rmSync(realRepoB, { recursive: true, force: true });
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test('New Chat preserves only project memory, reload restores task records without auto-resuming, and legacy sessions load safely', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-two-layer-'));
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-two-a-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-two-b-'));
  const telemetry = new TelemetryStore(storageDir);
  const sessionStore = new ChatSessionStore(storageDir);
  const memoryStore = new ProjectMemoryStore(storageDir);

  memoryStore.addEntry(repoA, {
    category: 'requirement',
    text: 'Keep single visible chat.',
  });
  memoryStore.addEntry(repoB, {
    category: 'requirement',
    text: 'Unrelated repo B requirement.',
  });

  // Legacy session without taskRecords/activeTaskId loads cleanly
  fs.writeFileSync(
    path.join(storageDir, 'chat-sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [
        {
          sessionId: 'legacy-1',
          title: 'Legacy Chat',
          workspacePath: repoA,
          astraThreadId: 'legacy-thread',
          astraPromptHash: null,
          pendingAstraSyncNotes: [],
          timeline: [{ id: 'm1', timestamp: new Date().toISOString(), role: 'user', kind: 'message', markdown: 'hi' }],
          taskRecords: 'malformed-not-an-array',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    }),
    'utf8'
  );
  const reloadedStore = new ChatSessionStore(storageDir);
  assert.equal(reloadedStore.get('legacy-1')?.taskRecords?.length, 0);

  const astraPromptsSeen: string[] = [];
  let heliumRuns = 0;

  const codex: ICodexDriver = {
    async listModels() {
      return [];
    },
    async startThread() {
      return 't-two-layer';
    },
    async runTurn<T>(opts: any) {
      astraPromptsSeen.push(opts.text);
      const out: AstraTurnOutput = {
        mode: 'chat_only',
        chat_response:
          'Noted.\n```agentbridge-memory\n[{"action":"add","category":"decision","text":"Proposed unconfirmed note"}]\n```',
        delegation: null,
      };
      return { turnId: 't1', rawText: JSON.stringify(out), parsed: out as T, durationMs: 5 };
    },
    dispose() {},
  };

  const helium: IHeliumDriver = {
    async listModels() {
      return [];
    },
    async runHelium() {
      heliumRuns += 1;
      return {
        conversationId: 'h-1',
        status: 'SUCCESS',
        responseText: 'ok',
        durationSeconds: 1,
        stepsSummary: [],
      };
    },
  };

  try {
    const orch = new AgentBridgeOrchestrator({
      codex,
      helium,
      telemetry,
      sessionStore: reloadedStore,
      projectMemoryStore: memoryStore,
      getConfig: () => ({
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        heliumModel: 'gemini-helium-high',
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
      }),
    });

    // Prompt in repoA injects ONLY repoA memory, NOT repoB
    await orch.handleUserPrompt('Hello repo A', repoA);
    assert.ok(astraPromptsSeen[0].includes('Keep single visible chat.'));
    assert.ok(!astraPromptsSeen[0].includes('Unrelated repo B requirement.'));
    // Unconfirmed proposal is staged, NOT auto-promoted into project memory
    assert.equal(memoryStore.getEntries(repoA).length, 1);
    assert.equal(orch.getProjectMemorySnapshot(repoA).pendingProposals.length, 1);
    const propId = orch.getProjectMemorySnapshot(repoA).pendingProposals[0].id;
    // Cross-workspace confirmation refused
    assert.equal(orch.confirmMemoryProposal(propId, repoB).ok, false);
    assert.equal(memoryStore.getEntries(repoA).length, 1);
    // Confirming with matching workspace promotes it
    assert.equal(orch.confirmMemoryProposal(propId, repoA).ok, true);
    assert.equal(memoryStore.getEntries(repoA).length, 2);

    // Seed an in-flight task record on disk to simulate VS Code reload mid-job
    reloadedStore.upsert({
      sessionId: 'inflight-sess',
      title: 'Interrupted Job',
      workspacePath: repoA,
      astraThreadId: 't-inflight',
      astraPromptHash: null,
      pendingAstraSyncNotes: [],
      timeline: [],
      activeTaskId: 'task-inflight',
      taskRecords: [
        {
          taskId: 'task-inflight',
          workspacePath: repoA,
          title: 'Refactor cache',
          status: 'implementing',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          originalUserPrompt: 'Refactor cache layer',
          currentRequest: 'Refactor cache layer',
          objective: 'Improve TTL handling',
          targetFiles: ['src/cache.ts'],
          invariants: ['Keep API'],
          verificationCommands: ['npm test'],
          acceptanceCriteria: ['TTL expires cleanly'],
          reviewDecision: { runReview: true, skipSource: null, reason: 'Default' },
          revisionCount: 0,
          decisions: [{ at: new Date().toISOString(), source: 'user', summary: 'Use monotonic clock' }],
          changedFiles: ['src/cache.ts'],
          testEvidence: [],
          findings: [],
          fixes: [],
          reviewPasses: [],
          lastVerdictSummary: null,
          lastDiffPreview: '+ttl',
          evidenceFreshness: 'fresh_diff_attached',
          heliumConversationId: 'h-old',
          lastReviewerProvider: null,
          lastReviewerFamily: null,
          lastReviewerModelId: null,
          lastReviewerDisplayLabel: null,
          lastSolThreadId: null,
          lastAgyReviewConversationId: null,
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    // Reloading session marks task interrupted and NEVER auto-resumes Helium
    assert.equal(orch.loadSavedSession('inflight-sess'), true);
    assert.equal(orch.getStateSnapshot().phase, 'idle');
    assert.equal(heliumRuns, 0);
    const hist = orch.getStateSnapshot().memory.taskHistory;
    assert.equal(hist.length, 1);
    assert.equal(hist[0].status, 'interrupted');
    assert.equal(hist[0].interruptedByReload, true);

    // Explicit follow-up in reloaded session receives the interrupted task overview
    await orch.handleUserPrompt('Continue if safe', repoA);
    assert.ok(astraPromptsSeen[1].includes('Refactor cache'));
    assert.ok(astraPromptsSeen[1].includes('Use monotonic clock'));
    assert.ok(astraPromptsSeen[1].includes('interrupted'));

    // New Chat clears task history & proposals while preserving project memory
    orch.resetSession();
    assert.equal(orch.getStateSnapshot().memory.taskHistory.length, 0);
    assert.equal(orch.getProjectMemorySnapshot(repoA).entries.length, 2);
    assert.equal(orch.getProjectMemorySnapshot(repoA).pendingProposals.length, 0);
  } finally {
    telemetry.dispose();
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});
