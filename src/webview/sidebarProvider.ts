import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { clampAstraEffort, normalizeReviewerEffort } from '../orchestrator/schemas.js';
import type { AgentBridgeOrchestrator } from '../orchestrator/stateMachine.js';
import type { TelemetryStore } from '../telemetry/store.js';
import type { DiscoveredModel, InterventionTarget } from '../types.js';
import type { ActiveUsageManager } from '../usage/usageManager.js';
import { normalizeReviewerPriorityOrder } from '../usage/usageManager.js';
import {
  AGENT_PROMPT_LABELS,
  AGENT_PROMPT_ROLES,
  AgentPromptRole,
  PromptStore,
} from '../prompts/promptStore.js';
import { buildWebviewHtml } from './webviewHtml.js';

const execFileAsync = promisify(execFile);

export class AgentBridgeSidebarProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private extensionUri: vscode.Uri;
  private orchestrator: AgentBridgeOrchestrator;
  private telemetry: TelemetryStore;
  private usageManager: ActiveUsageManager;
  private promptStore: PromptStore;
  private refreshModels: () => Promise<{
    codexModels: DiscoveredModel[];
    heliumModels: DiscoveredModel[];
  }>;
  private getDiscoveredModels: () => {
    codexModels: DiscoveredModel[];
    heliumModels: DiscoveredModel[];
  };
  private startupWarnings: string[];

  constructor(params: {
    extensionUri: vscode.Uri;
    orchestrator: AgentBridgeOrchestrator;
    telemetry: TelemetryStore;
    usageManager: ActiveUsageManager;
    promptStore: PromptStore;
    refreshModels: () => Promise<{
      codexModels: DiscoveredModel[];
      heliumModels: DiscoveredModel[];
    }>;
    getDiscoveredModels: () => {
      codexModels: DiscoveredModel[];
      heliumModels: DiscoveredModel[];
    };
    startupWarnings: string[];
  }) {
    this.extensionUri = params.extensionUri;
    this.orchestrator = params.orchestrator;
    this.telemetry = params.telemetry;
    this.usageManager = params.usageManager;
    this.promptStore = params.promptStore;
    this.refreshModels = params.refreshModels;
    this.getDiscoveredModels = params.getDiscoveredModels;
    this.startupWarnings = params.startupWarnings;

    this.orchestrator.on('stateChanged', () => {
      this.pushStateOnly();
    });

    this.orchestrator.on('telemetryUpdated', () => {
      void this.pushTelemetryOnly();
    });

    this.usageManager.on('quotaUpdated', () => {
      this.pushStateOnly();
    });
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = buildWebviewHtml(webviewView.webview, this.extensionUri);

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      try {
        await this.handleWebviewMessage(msg);
      } catch (err) {
        vscode.window.showErrorMessage(
          `AgentBridge: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    });

    this.pushFullState();
  }

  private getActiveWorkspacePath(): string | null {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return null;
    return folders[0].uri.fsPath;
  }

  private cachedCodexThreads: Array<{
    id: string;
    title: string;
    preview: string;
    cwd: string;
    workspaceName: string;
    isCurrentWorkspace: boolean;
    alreadyImported: boolean;
    model: string | null;
    source: string | null;
    updatedAtIso: string;
  }> = [];

  public pushStateOnly(): void {
    if (!this.view) return;
    const workspacePath = this.getActiveWorkspacePath();
    void this.view.webview.postMessage({
      type: 'state',
      workspacePath,
      startupWarnings: this.startupWarnings,
      models: this.getDiscoveredModels(),
      orchestrator: this.orchestrator.getStateSnapshot(),
      savedSessions: this.orchestrator.listSavedSessions(workspacePath),
      codexThreads: this.cachedCodexThreads,
      prompts: AGENT_PROMPT_ROLES.map((role) => ({
        role,
        label: AGENT_PROMPT_LABELS[role],
        customized: this.promptStore.isCustomized(role),
        path: this.promptStore.getPath(role),
      })),
    });
  }

  public async refreshCodexThreads(): Promise<void> {
    const ws = this.getActiveWorkspacePath();
    try {
      this.cachedCodexThreads = await this.orchestrator.listExternalCodexThreads(ws, 25);
    } catch {
      // keep previous list if codex app-server isn't ready yet
    }
    this.pushStateOnly();
  }

  public async pushTelemetryOnly(): Promise<void> {
    if (!this.view) return;
    try {
      const summary = await this.telemetry.getSummary();
      void this.view.webview.postMessage({
        type: 'telemetry',
        summary,
      });
    } catch {
      // ignore if not ready
    }
  }

  public pushFullState(): void {
    this.pushStateOnly();
    void this.pushTelemetryOnly();
  }

  public async openWorkspaceFileAtLine(
    workspacePath: string,
    relOrAbsFile: string,
    line1Indexed: number
  ): Promise<void> {
    const absPath = path.isAbsolute(relOrAbsFile)
      ? relOrAbsFile
      : path.join(workspacePath, relOrAbsFile);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
    const lineZero = Math.max(0, (line1Indexed || 1) - 1);
    const pos = new vscode.Position(lineZero, 0);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preview: false,
    });
  }

  private async handleCopyTimelineMessage(msg: any): Promise<void> {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const itemId = typeof msg.itemId === 'string' ? msg.itemId : '';

    const postCopyResult = (ok: boolean, error?: string) => {
      if (!this.view) return;
      void this.view.webview.postMessage({
        type: 'copyTimelineMessageResult',
        requestId,
        sessionId,
        itemId,
        ok,
        ...(error ? { error } : {}),
      });
    };

    if (!requestId || !sessionId || !itemId) {
      postCopyResult(false, 'Invalid copy request.');
      return;
    }

    const snapshot = this.orchestrator.getStateSnapshot();
    if (String(snapshot.sessionId || '') !== sessionId) {
      postCopyResult(false, 'Message is from an inactive session.');
      return;
    }

    const entry = Array.isArray(snapshot.timeline)
      ? snapshot.timeline.find((item) => item && String(item.id || '') === itemId)
      : undefined;
    if (!entry) {
      postCopyResult(false, 'Message is no longer available.');
      return;
    }

    if (typeof entry.markdown !== 'string' || entry.markdown.trim().length === 0) {
      postCopyResult(false, 'Message has no Markdown content to copy.');
      return;
    }

    try {
      await vscode.env.clipboard.writeText(entry.markdown);
      postCopyResult(true);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      postCopyResult(false, detail ? `Clipboard write failed: ${detail}` : 'Clipboard write failed.');
    }
  }

  private async openWorkspaceGitDiff(workspacePath: string, relFile?: string): Promise<void> {
    try {
      const args = relFile ? ['diff', 'HEAD', '--', relFile] : ['diff', 'HEAD'];
      const { stdout } = await execFileAsync('git', args, {
        cwd: workspacePath,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      });
      const content =
        stdout.trim() || '# No tracked git diff against HEAD (check new untracked files in editor).';
      const doc = await vscode.workspace.openTextDocument({
        language: 'diff',
        content,
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    } catch (err) {
      vscode.window.showWarningMessage(
        `Could not open Git diff: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async handleWebviewMessage(msg: any): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'ready': {
        this.pushFullState();
        void this.refreshCodexThreads();
        break;
      }
      case 'refreshCodexThreads': {
        await this.refreshCodexThreads();
        break;
      }
      case 'importCodexThread': {
        if (msg.threadId) {
          await this.orchestrator.importCodexThread(String(msg.threadId));
          await this.refreshCodexThreads();
        }
        break;
      }
      case 'openUsageMonitor': {
        await vscode.commands.executeCommand('agentbridge.openUsageMonitor');
        break;
      }
      case 'editPrompt': {
        const role = String(msg.role) as AgentPromptRole;
        await vscode.commands.executeCommand('agentbridge.editPrompt', role);
        break;
      }
      case 'resetPrompt': {
        const role = String(msg.role) as AgentPromptRole;
        await vscode.commands.executeCommand('agentbridge.resetPrompt', role);
        break;
      }
      case 'sendPrompt': {
        const ws = this.getActiveWorkspacePath();
        if (!ws) {
          throw new Error('Open a workspace folder in VS Code before running AgentBridge.');
        }
        await this.orchestrator.handleUserPrompt(String(msg.text || ''), ws);
        break;
      }
      case 'cancelRun': {
        this.orchestrator.cancelActiveRun();
        break;
      }
      case 'retryQuotaNow': {
        await this.orchestrator.retryWaitingQuota();
        break;
      }
      case 'newSession': {
        this.orchestrator.resetSession();
        break;
      }
      case 'switchSession': {
        if (msg.sessionId) {
          this.orchestrator.loadSavedSession(String(msg.sessionId));
        }
        break;
      }
      case 'deleteSession': {
        if (msg.sessionId) {
          this.orchestrator.deleteSavedSession(String(msg.sessionId));
        }
        break;
      }
      case 'intervene': {
        const target = String(msg.target) as InterventionTarget;
        const text = String(msg.text || '');
        await this.orchestrator.handleIntervention(target, text);
        break;
      }
      case 'openFileLine': {
        const ws = this.getActiveWorkspacePath();
        if (!ws) return;
        await this.openWorkspaceFileAtLine(ws, String(msg.file || ''), Number(msg.line || 1));
        break;
      }
      case 'openDiff': {
        const ws = this.getActiveWorkspacePath();
        if (!ws) return;
        await this.openWorkspaceGitDiff(ws, msg.file ? String(msg.file) : undefined);
        break;
      }
      case 'copyTimelineMessage': {
        await this.handleCopyTimelineMessage(msg);
        break;
      }
      case 'refreshTelemetry': {
        await this.pushTelemetryOnly();
        break;
      }
      case 'exportTelemetry': {
        await vscode.commands.executeCommand('agentbridge.exportTelemetry');
        break;
      }
      case 'refreshModels': {
        await this.refreshModels();
        this.pushStateOnly();
        break;
      }
      case 'updateSetting': {
        const key = String(msg.key || '');
        const allowed = new Set([
          'astraModel',
          'astraEffort',
          'heliumModel',
          'reviewPassEnabled',
          'reviewerEffort',
          'reviewerStrategy',
          'reviewerPriorityOrder',
          'solModel',
          'heliumSkipPermissions',
        ]);
        if (!allowed.has(key)) return;
        const cfg = vscode.workspace.getConfiguration('agentbridge');
        const value =
          key === 'astraEffort'
            ? clampAstraEffort(msg.value)
            : key === 'reviewerEffort'
              ? normalizeReviewerEffort(msg.value)
              : key === 'reviewPassEnabled'
                ? Boolean(msg.value)
                : key === 'reviewerPriorityOrder'
                  ? normalizeReviewerPriorityOrder(msg.value)
                  : msg.value;
        await cfg.update(key, value, vscode.ConfigurationTarget.Global);
        this.pushStateOnly();
        break;
      }
    }
  }
}
