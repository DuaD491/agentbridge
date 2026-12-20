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
