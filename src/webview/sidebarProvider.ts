import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import {
  extractCodeBlocks,
  extractFileLocation,
  ParsedCodeBlock,
  ShellFamily,
} from '../markdown/markdownRenderer.js';
import {
  clampAstraEffort,
  DEFAULT_ASTRA_THROTTLE_MODEL,
  normalizeAstraThrottleEffort,
  normalizeAstraThrottleMode,
  normalizeReviewerEffort,
} from '../orchestrator/schemas.js';
import type { AgentBridgeOrchestrator } from '../orchestrator/stateMachine.js';
import type { TelemetryStore } from '../telemetry/store.js';
import {
  formatByteSize,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_TOTAL_IMAGE_BYTES,
  redactImageDataUrls,
  validateImageBuffer,
  validateIncomingImageAttachments,
} from '../chat/imageAttachments.js';
import type {
  DiscoveredModel,
  InterventionTarget,
  ProjectMemoryCategory,
  TransientImageAttachment,
} from '../types.js';
import type { ActiveUsageManager } from '../usage/usageManager.js';
import { normalizeReviewerPriorityOrder } from '../usage/usageManager.js';
import {
  AGENT_PROMPT_LABELS,
  AGENT_PROMPT_ROLES,
  AgentPromptRole,
  PromptStore,
} from '../prompts/promptStore.js';
import {
  canonicalizeWorkspacePath,
  normalizeProjectMemoryCategory,
  PROJECT_MEMORY_CATEGORIES,
  PROJECT_MEMORY_CATEGORY_LABELS,
} from '../sessions/projectMemory.js';
import {
  normalizeVoiceLanguage,
  normalizeVoiceMaxDuration,
  normalizeVoiceModel,
  VoiceService,
} from '../voice/index.js';
import { buildWebviewHtml } from './webviewHtml.js';

const execFileAsync = promisify(execFile);

interface ManagedTerminalEntry {
  family: ShellFamily;
  cwd: string;
  label: string;
  busy: boolean;
}

interface WorkspaceFileResolution {
  ok: boolean;
  filePath?: string;
  line?: number;
  column?: number;
  ambiguous?: Array<{ folderName: string; folderPath: string; filePath: string }>;
  error?: string;
}

function isPathInsideRoot(rootPath: string, candidatePath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function shellLabelForFamily(family: ShellFamily): string {
  switch (family) {
    case 'bash':
      return 'Bash';
    case 'sh':
      return 'sh';
    case 'zsh':
      return 'zsh';
    case 'posix':
      return 'Shell';
    case 'powershell':
      return 'PowerShell';
    case 'cmd':
      return 'CMD';
  }
}

function getShellFamilyFromPath(shellPath: string): ShellFamily | 'fish' | null {
  if (!shellPath) return null;
  const base = shellPath.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (base === 'bash' || base === 'bash.exe') return 'bash';
  if (base === 'sh' || base === 'sh.exe' || base === 'dash' || base === 'ash') return 'sh';
  if (base === 'zsh' || base === 'zsh.exe') return 'zsh';
  if (
    base === 'pwsh' ||
    base === 'pwsh.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe'
  ) {
    return 'powershell';
  }
  if (base === 'cmd' || base === 'cmd.exe') return 'cmd';
  if (base === 'fish' || base === 'fish.exe') return 'fish';
  return null;
}

function isShellCompatible(requested: ShellFamily, terminalFamily: ShellFamily): boolean {
  if (requested === 'posix') {
    return terminalFamily === 'bash' || terminalFamily === 'sh' || terminalFamily === 'zsh';
  }
  if (requested === 'sh') {
    return terminalFamily === 'sh' || terminalFamily === 'bash' || terminalFamily === 'zsh';
  }
  return requested === terminalFamily;
}

function isWindowsSystemWslBash(candidatePath: string): boolean {
  const lower = candidatePath.replace(/\//g, '\\').toLowerCase();
  return lower.includes('\\windows\\system32\\bash.exe') || lower.includes('\\windows\\sysnative\\bash.exe');
}

function findInPath(names: string[], skipWslBash = false): string | null {
  const pathEnv = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (skipWslBash && isWindowsSystemWslBash(candidate)) continue;
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function findAvailableShell(
  requested: ShellFamily
): { shellPath: string; actualFamily: ShellFamily; label: string } | null {
  const defaultShell = typeof vscode.env?.shell === 'string' ? vscode.env.shell : '';
  const defaultFamily = getShellFamilyFromPath(defaultShell);
  if (
    defaultShell &&
    defaultFamily &&
    defaultFamily !== 'fish' &&
    isShellCompatible(requested, defaultFamily)
  ) {
    return {
      shellPath: defaultShell,
      actualFamily: defaultFamily,
      label: shellLabelForFamily(defaultFamily),
    };
  }

  const checkCandidates = (
    family: ShellFamily,
    pathNames: string[],
    absolutePaths: string[],
    skipWslBash = false
  ): { shellPath: string; actualFamily: ShellFamily; label: string } | null => {
    for (const abs of absolutePaths) {
      if (abs && (!skipWslBash || !isWindowsSystemWslBash(abs)) && isExecutableFile(abs)) {
        return { shellPath: abs, actualFamily: family, label: shellLabelForFamily(family) };
      }
    }
    const found = findInPath(pathNames, skipWslBash);
    if (found) {
      return { shellPath: found, actualFamily: family, label: shellLabelForFamily(family) };
    }
    return null;
  };

  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const progFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (requested === 'powershell') {
      return (
        checkCandidates('powershell', ['pwsh.exe', 'pwsh'], [
          path.join(progFiles, 'PowerShell', '7', 'pwsh.exe'),
        ]) ||
        checkCandidates('powershell', ['powershell.exe'], [
          path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ])
      );
    }
    if (requested === 'cmd') {
      return checkCandidates('cmd', ['cmd.exe'], [
        process.env.ComSpec || '',
        path.join(sysRoot, 'System32', 'cmd.exe'),
      ]);
    }
    if (requested === 'bash' || requested === 'posix' || requested === 'sh') {
      const gitBash = checkCandidates(
        'bash',
        ['bash.exe'],
        [
          path.join(progFiles, 'Git', 'bin', 'bash.exe'),
          path.join(progFiles, 'Git', 'usr', 'bin', 'bash.exe'),
        ],
        true
      );
      if (gitBash) return gitBash;
      if (requested === 'sh' || requested === 'posix') {
        return checkCandidates('sh', ['sh.exe'], [
          path.join(progFiles, 'Git', 'bin', 'sh.exe'),
          path.join(progFiles, 'Git', 'usr', 'bin', 'sh.exe'),
        ]);
      }
      return null;
    }
    if (requested === 'zsh') {
      return checkCandidates('zsh', ['zsh.exe'], []);
    }
    return null;
  }

  // POSIX (Linux / macOS / WSL)
  if (requested === 'bash') {
    return checkCandidates('bash', ['bash'], ['/bin/bash', '/usr/bin/bash']);
  }
  if (requested === 'zsh') {
    return checkCandidates('zsh', ['zsh'], ['/bin/zsh', '/usr/bin/zsh']);
  }
  if (requested === 'sh') {
    return (
      checkCandidates('sh', ['sh'], ['/bin/sh', '/usr/bin/sh']) ||
      checkCandidates('bash', ['bash'], ['/bin/bash', '/usr/bin/bash'])
    );
  }
  if (requested === 'posix') {
    return (
      checkCandidates('bash', ['bash'], ['/bin/bash', '/usr/bin/bash']) ||
      checkCandidates('zsh', ['zsh'], ['/bin/zsh', '/usr/bin/zsh']) ||
      checkCandidates('sh', ['sh'], ['/bin/sh', '/usr/bin/sh'])
    );
  }
  if (requested === 'powershell') {
    return checkCandidates('powershell', ['pwsh'], ['/usr/bin/pwsh', '/usr/local/bin/pwsh']);
  }
  // cmd is not available natively on POSIX/WSL
  return null;
}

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
  private voiceService?: VoiceService;
  private lastKnownSessionId: string | null = null;
  private viewDisposables: vscode.Disposable[] = [];
  private managedTerminals = new Map<vscode.Terminal, ManagedTerminalEntry>();
  private terminalDisposables: vscode.Disposable[] = [];
  private terminalHooksRegistered = false;

  constructor(params: {
    extensionUri: vscode.Uri;
    orchestrator: AgentBridgeOrchestrator;
    telemetry: TelemetryStore;
    usageManager: ActiveUsageManager;
    promptStore: PromptStore;
    voiceService?: VoiceService;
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
    this.voiceService = params.voiceService;
    this.refreshModels = params.refreshModels;
    this.getDiscoveredModels = params.getDiscoveredModels;
    this.startupWarnings = params.startupWarnings;

    this.lastKnownSessionId = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '') || null;

    this.orchestrator.on('stateChanged', () => {
      const nextSid = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '') || null;
      if (this.lastKnownSessionId && nextSid && this.lastKnownSessionId !== nextSid) {
        this.voiceService?.handleSessionChange(nextSid);
      }
      this.lastKnownSessionId = nextSid;
      this.pushStateOnly();
    });

    this.orchestrator.on('telemetryUpdated', () => {
      void this.pushTelemetryOnly();
    });

    this.usageManager.on('quotaUpdated', () => {
      this.pushStateOnly();
    });

    if (this.voiceService) {
      this.voiceService.on('stateChanged', (snap) => {
        this.pushVoiceState(snap);
      });
      this.voiceService.on('meter', (meter) => {
        if (!this.view) return;
        void this.view.webview.postMessage({ type: 'voiceMeter', meter });
      });
      this.voiceService.on('transcript', (transcript) => {
        if (!this.view) return;
        void this.view.webview.postMessage({ type: 'voiceTranscript', transcript });
      });
    }

    this.registerTerminalHooks();
  }

  private registerTerminalHooks(): void {
    if (this.terminalHooksRegistered) return;
    this.terminalHooksRegistered = true;

    if (typeof vscode.window?.onDidCloseTerminal === 'function') {
      this.terminalDisposables.push(
        vscode.window.onDidCloseTerminal((terminal) => {
          this.managedTerminals.delete(terminal);
        })
      );
    }
    if (typeof vscode.window?.onDidStartTerminalShellExecution === 'function') {
      this.terminalDisposables.push(
        vscode.window.onDidStartTerminalShellExecution((event) => {
          const entry = this.managedTerminals.get(event.terminal);
          if (entry) entry.busy = true;
        })
      );
    }
    if (typeof vscode.window?.onDidEndTerminalShellExecution === 'function') {
      this.terminalDisposables.push(
        vscode.window.onDidEndTerminalShellExecution((event) => {
          const entry = this.managedTerminals.get(event.terminal);
          if (entry) entry.busy = false;
        })
      );
    }
  }

  public dispose(): void {
    this.voiceService?.handleWebviewHidden();
    while (this.viewDisposables.length > 0) {
      this.viewDisposables.pop()?.dispose();
    }
    while (this.terminalDisposables.length > 0) {
      this.terminalDisposables.pop()?.dispose();
    }
    this.managedTerminals.clear();
  }

  public pushVoiceState(snap?: ReturnType<VoiceService['getSnapshot']>): void {
    if (!this.view || !this.voiceService) return;
    void this.view.webview.postMessage({
      type: 'voiceState',
      voice: snap ?? this.voiceService.getSnapshot(),
    });
  }

  public async toggleDictation(): Promise<void> {
    if (!this.voiceService) return;
    const sessionId = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '');
    // Signal webview to switch to Conversation tab and snapshot caret before recording starts.
    if (this.view) {
      void this.view.webview.postMessage({
        type: 'voiceCommandToggle',
        sessionId,
      });
    }
    await this.voiceService.toggleDictation(sessionId);
  }

  public cancelDictation(): void {
    this.voiceService?.cancel('command');
  }

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    while (this.viewDisposables.length > 0) {
      this.viewDisposables.pop()?.dispose();
    }
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri],
    };

    webviewView.webview.html = buildWebviewHtml(webviewView.webview, this.extensionUri);

    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage(async (msg) => {
        try {
          await this.handleWebviewMessage(msg);
        } catch (err) {
          vscode.window.showErrorMessage(
            `AgentBridge: ${redactImageDataUrls(err instanceof Error ? err.message : String(err))}`
          );
        }
      })
    );

    if (typeof webviewView.onDidChangeVisibility === 'function') {
      this.viewDisposables.push(
        webviewView.onDidChangeVisibility(() => {
          if (!webviewView.visible) {
            this.voiceService?.handleWebviewHidden();
          } else {
            this.pushVoiceState();
          }
        })
      );
    }

    if (typeof webviewView.onDidDispose === 'function') {
      this.viewDisposables.push(
        webviewView.onDidDispose(() => {
          this.voiceService?.handleWebviewHidden();
          if (this.view === webviewView) {
            this.view = undefined;
          }
        })
      );
    }

    this.pushFullState();
    this.pushVoiceState();
  }

  private getWorkspaceFolders(): readonly vscode.WorkspaceFolder[] {
    return vscode.workspace?.workspaceFolders ?? [];
  }

  private getActiveWorkspacePath(): string | null {
    const folders = this.getWorkspaceFolders();
    if (!folders || folders.length === 0) return null;
    return folders[0].uri.fsPath;
  }

  private getSessionWorkspacePath(): string | null {
    const snapshot = this.orchestrator.getStateSnapshot();
    const sessionWs =
      typeof snapshot?.sessionWorkspacePath === 'string' && snapshot.sessionWorkspacePath
        ? snapshot.sessionWorkspacePath
        : null;
    const folders = this.getWorkspaceFolders();
    if (sessionWs && folders.some((f) => path.resolve(f.uri.fsPath) === path.resolve(sessionWs))) {
      return sessionWs;
    }
    return null;
  }

  private getPreferredWorkspacePath(): string | null {
    return this.getSessionWorkspacePath() ?? this.getActiveWorkspacePath();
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
    const memoryTargetWorkspace = this.getPreferredWorkspacePath();
    const projectMemory =
      typeof this.orchestrator.getProjectMemorySnapshot === 'function'
        ? this.orchestrator.getProjectMemorySnapshot(memoryTargetWorkspace)
        : { resolved: false, workspacePath: null, entries: [], pendingProposals: [] };
    void this.view.webview.postMessage({
      type: 'state',
      workspacePath,
      startupWarnings: this.startupWarnings,
      models: this.getDiscoveredModels(),
      orchestrator: this.orchestrator.getStateSnapshot(),
      savedSessions: this.orchestrator.listSavedSessions(workspacePath),
      codexThreads: this.cachedCodexThreads,
      projectMemory: {
        ...projectMemory,
        categories: PROJECT_MEMORY_CATEGORIES.map((id) => ({
          id,
          label: PROJECT_MEMORY_CATEGORY_LABELS[id],
        })),
      },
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

  private resolveAndValidateWorkspaceFile(
    rawInput: string,
    explicitLine?: number | null,
    explicitCol?: number | null,
    preferredWorkspacePath?: string | null
  ): WorkspaceFileResolution {
    const raw = String(rawInput || '').trim();
    if (!raw) {
      return { ok: false, error: 'Empty file reference.' };
    }
    if (/[\u0000-\u001f\u007f]/.test(raw)) {
      return { ok: false, error: 'File reference contains control characters.' };
    }

    // Block UNC and protocol-relative paths immediately
    if (raw.startsWith('\\\\') || raw.startsWith('//')) {
      return { ok: false, error: 'UNC and network paths are blocked.' };
    }

    // Check explicit URI scheme
    let working = raw;
    let isFileUri = false;
    if (/^file:/i.test(working)) {
      if (!/^file:\/\/(?:localhost)?\//i.test(working)) {
        return { ok: false, error: 'Remote or unsupported file: host is blocked.' };
      }
      isFileUri = true;
      working = working.replace(/^file:\/\/(?:localhost)?/i, '');
      // On Windows, file:///C:/foo -> C:/foo
      if (/^\/[A-Za-z]:[\\/]/.test(working)) {
        working = working.slice(1);
      }
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(working) && !/^[A-Za-z]:[\\/]/.test(working)) {
      return { ok: false, error: 'Unsupported URI scheme.' };
    }

    // Extract line/col location before decoding the path part
    const loc = extractFileLocation(working);
    let pathPart = loc.pathPart;
    const line =
      typeof explicitLine === 'number' && Number.isFinite(explicitLine) && explicitLine >= 1
        ? Math.floor(explicitLine)
        : loc.line && loc.line >= 1
          ? loc.line
          : 1;
    const column =
      typeof explicitCol === 'number' && Number.isFinite(explicitCol) && explicitCol >= 1
        ? Math.floor(explicitCol)
        : loc.column && loc.column >= 1
          ? loc.column
          : 1;

    // Decode percent encoding once safely (reject malformed sequences & control chars)
    if (isFileUri || /%[0-9A-Fa-f]{2}/.test(pathPart)) {
      // Reject double-encoded traversal markers like %252e%252e or %252f
      if (/%25(?:2e|2f|5c|00)/i.test(pathPart)) {
        return { ok: false, error: 'Encoded path traversal is blocked.' };
      }
      try {
        pathPart = decodeURIComponent(pathPart);
      } catch {
        return { ok: false, error: 'Invalid percent-encoding in file path.' };
      }
    }

    if (/[\u0000-\u001f\u007f]/.test(pathPart)) {
      return { ok: false, error: 'Decoded file path contains control characters.' };
    }

    // Unescape Markdown escaped spaces ("\ " -> " ")
    pathPart = pathPart.replace(/\\ /g, ' ');

    if (pathPart.startsWith('\\\\') || pathPart.startsWith('//')) {
      return { ok: false, error: 'UNC and network paths are blocked.' };
    }

    const folders = this.getWorkspaceFolders();
    const roots: Array<{ name: string; fsPath: string }> = folders.map((f) => ({
      name: f.name || path.basename(f.uri.fsPath),
      fsPath: f.uri.fsPath,
    }));
    if (roots.length === 0 && preferredWorkspacePath) {
      roots.push({
        name: path.basename(preferredWorkspacePath),
        fsPath: preferredWorkspacePath,
      });
    }
    if (roots.length === 0) {
      return { ok: false, error: 'No workspace folder is open.' };
    }

    const winDriveMatch = pathPart.match(/^([A-Za-z]):[\\/](.*)$/);
    const isWinAbs = Boolean(winDriveMatch);
    const isPosixAbs = pathPart.startsWith('/');

    const matches: Array<{ folderName: string; folderPath: string; filePath: string }> = [];
    const seenReal = new Set<string>();
    let sawSymlinkEscape = false;
    let sawDirectory = false;
    let sawOutsideWorkspace = false;

    for (const root of roots) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(root.fsPath);
      } catch {
        continue;
      }

      let candidate: string | null = null;
      if (isWinAbs && winDriveMatch) {
        if (process.platform === 'win32') {
          candidate = path.resolve(pathPart.replace(/\//g, '\\'));
        } else {
          // On WSL/Linux, map C:\foo -> /mnt/c/foo only if inside this workspace root
          const driveLetter = winDriveMatch[1].toLowerCase();
          const restPosix = winDriveMatch[2].replace(/\\/g, '/');
          candidate = path.posix.resolve(`/mnt/${driveLetter}`, restPosix);
        }
      } else if (isPosixAbs) {
        candidate = path.resolve(pathPart);
      } else {
        // Normalize Windows separators inside relative paths on POSIX
        const relNorm = process.platform === 'win32' ? pathPart : pathPart.replace(/\\/g, '/');
        candidate = path.resolve(root.fsPath, relNorm);
      }

      if (!candidate) continue;

      if (!isPathInsideRoot(path.resolve(root.fsPath), candidate)) {
        sawOutsideWorkspace = true;
        continue;
      }

      if (!fs.existsSync(candidate)) {
        continue;
      }

      let realCandidate: string;
      try {
        realCandidate = fs.realpathSync(candidate);
      } catch {
        continue;
      }

      if (!isPathInsideRoot(realRoot, realCandidate)) {
        sawSymlinkEscape = true;
        continue;
      }

      try {
        const stat = fs.statSync(realCandidate);
        if (!stat.isFile()) {
          sawDirectory = true;
          continue;
        }
      } catch {
        continue;
      }

      if (!seenReal.has(realCandidate)) {
        seenReal.add(realCandidate);
        matches.push({
          folderName: root.name,
          folderPath: root.fsPath,
          filePath: realCandidate,
        });
      }
    }

    if (matches.length === 1) {
      return { ok: true, filePath: matches[0].filePath, line, column };
    }

    if (matches.length > 1) {
      if (preferredWorkspacePath) {
        const preferredResolved = path.resolve(preferredWorkspacePath);
        const preferredMatch = matches.find(
          (m) => path.resolve(m.folderPath) === preferredResolved
        );
        if (preferredMatch) {
          return { ok: true, filePath: preferredMatch.filePath, line, column };
        }
      }
      return { ok: true, ambiguous: matches, line, column };
    }

    if (sawSymlinkEscape) {
      return { ok: false, error: 'File target escapes the workspace via symlink.' };
    }
    if (sawDirectory) {
      return { ok: false, error: 'Reference points to a directory, not a file.' };
    }
    if (sawOutsideWorkspace && (isPosixAbs || isWinAbs || pathPart.includes('..'))) {
      return { ok: false, error: 'File path is outside the open workspace.' };
    }
    return { ok: false, error: `File not found in workspace: ${pathPart}` };
  }

  private async openResolvedDocument(filePath: string, line: number, column: number): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const maxLine = typeof doc?.lineCount === 'number' && doc.lineCount > 0 ? doc.lineCount - 1 : 0;
    const lineZero = Math.min(Math.max(0, (line || 1) - 1), maxLine);
    let colZero = Math.max(0, (column || 1) - 1);
    if (typeof doc?.lineAt === 'function') {
      try {
        const lineLen = doc.lineAt(lineZero).text.length;
        colZero = Math.min(colZero, lineLen);
      } catch {
        colZero = 0;
      }
    }
    const pos = new vscode.Position(lineZero, colZero);
    await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(pos, pos),
      preview: false,
    });
  }

  public async openWorkspaceFileAtLine(
    workspacePath: string,
    relOrAbsFile: string,
    line1Indexed?: number,
    col1Indexed?: number
  ): Promise<void> {
    const resolution = this.resolveAndValidateWorkspaceFile(
      relOrAbsFile,
      line1Indexed,
      col1Indexed,
      workspacePath
    );
    if (!resolution.ok) {
      if (typeof vscode.window?.showWarningMessage === 'function') {
        vscode.window.showWarningMessage(resolution.error || 'Cannot open file reference.');
      }
      return;
    }
    if (resolution.ambiguous && resolution.ambiguous.length > 1) {
      const pick = await vscode.window.showQuickPick(
        resolution.ambiguous.map((m) => ({
          label: `${m.folderName}: ${path.relative(m.folderPath, m.filePath)}`,
          description: m.filePath,
          filePath: m.filePath,
        })),
        { placeHolder: 'Multiple workspace files match — choose which one to open' }
      );
      if (!pick) return;
      await this.openResolvedDocument(pick.filePath, resolution.line || 1, resolution.column || 1);
      return;
    }
    if (resolution.filePath) {
      await this.openResolvedDocument(
        resolution.filePath,
        resolution.line || 1,
        resolution.column || 1
      );
    }
  }

  private postProjectMemoryFeedback(ok: boolean, message: string): void {
    if (!this.view) return;
    void this.view.webview.postMessage({
      type: 'projectMemoryResult',
      ok,
      message,
    });
  }

  private async handleProjectMemoryMessage(msg: any): Promise<void> {
    if (msg.type === 'dismissMemoryProposal') {
      const proposalId = typeof msg.proposalId === 'string' ? msg.proposalId : '';
      if (proposalId) {
        this.orchestrator.dismissMemoryProposal(proposalId);
        this.postProjectMemoryFeedback(true, 'Dismissed memory proposal.');
      }
      this.pushStateOnly();
      return;
    }

    const activeWs = this.getPreferredWorkspacePath();
    const resolvedActive = canonicalizeWorkspacePath(activeWs);
    if (!resolvedActive) {
      this.postProjectMemoryFeedback(
        false,
        'Workspace identity is unresolved. Open a workspace folder before managing project memory.'
      );
      return;
    }

    if (typeof msg.workspacePath === 'string' && msg.workspacePath.trim()) {
      const requestedCanonical = canonicalizeWorkspacePath(msg.workspacePath);
      if (!requestedCanonical || requestedCanonical !== resolvedActive) {
        this.postProjectMemoryFeedback(
          false,
          'Memory scope changed — refresh and retry against the current workspace root.'
        );
        this.pushStateOnly();
        return;
      }
    }

    switch (msg.type) {
      case 'addMemoryEntry': {
        const category = normalizeProjectMemoryCategory(msg.category) as ProjectMemoryCategory | null;
        if (!category) {
          this.postProjectMemoryFeedback(false, 'Select a valid memory category.');
          return;
        }
        const res = this.orchestrator.addProjectMemoryEntry(
          resolvedActive,
          category,
          String(msg.text || '')
        );
        this.postProjectMemoryFeedback(
          res.ok,
          res.ok ? 'Saved confirmed memory entry.' : res.error
        );
        break;
      }
      case 'updateMemoryEntry': {
        const entryId = typeof msg.entryId === 'string' ? msg.entryId : '';
        const category = msg.category
          ? (normalizeProjectMemoryCategory(msg.category) as ProjectMemoryCategory | null) ?? undefined
          : undefined;
        const res = this.orchestrator.updateProjectMemoryEntry(
          resolvedActive,
          entryId,
          String(msg.text || ''),
          category
        );
        this.postProjectMemoryFeedback(
          res.ok,
          res.ok ? 'Updated memory entry.' : res.error
        );
        break;
      }
      case 'deleteMemoryEntry': {
        const entryId = typeof msg.entryId === 'string' ? msg.entryId : '';
        const deleted = this.orchestrator.deleteProjectMemoryEntry(resolvedActive, entryId);
        this.postProjectMemoryFeedback(
          deleted,
          deleted ? 'Deleted memory entry.' : 'Memory entry not found.'
        );
        break;
      }
      case 'clearProjectMemory': {
        const confirmed =
          msg.confirmed === true ||
          (await vscode.window.showWarningMessage(
            `Clear all saved project memory for "${path.basename(resolvedActive)}"?`,
            { modal: true },
            'Clear Memory'
          )) === 'Clear Memory';
        if (!confirmed) return;
        this.orchestrator.clearProjectMemory(resolvedActive);
        this.postProjectMemoryFeedback(true, 'Cleared project memory for this workspace.');
        break;
      }
      case 'confirmMemoryProposal': {
        const proposalId = typeof msg.proposalId === 'string' ? msg.proposalId : '';
        const res = this.orchestrator.confirmMemoryProposal(proposalId, resolvedActive);
        this.postProjectMemoryFeedback(
          res.ok,
          res.ok ? 'Confirmed and saved to project memory.' : res.error
        );
        break;
      }
    }
    this.pushStateOnly();
  }

  private async handleOpenFileRef(msg: any): Promise<void> {
    const ref = typeof msg.ref === 'string' ? msg.ref : '';
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    if (sessionId) {
      const snapshot = this.orchestrator.getStateSnapshot();
      if (String(snapshot?.sessionId || '') !== sessionId) {
        vscode.window.showWarningMessage('File reference is from an inactive session.');
        return;
      }
    }
    const line =
      typeof msg.line === 'number' && Number.isFinite(msg.line) && msg.line >= 1
        ? Math.floor(msg.line)
        : undefined;
    const col =
      typeof msg.col === 'number' && Number.isFinite(msg.col) && msg.col >= 1
        ? Math.floor(msg.col)
        : undefined;
    const preferredWs = this.getSessionWorkspacePath() || '';
    await this.openWorkspaceFileAtLine(preferredWs, ref, line, col);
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

  private resolveCodeBlockFromMessage(msg: any): {
    ok: boolean;
    requestId: string;
    sessionId: string;
    itemId: string;
    blockIndex: number;
    block?: ParsedCodeBlock;
    error?: string;
  } {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
    const itemId = typeof msg.itemId === 'string' ? msg.itemId : '';
    const blockIndex =
      typeof msg.blockIndex === 'number' &&
      Number.isInteger(msg.blockIndex) &&
      msg.blockIndex >= 0
        ? msg.blockIndex
        : -1;

    if (!requestId || !sessionId || !itemId || blockIndex < 0) {
      return { ok: false, requestId, sessionId, itemId, blockIndex, error: 'Invalid code block request.' };
    }

    const snapshot = this.orchestrator.getStateSnapshot();
    if (String(snapshot.sessionId || '') !== sessionId) {
      return { ok: false, requestId, sessionId, itemId, blockIndex, error: 'Code block is from an inactive session.' };
    }

    const entry = Array.isArray(snapshot.timeline)
      ? snapshot.timeline.find((item) => item && String(item.id || '') === itemId)
      : undefined;
    if (!entry || typeof entry.markdown !== 'string') {
      return { ok: false, requestId, sessionId, itemId, blockIndex, error: 'Message is no longer available.' };
    }

    const blocks = extractCodeBlocks(entry.markdown);
    const block = blocks[blockIndex];
    if (!block) {
      return { ok: false, requestId, sessionId, itemId, blockIndex, error: 'Code block is no longer available.' };
    }

    return { ok: true, requestId, sessionId, itemId, blockIndex, block };
  }

  private getOrCreateCompatibleTerminal(
    requestedFamily: ShellFamily,
    cwd: string
  ): { terminal: vscode.Terminal; label: string } | { error: string } {
    const liveSet = Array.isArray(vscode.window?.terminals)
      ? new Set(vscode.window.terminals)
      : null;

    // Only reuse an AgentBridge-managed terminal that is compatible, rooted at cwd, alive, and idle.
    for (const [terminal, meta] of this.managedTerminals.entries()) {
      if (liveSet && !liveSet.has(terminal)) {
        this.managedTerminals.delete(terminal);
        continue;
      }
      if (meta.busy) continue;
      if (path.resolve(meta.cwd) !== path.resolve(cwd)) continue;
      if (!isShellCompatible(requestedFamily, meta.family)) continue;
      return { terminal, label: meta.label };
    }

    const shell = findAvailableShell(requestedFamily);
    if (!shell) {
      const requestedLabel = shellLabelForFamily(requestedFamily);
      return {
        error: `${requestedLabel} is not available in this environment. Copy the command and run it in a compatible terminal.`,
      };
    }

    if (typeof vscode.window?.createTerminal !== 'function') {
      return { error: 'VS Code integrated terminal API is unavailable.' };
    }

    const terminal = vscode.window.createTerminal({
      name: `AgentBridge (${shell.label})`,
      shellPath: shell.shellPath,
      cwd,
    });
    this.managedTerminals.set(terminal, {
      family: shell.actualFamily,
      cwd,
      label: shell.label,
      busy: false,
    });
    return { terminal, label: shell.label };
  }

  private async handleCodeBlockAction(
    action: 'copy' | 'paste' | 'run',
    msg: any
  ): Promise<void> {
    const resolved = this.resolveCodeBlockFromMessage(msg);
    const postResult = (payload: {
      ok: boolean;
      status?: string;
      error?: string;
      stagedText?: string;
    }) => {
      if (!this.view) return;
      void this.view.webview.postMessage({
        type: 'codeBlockActionResult',
        action,
        requestId: resolved.requestId,
        sessionId: resolved.sessionId,
        itemId: resolved.itemId,
        blockIndex: resolved.blockIndex,
        ...payload,
      });
    };

    if (!resolved.ok || !resolved.block) {
      postResult({ ok: false, error: resolved.error || 'Unable to resolve code block.' });
      return;
    }

    const block = resolved.block;

    if (action === 'copy') {
      try {
        await vscode.env.clipboard.writeText(block.content);
        postResult({ ok: true, status: 'copied' });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        postResult({
          ok: false,
          error: detail ? `Clipboard write failed: ${detail}` : 'Clipboard write failed.',
        });
      }
      return;
    }

    if (!block.isShell || !block.shellFamily) {
      postResult({ ok: false, error: 'Code block is not an executable shell snippet.' });
      return;
    }

    if (block.hasControlChars) {
      postResult({
        ok: false,
        error: block.controlCharReason || 'Blocked hidden control characters in command.',
      });
      return;
    }

    if (block.isTranscript || !block.executable) {
      postResult({
        ok: false,
        error: block.nonExecutableReason || 'Snippet is copy-only and cannot be sent to terminal.',
      });
      return;
    }

    if (action === 'paste') {
      // Never pass multiline text into terminal.sendText because embedded newlines execute lines.
      if (!block.canDirectPaste || block.commandText.includes('\n') || block.commandText.includes('\r')) {
        postResult({
          ok: true,
          status: 'staged',
          stagedText: block.commandText,
        });
        return;
      }

      const cwd = this.getPreferredWorkspacePath();
      if (!cwd) {
        postResult({ ok: false, error: 'Open a workspace folder before pasting to terminal.' });
        return;
      }

      const termRes = this.getOrCreateCompatibleTerminal(block.shellFamily, cwd);
      if ('error' in termRes) {
        postResult({ ok: false, error: termRes.error });
        return;
      }

      const safeSingleLine = block.commandText.replace(/[\r\n]+/g, '');
      termRes.terminal.show(false);
      termRes.terminal.sendText(safeSingleLine, false);
      postResult({ ok: true, status: 'pasted' });
      return;
    }

    // action === 'run'
    if (vscode.workspace?.isTrusted !== true) {
      postResult({
        ok: false,
        error: 'Workspace Trust is required before running terminal commands.',
      });
      return;
    }

    const cwd = this.getPreferredWorkspacePath();
    if (!cwd) {
      postResult({ ok: false, error: 'Open a workspace folder before running terminal commands.' });
      return;
    }

    const termRes = this.getOrCreateCompatibleTerminal(block.shellFamily, cwd);
    if ('error' in termRes) {
      postResult({ ok: false, error: termRes.error });
      return;
    }

    if (block.requiresPreviewConfirm) {
      const previewHeader =
        block.executionMode === 'multi_single_line' || block.executionMode === 'multiline'
          ? `Run all ${block.commandCount} commands in ${termRes.label} (${path.basename(cwd)})?`
          : `Run this command in ${termRes.label} (${path.basename(cwd)})?`;
      const detailLines: string[] = [];
      if (block.ambiguousReason) detailLines.push(`Note: ${block.ambiguousReason}`);
      detailLines.push(block.commandText);
      const confirmLabel =
        block.executionMode === 'multi_single_line' || block.executionMode === 'multiline'
          ? 'Run All Commands'
          : 'Run Command';
      const choice = await vscode.window.showWarningMessage(
        previewHeader,
        { modal: true, detail: detailLines.join('\n\n') },
        confirmLabel
      );
      if (choice !== confirmLabel) {
        postResult({ ok: true, status: 'cancelled' });
        return;
      }
    }

    termRes.terminal.show(false);
    termRes.terminal.sendText(block.commandText, true);
    postResult({ ok: true, status: 'ran' });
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

  private async handlePickImages(msg: any): Promise<void> {
    if (!this.view) return;
    const activeSid = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '');
    const reqSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : activeSid;
    const postPicked = (attachments: TransientImageAttachment[], errors: string[]) => {
      if (!this.view) return;
      void this.view.webview.postMessage({
        type: 'imagesPicked',
        sessionId: reqSid,
        attachments,
        errors,
      });
    };

    if (reqSid !== activeSid) {
      postPicked([], ['Active chat changed before attaching images.']);
      return;
    }

    const rawExistingCount = Number(msg.existingCount);
    const existingCount =
      Number.isFinite(rawExistingCount) && rawExistingCount > 0
        ? Math.min(Math.floor(rawExistingCount), MAX_IMAGES_PER_MESSAGE)
        : 0;
    const rawExistingBytes = Number(msg.existingBytes);
    const existingBytes =
      Number.isFinite(rawExistingBytes) && rawExistingBytes > 0
        ? Math.min(Math.floor(rawExistingBytes), MAX_TOTAL_IMAGE_BYTES)
        : 0;

    if (existingCount >= MAX_IMAGES_PER_MESSAGE) {
      postPicked([], [`You can attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`]);
      return;
    }

    if (typeof vscode.window?.showOpenDialog !== 'function') {
      postPicked([], ['File picker is unavailable in this environment.']);
      return;
    }

    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: 'Attach Images',
      filters: {
        'JPEG & PNG Images': ['jpg', 'jpeg', 'png'],
      },
    });
    if (!uris || uris.length === 0) {
      return;
    }

    // Drop immediately if the user switched sessions while the dialog was open.
    if (String(this.orchestrator.getStateSnapshot?.()?.sessionId || '') !== reqSid) {
      return;
    }

    const attachments: TransientImageAttachment[] = [];
    const errors: string[] = [];
    let runningCount = existingCount;
    let runningBytes = existingBytes;

    for (const uri of uris) {
      if (runningCount >= MAX_IMAGES_PER_MESSAGE) {
        errors.push(`Limit reached: you can attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`);
        break;
      }
      if (!uri || uri.scheme !== 'file') {
        errors.push('Only local JPEG and PNG files can be attached.');
        continue;
      }
      const displayName = path.basename(uri.fsPath || uri.path || 'image');
      try {
        let fileSize: number | null = null;
        if (typeof vscode.workspace?.fs?.stat === 'function') {
          const st = await vscode.workspace.fs.stat(uri);
          fileSize = typeof st?.size === 'number' ? st.size : null;
        } else if (uri.fsPath) {
          const st = await fs.promises.stat(uri.fsPath);
          fileSize = st.size;
        }
        if (fileSize !== null && fileSize > MAX_IMAGE_BYTES) {
          errors.push(
            `${displayName}: File size (${formatByteSize(fileSize)}) exceeds the maximum allowed ${formatByteSize(MAX_IMAGE_BYTES)} per image.`
          );
          continue;
        }

        const bytes =
          typeof vscode.workspace?.fs?.readFile === 'function'
            ? await vscode.workspace.fs.readFile(uri)
            : await fs.promises.readFile(uri.fsPath);

        const validated = validateImageBuffer({
          bytes,
          name: displayName,
        });
        if (!validated.ok) {
          errors.push(`${displayName}: ${validated.error}`);
          continue;
        }
        if (runningBytes + validated.attachment.byteLength > MAX_TOTAL_IMAGE_BYTES) {
          errors.push(
            `${displayName}: Combined image size would exceed the maximum allowed ${formatByteSize(MAX_TOTAL_IMAGE_BYTES)} per message.`
          );
          continue;
        }
        attachments.push(validated.attachment);
        runningCount += 1;
        runningBytes += validated.attachment.byteLength;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        errors.push(`${displayName}: Failed to read image (${redactImageDataUrls(detail)}).`);
      }
    }

    if (String(this.orchestrator.getStateSnapshot?.()?.sessionId || '') !== reqSid) {
      return;
    }

    postPicked(attachments, errors);
  }

  private async handleSendPrompt(msg: any): Promise<void> {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const activeSid = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '');
    const reqSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : activeSid;
    const postSendResult = (ok: boolean, error?: string) => {
      if (!this.view || !requestId) return;
      void this.view.webview.postMessage({
        type: 'sendPromptResult',
        requestId,
        sessionId: reqSid,
        ok,
        ...(error ? { error: redactImageDataUrls(error) } : {}),
      });
    };

    const fail = (message: string) => {
      if (requestId) {
        postSendResult(false, message);
        return;
      }
      throw new Error(message);
    };

    const ws = this.getActiveWorkspacePath();
    if (!ws) {
      fail('Open a workspace folder in VS Code before running AgentBridge.');
      return;
    }

    if (typeof msg.sessionId === 'string' && msg.sessionId && msg.sessionId !== activeSid) {
      fail('Active chat changed — your draft and attachments were kept. Try sending again.');
      return;
    }

    const validation = validateIncomingImageAttachments(msg.attachments);
    if (!validation.ok) {
      fail(validation.error);
      return;
    }

    const text = String(msg.text || '');
    if (!text.trim() && validation.attachments.length === 0) {
      fail('Enter a message or attach a JPEG/PNG image before sending.');
      return;
    }

    let accepted = false;
    try {
      await this.orchestrator.handleUserPrompt(text, ws, {
        ...(validation.attachments.length > 0 ? { images: validation.attachments } : {}),
        onAccepted: () => {
          accepted = true;
          postSendResult(true);
        },
      });
      if (!accepted) {
        postSendResult(false, 'Message was not accepted.');
      }
    } catch (err) {
      const detail = redactImageDataUrls(err instanceof Error ? err.message : String(err));
      if (!accepted) {
        fail(detail);
      } else {
        throw new Error(detail);
      }
    }
  }

  private async handleWebviewMessage(msg: any): Promise<void> {
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'ready': {
        this.pushFullState();
        void this.refreshCodexThreads();
        if (this.voiceService) {
          this.pushVoiceState();
          void this.voiceService.refreshStatus();
        }
        break;
      }
      case 'voiceRefresh': {
        if (this.voiceService) {
          await this.voiceService.refreshStatus();
        }
        break;
      }
      case 'voiceToggle': {
        if (!this.voiceService) break;
        const activeSid = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '');
        const reqSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : activeSid;
        if (reqSid !== activeSid) {
          this.pushVoiceState();
          break;
        }
        await this.voiceService.toggleDictation(activeSid);
        break;
      }
      case 'voiceStart': {
        if (!this.voiceService) break;
        const activeSid = String(this.orchestrator.getStateSnapshot?.()?.sessionId || '');
        const reqSid = typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : activeSid;
        if (reqSid !== activeSid) {
          this.pushVoiceState();
          break;
        }
        await this.voiceService.startDictation(activeSid);
        break;
      }
      case 'voiceStop': {
        if (!this.voiceService) break;
        await this.voiceService.stopDictation();
        break;
      }
      case 'voiceCancel': {
        this.voiceService?.cancel('user');
        break;
      }
      case 'voiceSetup': {
        if (!this.voiceService) break;
        await this.voiceService.startSetup({ confirmed: msg.confirmed === true });
        break;
      }
      case 'voiceDismissError': {
        this.voiceService?.dismissError();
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
      case 'addMemoryEntry':
      case 'updateMemoryEntry':
      case 'deleteMemoryEntry':
      case 'clearProjectMemory':
      case 'confirmMemoryProposal':
      case 'dismissMemoryProposal': {
        await this.handleProjectMemoryMessage(msg);
        break;
      }
      case 'pickImages': {
        await this.handlePickImages(msg);
        break;
      }
      case 'sendPrompt': {
        await this.handleSendPrompt(msg);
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
        const ws = this.getPreferredWorkspacePath();
        if (!ws) return;
        await this.openWorkspaceFileAtLine(ws, String(msg.file || ''), Number(msg.line || 1));
        break;
      }
      case 'openFileRef': {
        await this.handleOpenFileRef(msg);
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
      case 'copyCodeBlock': {
        await this.handleCodeBlockAction('copy', msg);
        break;
      }
      case 'pasteCodeBlock': {
        await this.handleCodeBlockAction('paste', msg);
        break;
      }
      case 'runCodeBlock': {
        await this.handleCodeBlockAction('run', msg);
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
          'astraThrottleMode',
          'astraThrottleModel',
          'astraThrottleEffort',
          'heliumModel',
          'reviewPassEnabled',
          'reviewerEffort',
          'reviewerStrategy',
          'reviewerPriorityOrder',
          'solModel',
          'heliumSkipPermissions',
          'voiceLanguage',
          'voiceModel',
          'voiceMaxDurationSeconds',
          'voiceSource',
        ]);
        if (!allowed.has(key)) return;
        const cfg = vscode.workspace.getConfiguration('agentbridge');
        const value =
          key === 'astraEffort'
            ? clampAstraEffort(msg.value)
            : key === 'astraThrottleMode'
              ? normalizeAstraThrottleMode(msg.value)
              : key === 'astraThrottleModel'
                ? (typeof msg.value === 'string' && msg.value.trim()
                    ? msg.value.trim()
                    : DEFAULT_ASTRA_THROTTLE_MODEL)
                : key === 'astraThrottleEffort'
                  ? normalizeAstraThrottleEffort(msg.value)
                  : key === 'reviewerEffort'
                    ? normalizeReviewerEffort(msg.value)
              : key === 'reviewPassEnabled'
                ? Boolean(msg.value)
                : key === 'reviewerPriorityOrder'
                  ? normalizeReviewerPriorityOrder(msg.value)
                  : key === 'voiceLanguage'
                    ? normalizeVoiceLanguage(msg.value)
                    : key === 'voiceModel'
                      ? normalizeVoiceModel(msg.value)
                      : key === 'voiceMaxDurationSeconds'
                        ? normalizeVoiceMaxDuration(msg.value)
                        : key === 'voiceSource'
                          ? String(msg.value || '').trim()
                          : msg.value;
        await cfg.update(key, value, vscode.ConfigurationTarget.Global);
        this.pushStateOnly();
        if (key === 'voiceLanguage' || key === 'voiceModel' || key === 'voiceMaxDurationSeconds' || key === 'voiceSource') {
          this.pushVoiceState();
        }
        break;
      }
    }
  }
}
