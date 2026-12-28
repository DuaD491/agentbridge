import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { AntigravityHeliumDriver } from './drivers/antigravityHelium.js';
import { resolveAgyBinary, resolveCodexBinary } from './drivers/binaryResolver.js';
import { CodexAppServerClient } from './drivers/codexAppServer.js';
import {
  clampAstraEffort,
  DEFAULT_ASTRA_THROTTLE_MODEL,
  normalizeAstraThrottleEffort,
  normalizeAstraThrottleMode,
  normalizeReviewerEffort,
} from './orchestrator/schemas.js';
import { AgentBridgeOrchestrator, BridgeConfig } from './orchestrator/stateMachine.js';
import { TelemetryStore } from './telemetry/store.js';
import type {
  DiscoveredModel,
  ReasoningEffort,
  ReviewerStrategy,
  SolVerdictOutput,
} from './types.js';
import {
  ActiveUsageManager,
  DEFAULT_REVIEWER_PRIORITY_ORDER,
  DEFAULT_USAGE_THRESHOLDS,
  normalizeReviewerPriorityOrder,
} from './usage/usageManager.js';
import { AgentBridgeSidebarProvider } from './webview/sidebarProvider.js';
import { UsageMonitorPanel } from './webview/usageMonitorPanel.js';
import {
  AGENT_PROMPT_LABELS,
  AGENT_PROMPT_ROLES,
  AgentPromptRole,
  PromptStore,
} from './prompts/promptStore.js';
import { ChatSessionStore } from './sessions/chatSessionStore.js';
import { ProjectMemoryStore } from './sessions/projectMemory.js';
import {
  normalizeVoiceLanguage,
  normalizeVoiceMaxDuration,
  normalizeVoiceModel,
  VoiceService,
} from './voice/index.js';

function readVoiceConfig() {
  const cfg = vscode.workspace.getConfiguration('agentbridge');
  return {
    language: normalizeVoiceLanguage(cfg.get<unknown>('voiceLanguage', 'auto')),
    model: normalizeVoiceModel(cfg.get<unknown>('voiceModel', 'base')),
    maxDurationSeconds: normalizeVoiceMaxDuration(cfg.get<unknown>('voiceMaxDurationSeconds', 180)),
    source: cfg.get<string>('voiceSource', '').trim() || undefined,
  };
}

function readBridgeConfig(): BridgeConfig {
  const cfg = vscode.workspace.getConfiguration('agentbridge');
  return {
    astraModel: cfg.get<string>('astraModel', 'gpt-6.3-astra'),
    astraEffort: clampAstraEffort(cfg.get<ReasoningEffort>('astraEffort', 'medium')),
    astraThrottleMode: normalizeAstraThrottleMode(cfg.get<unknown>('astraThrottleMode', 'alternate_model')),
    astraThrottleModel:
      (cfg.get<string>('astraThrottleModel', DEFAULT_ASTRA_THROTTLE_MODEL) || '').trim() ||
      DEFAULT_ASTRA_THROTTLE_MODEL,
    astraThrottleEffort: normalizeAstraThrottleEffort(cfg.get<unknown>('astraThrottleEffort', 'high')),
    heliumModel: cfg.get<string>('heliumModel', 'gemini-helium-high'),
    reviewPassEnabled: cfg.get<boolean>('reviewPassEnabled', true) !== false,
    reviewerEffort: normalizeReviewerEffort(cfg.get<unknown>('reviewerEffort', 'medium')),
    reviewerStrategy: cfg.get<ReviewerStrategy>('reviewerStrategy', 'auto'),
    reviewerPriorityOrder: normalizeReviewerPriorityOrder(
      cfg.get<unknown>('reviewerPriorityOrder', DEFAULT_REVIEWER_PRIORITY_ORDER)
    ),
    solModel: cfg.get<string>('solModel', 'gpt-6.2-sol'),
    heliumSkipPermissions: cfg.get<boolean>('heliumSkipPermissions', true),
    thresholds: {
      codexSharedReserve5hPct: cfg.get<number>(
        'codexSharedReserve5hPct',
        DEFAULT_USAGE_THRESHOLDS.codexSharedReserve5hPct
      ),
      codexSharedReserveWeeklyPct: cfg.get<number>(
        'codexSharedReserveWeeklyPct',
        DEFAULT_USAGE_THRESHOLDS.codexSharedReserveWeeklyPct
      ),
      codexPriorityMarginPct: DEFAULT_USAGE_THRESHOLDS.codexPriorityMarginPct,
      sonnetMin5hPct: cfg.get<number>('sonnetMin5hPct', DEFAULT_USAGE_THRESHOLDS.sonnetMin5hPct),
      sonnetMinWeeklyPct: cfg.get<number>(
        'sonnetMinWeeklyPct',
        DEFAULT_USAGE_THRESHOLDS.sonnetMinWeeklyPct
      ),
      neonMin5hForHeliumReservePct: cfg.get<number>(
        'neonMin5hForHeliumReservePct',
        DEFAULT_USAGE_THRESHOLDS.neonMin5hForHeliumReservePct
      ),
      neonMinWeeklyPct: cfg.get<number>(
        'neonMinWeeklyPct',
        DEFAULT_USAGE_THRESHOLDS.neonMinWeeklyPct
      ),
    },
  };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const storagePath = context.globalStorageUri.fsPath;
  fs.mkdirSync(storagePath, { recursive: true });

  const cfg = vscode.workspace.getConfiguration('agentbridge');
  const openaiExt = vscode.extensions.getExtension('openai.chatgpt');

  let codexBin = 'codex';
  let agyBin = 'agy';
  const startupWarnings: string[] = [];

  try {
    codexBin = resolveCodexBinary({
      configuredPath: cfg.get<string>('codexPath') || undefined,
      openaiExtensionPath: openaiExt?.extensionPath,
    });
  } catch (err) {
    startupWarnings.push((err as Error).message);
  }

  try {
    agyBin = resolveAgyBinary(cfg.get<string>('agyPath') || undefined);
  } catch (err) {
    startupWarnings.push((err as Error).message);
  }

  const codexClient = new CodexAppServerClient(codexBin);
  const heliumDriver = new AntigravityHeliumDriver(agyBin);
  const telemetryStore = new TelemetryStore(storagePath);
  const promptStore = new PromptStore(storagePath);
  const promptMigration = promptStore.ensureFiles();
  const CONFLICT_NOTICE_KEY = 'agentbridge.legacyReviewerPromptConflictNotified';
  if (
    promptMigration.status === 'conflict_defaulted' &&
    !context.globalState.get<boolean>(CONFLICT_NOTICE_KEY, false)
  ) {
    void context.globalState.update(CONFLICT_NOTICE_KEY, true);
    const conflictList = promptMigration.conflictingFiles.join(', ');
    void vscode.window
      .showWarningMessage(
        `AgentBridge now uses one shared Reviewer prompt (reviewer.md). Conflicting custom legacy reviewer prompts (${conflictList}) were preserved in ${promptMigration.promptsDir}. reviewer.md was initialized with the neutral default — copy your preferred custom text into reviewer.md to apply it.`,
        'Open Reviewer Prompt',
        'Open Prompts Folder'
      )
      .then(async (choice) => {
        if (choice === 'Open Reviewer Prompt') {
          await vscode.commands.executeCommand('agentbridge.editPrompt', 'reviewer');
        } else if (choice === 'Open Prompts Folder') {
          await vscode.commands.executeCommand('agentbridge.openPromptsFolder');
        }
      });
  }
  const sessionStore = new ChatSessionStore(storagePath);
  const projectMemoryStore = new ProjectMemoryStore(storagePath);

  const usageManager = new ActiveUsageManager({
    readCodexRateLimits: () => codexClient.readRateLimits(),
    readAntigravityUsage: () => heliumDriver.readQuotaUsage(),
  });

  let cachedCodexModels: DiscoveredModel[] = [];
  let cachedHeliumModels: DiscoveredModel[] = [];

  const orchestrator = new AgentBridgeOrchestrator({
    codex: codexClient,
    helium: heliumDriver,
    telemetry: telemetryStore,
    usageManager,
    sessionStore,
    projectMemoryStore,
    getConfig: readBridgeConfig,
    getDiscoveredModels: () => ({
      codexModels: cachedCodexModels,
      heliumModels: cachedHeliumModels,
    }),
    getPrompt: (role) => promptStore.get(role),
  });

  // Auto-restore the latest saved Astra session for the currently open workspace
  const initialWorkspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (initialWorkspace) {
    orchestrator.restoreWorkspaceSession(initialWorkspace);
  }

  const diagnostics = vscode.languages.createDiagnosticCollection('agentbridge-sol');
  context.subscriptions.push(diagnostics);

  // Main AgentBridge status bar item + Live Quota Monitor status bar pill
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'agentbridge.openPanel';
  statusBar.text = '$(hubot) AgentBridge';
  statusBar.tooltip = 'Open AgentBridge Conversation';
  statusBar.show();
  context.subscriptions.push(statusBar);

  const quotaStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  quotaStatusBar.command = 'agentbridge.openUsageMonitor';
  quotaStatusBar.text = '$(pulse) Quotas: syncing...';
  quotaStatusBar.tooltip = 'Click to open AgentBridge Active Usage & Bottleneck Monitor';
  quotaStatusBar.show();
  context.subscriptions.push(quotaStatusBar);

  usageManager.on('quotaUpdated', (snap) => {
    const c5 = Math.round(snap.codex.fiveHour.remainingPct);
    const s5 = Math.round(snap.claude.fiveHour.remainingPct);
    const g5 = Math.round(snap.gemini.fiveHour.remainingPct);
    quotaStatusBar.text = `$(pulse) Codex ${c5}% • Sonnet ${s5}% • Gemini ${g5}%`;
    quotaStatusBar.tooltip =
      `Bottleneck: ${snap.bottleneckSummary}\n` +
      `Codex (Shared): 5h ${snap.codex.fiveHour.remainingPct}% | wk ${snap.codex.weekly.remainingPct}%\n` +
      `Sonnet (Claude): 5h ${snap.claude.fiveHour.remainingPct}% | wk ${snap.claude.weekly.remainingPct}%\n` +
      `Gemini (Helium/Neon): 5h ${snap.gemini.fiveHour.remainingPct}% | wk ${snap.gemini.weekly.remainingPct}%\n` +
      `Click to open Active Usage & Bottleneck Monitor`;

    if (c5 <= readBridgeConfig().thresholds.codexSharedReserve5hPct) {
      quotaStatusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      quotaStatusBar.backgroundColor = undefined;
    }
  });

  const refreshModelsAndQuotas = async (): Promise<{
    codexModels: DiscoveredModel[];
    heliumModels: DiscoveredModel[];
  }> => {
    const [cModels, hModels] = await Promise.all([
      codexClient.listModels().catch(() => cachedCodexModels),
      heliumDriver.listModels().catch(() => cachedHeliumModels),
      usageManager
        .getQuotaSnapshot(true)
        .then((snap) => telemetryStore.recordQuotaSnapshot(snap, orchestrator.getSessionId()))
        .catch(() => null),
    ]);
    cachedCodexModels = cModels;
    cachedHeliumModels = hModels;
    return { codexModels: cachedCodexModels, heliumModels: cachedHeliumModels };
  };

  const voiceService = new VoiceService({
    globalStoragePath: storagePath,
    extensionPath: context.extensionPath,
    getConfig: readVoiceConfig,
    getActiveSessionId: () => orchestrator.getSessionId(),
    getExcludedRoots: () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
    getRemoteName: () => vscode.env.remoteName || null,
    isWorkspaceTrusted: () => vscode.workspace.isTrusted === true,
    confirmSetupDownload: async ({ model, estimatedDownloadMb, storageDir }) => {
      const choice = await vscode.window.showInformationMessage(
        `Set up local Whisper dictation (${model})?`,
        {
          modal: true,
          detail:
            `One-time setup: approximately ${estimatedDownloadMb} MB on disk (pinned faster-whisper Python packages from PyPI and the multilingual "${model}" model from Hugging Face).\n\n` +
            `Storage: isolated Python environment and model cache inside:\n${storageDir}\n\n` +
            `Privacy: no global installs, no API keys, and audio is processed strictly on this device (never uploaded).`,
        },
        'Download & Set Up'
      );
      return choice === 'Download & Set Up';
    },
  });

  const sidebarProvider = new AgentBridgeSidebarProvider({
    extensionUri: context.extensionUri,
    orchestrator,
    telemetry: telemetryStore,
    usageManager,
    promptStore,
    voiceService,
    refreshModels: refreshModelsAndQuotas,
    getDiscoveredModels: () => ({
      codexModels: cachedCodexModels,
      heliumModels: cachedHeliumModels,
    }),
    startupWarnings,
  });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('agentbridge.sidebarView', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  orchestrator.on('stateChanged', (snap) => {
    if (snap.phase === 'idle') {
      statusBar.text = '$(hubot) AgentBridge';
      statusBar.backgroundColor = undefined;
    } else if (snap.phase === 'awaiting_intervention') {
      statusBar.text = '$(warning) AgentBridge: Issue Caught';
      statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else if (snap.phase === 'waiting_for_quota') {
      const who = snap.quotaWait?.affectedAgent || 'agent';
      statusBar.text = `$(clock) AgentBridge: Waiting for quota (${who})`;
      statusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
      statusBar.text = `$(sync~spin) AgentBridge: ${snap.phase.replace('_', ' ')}`;
      statusBar.backgroundColor = undefined;
    }
  });

  orchestrator.on('clearDiagnostics', () => {
    diagnostics.clear();
  });

  orchestrator.on(
    'solRejected',
    async (payload: {
      workspacePath: string;
      taskTitle: string;
      reviewerLabel?: string;
      verdict: SolVerdictOutput;
    }) => {
      diagnostics.clear();
      const byFile = new Map<string, vscode.Diagnostic[]>();
      const who = payload.reviewerLabel || 'Reviewer';

      for (const issue of payload.verdict.issues) {
        const absPath = path.isAbsolute(issue.file)
          ? issue.file
          : path.join(payload.workspacePath, issue.file);
        const startLine = Math.max(0, (issue.start_line || 1) - 1);
        const endLine = Math.max(startLine, (issue.end_line || issue.start_line || 1) - 1);
        const range = new vscode.Range(startLine, 0, endLine, 200);

        const severity =
          issue.gravity === 'critical' || issue.gravity === 'high'
            ? vscode.DiagnosticSeverity.Error
            : issue.gravity === 'medium'
              ? vscode.DiagnosticSeverity.Warning
              : vscode.DiagnosticSeverity.Information;

        const diag = new vscode.Diagnostic(
          range,
          `[${who} • ${issue.gravity.toUpperCase()} • ${issue.subcategory}] ${issue.why_it_matters}\nSuggested fix: ${issue.suggested_fix}`,
          severity
        );
        diag.source = `AgentBridge (${who})`;
        diag.code = issue.id;

        const list = byFile.get(absPath) ?? [];
        list.push(diag);
        byFile.set(absPath, list);
      }

      for (const [absPath, fileDiags] of byFile) {
        diagnostics.set(vscode.Uri.file(absPath), fileDiags);
      }

      const firstIssue = payload.verdict.issues[0];
      const action = await vscode.window.showWarningMessage(
        `${who} (${payload.verdict.max_gravity.toUpperCase()}): ${payload.verdict.rejection_headline || 'Issues caught during verification'}`,
        'Review in AgentBridge',
        ...(firstIssue ? ['Jump to File'] : [])
      );

      if (action === 'Review in AgentBridge') {
        await vscode.commands.executeCommand('agentbridge.sidebarView.focus');
      } else if (action === 'Jump to File' && firstIssue) {
        await sidebarProvider.openWorkspaceFileAtLine(
          payload.workspacePath,
          firstIssue.file,
          firstIssue.start_line
        );
      }
    }
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agentbridge')) {
        const updatedCfg = vscode.workspace.getConfiguration('agentbridge');
        try {
          codexClient.setBinaryPath(
            resolveCodexBinary({
              configuredPath: updatedCfg.get<string>('codexPath') || undefined,
              openaiExtensionPath: vscode.extensions.getExtension('openai.chatgpt')?.extensionPath,
            })
          );
        } catch {
          // keep existing
        }
        try {
          heliumDriver.setBinaryPath(
            resolveAgyBinary(updatedCfg.get<string>('agyPath') || undefined)
          );
        } catch {
          // keep existing
        }
        sidebarProvider.pushFullState();
        sidebarProvider.pushVoiceState();
        if (
          e.affectsConfiguration('agentbridge.voiceModel') ||
          e.affectsConfiguration('agentbridge.voiceSource')
        ) {
          void voiceService.refreshStatus();
        }
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('agentbridge.openPanel', async () => {
      await vscode.commands.executeCommand('agentbridge.sidebarView.focus');
    }),
    vscode.commands.registerCommand('agentbridge.openUsageMonitor', () => {
      UsageMonitorPanel.createOrShow({
        extensionUri: context.extensionUri,
        orchestrator,
        telemetry: telemetryStore,
        usageManager,
      });
    }),
    vscode.commands.registerCommand('agentbridge.newSession', () => {
      orchestrator.resetSession();
    }),
    vscode.commands.registerCommand('agentbridge.toggleDictation', async () => {
      await vscode.commands.executeCommand('agentbridge.sidebarView.focus');
      await sidebarProvider.toggleDictation();
    }),
    vscode.commands.registerCommand('agentbridge.cancelDictation', () => {
      sidebarProvider.cancelDictation();
    }),
    vscode.commands.registerCommand('agentbridge.refreshModels', async () => {
      await refreshModelsAndQuotas();
      sidebarProvider.pushFullState();
      vscode.window.showInformationMessage('AgentBridge refreshed live quotas & model catalogs.');
    }),
    vscode.commands.registerCommand('agentbridge.clearDiagnostics', () => {
      diagnostics.clear();
    }),
    vscode.commands.registerCommand(
      'agentbridge.editPrompt',
      async (roleArg?: AgentPromptRole) => {
        let role = roleArg;
        if (!role || !AGENT_PROMPT_ROLES.includes(role)) {
          const pick = await vscode.window.showQuickPick(
            AGENT_PROMPT_ROLES.map((r) => ({
              label: AGENT_PROMPT_LABELS[r],
              description: promptStore.isCustomized(r) ? 'customized' : 'default',
              role: r,
            })),
            { placeHolder: 'Which agent prompt do you want to edit?' }
          );
          if (!pick) return;
          role = pick.role;
        }
        promptStore.ensureFiles();
        const doc = await vscode.workspace.openTextDocument(
          vscode.Uri.file(promptStore.getPath(role))
        );
        await vscode.window.showTextDocument(doc, { preview: false });
      }
    ),
    vscode.commands.registerCommand(
      'agentbridge.resetPrompt',
      async (roleArg?: AgentPromptRole) => {
        let role = roleArg;
        if (!role || !AGENT_PROMPT_ROLES.includes(role)) {
          const pick = await vscode.window.showQuickPick(
            AGENT_PROMPT_ROLES.map((r) => ({ label: AGENT_PROMPT_LABELS[r], role: r })),
            { placeHolder: 'Reset which agent prompt to the built-in default?' }
          );
          if (!pick) return;
          role = pick.role;
        }
        const confirm = await vscode.window.showWarningMessage(
          `Reset the ${AGENT_PROMPT_LABELS[role]} prompt to the default? Your edits will be lost.`,
          { modal: true },
          'Reset'
        );
        if (confirm !== 'Reset') return;
        promptStore.reset(role);
        sidebarProvider.pushStateOnly();
        vscode.window.showInformationMessage(`${AGENT_PROMPT_LABELS[role]} prompt reset to default.`);
      }
    ),
    vscode.commands.registerCommand('agentbridge.openPromptsFolder', async () => {
      promptStore.ensureFiles();
      await vscode.commands.executeCommand(
        'revealFileInOS',
        vscode.Uri.file(promptStore.getPath('astra'))
      );
    }),
    vscode.commands.registerCommand('agentbridge.exportTelemetry', async () => {
      const bundle = await telemetryStore.exportBundle();
      const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri
        ? vscode.Uri.joinPath(
            vscode.workspace.workspaceFolders[0].uri,
            `agentbridge-telemetry-${new Date().toISOString().slice(0, 10)}.json`
          )
        : undefined;
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { JSON: ['json'] },
        saveLabel: 'Export AgentBridge Logs',
      });
      if (saveUri) {
        fs.writeFileSync(saveUri.fsPath, JSON.stringify(bundle, null, 2), 'utf8');
        vscode.window.showInformationMessage(`Exported AgentBridge telemetry to ${saveUri.fsPath}`);
      }
    })
  );

  // React to prompt file saves: refresh UI, and warn that Astra's prompt only applies to a new session
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (path.dirname(doc.uri.fsPath) !== promptStore.getDirectory()) return;
      sidebarProvider.pushStateOnly();
      const role = path.basename(doc.uri.fsPath, '.md');
      if (role === 'astra' && orchestrator.isAstraPromptStale()) {
        const choice = await vscode.window.showInformationMessage(
          'Astra prompt saved. Astra keeps its current prompt until a new session starts (this clears Astra\'s conversation history).',
          'Start New Session Now',
          'Later'
        );
        if (choice === 'Start New Session Now') {
          orchestrator.resetSession();
        }
      } else if (AGENT_PROMPT_ROLES.includes(role as AgentPromptRole)) {
        const label = role === 'reviewer' ? 'Reviewer' : role === 'helium' ? 'Helium' : role;
        vscode.window.setStatusBarMessage(
          `AgentBridge: ${label} prompt saved — applies from the next run.`,
          4000
        );
      }
    })
  );

  // Background periodic quota refresh every 3 minutes
  const quotaInterval = setInterval(() => {
    void usageManager.getQuotaSnapshot(true).catch(() => {});
  }, 180000);

  context.subscriptions.push({
    dispose: () => {
      clearInterval(quotaInterval);
      voiceService.dispose();
      sidebarProvider.dispose();
      orchestrator.dispose();
      codexClient.dispose();
      telemetryStore.dispose();
    },
  });

  void refreshModelsAndQuotas().then(() => sidebarProvider.pushFullState());
}

export function deactivate(): void {}
