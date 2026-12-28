import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type {
  DiscoveredModel,
  ReasoningEffort,
  TransientImageAttachment,
} from '../types.js';
import {
  redactImageDataUrls,
  validateIncomingImageAttachments,
} from '../chat/imageAttachments.js';
import { classifyQuotaError, QuotaExhaustedError } from '../usage/quotaError.js';

interface JsonRpcPending {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface StartThreadOptions {
  model: string;
  cwd: string;
  ephemeral?: boolean;
  sandbox?: 'read-only' | 'workspace-write';
  developerInstructions?: string;
}

export interface ResumeThreadOptions {
  threadId: string;
  cwd?: string;
  model?: string;
  sandbox?: 'read-only' | 'workspace-write';
  developerInstructions?: string;
}

export interface CodexThreadSummary {
  id: string;
  title: string;
  preview: string;
  cwd: string;
  model: string | null;
  source: string | null;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface CodexThreadMessage {
  role: 'user' | 'astra';
  text: string;
  timestampIso: string;
}

export interface RunTurnOptions {
  threadId: string;
  text: string;
  images?: TransientImageAttachment[];
  model?: string;
  effort?: ReasoningEffort;
  cwd?: string;
  allowWorkspaceWrite?: boolean;
  outputSchema?: Record<string, unknown>;
  onProgress?: (statusText: string) => void;
  signal?: AbortSignal;
}

export interface TurnExecutionResult<T = unknown> {
  turnId: string;
  rawText: string;
  parsed: T;
  durationMs: number | null;
}

export class CodexAppServerClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private initPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, JsonRpcPending>();
  private loadedThreads = new Set<string>();
  private stdoutBuf = '';
  private codexBinaryPath: string;

  constructor(codexBinaryPath: string) {
    super();
    this.codexBinaryPath = codexBinaryPath;
  }

  public setBinaryPath(codexBinaryPath: string): void {
    if (this.codexBinaryPath !== codexBinaryPath) {
      this.codexBinaryPath = codexBinaryPath;
      this.dispose();
    }
  }

  public async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.spawnAndInitialize();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    const child = spawn(this.codexBinaryPath, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.proc = child;
    this.stdoutBuf = '';

    child.stdout.on('data', (chunk: Buffer) => {
      this.handleStdout(chunk.toString('utf8'));
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.emit('stderr', chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      this.failAllPending(new Error(`codex app-server process error: ${err.message}`));
      this.loadedThreads.clear();
      this.proc = null;
      this.initPromise = null;
    });

    child.on('exit', (code, signal) => {
      this.failAllPending(
        new Error(`codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
      );
      this.loadedThreads.clear();
      this.proc = null;
      this.initPromise = null;
    });

    await this.sendRequest('initialize', {
      clientInfo: {
        name: 'agentbridge-vscode',
        version: '0.1.0',
      },
    });
    this.sendNotification('initialized');
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let newlineIdx: number;
    while ((newlineIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
      const line = this.stdoutBuf.slice(0, newlineIdx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(newlineIdx + 1);
      if (!line) continue;

      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }

      // Response to a client request
      if (typeof msg.id === 'number' && !msg.method) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const errObj = msg.error && typeof msg.error === 'object' ? msg.error : null;
            const errMsg = redactImageDataUrls(errObj?.message || JSON.stringify(msg.error));
            const errData: Record<string, unknown> | null = errObj
              ? {
                  ...errObj,
                  ...(errObj.data && typeof errObj.data === 'object' ? errObj.data : {}),
                }
              : null;
            const quotaInfo = classifyQuotaError({
              message: errMsg,
              code: errObj?.code ?? errObj?.httpStatusCode ?? null,
              status:
                typeof errObj?.codexErrorInfo === 'string'
                  ? errObj.codexErrorInfo
                  : typeof errObj?.status === 'string'
                    ? errObj.status
                    : undefined,
              data: errData,
              provider: 'codex',
              poolId: 'codex',
            });
            if (quotaInfo) {
              entry.reject(new QuotaExhaustedError(quotaInfo));
            } else {
              entry.reject(new Error(`Codex RPC ${entry.method} failed: ${errMsg}`));
            }
          } else {
            entry.resolve(msg.result);
          }
        }
        continue;
      }

      // Server-initiated request (e.g. approval checks)
      if (msg.id !== undefined && typeof msg.method === 'string') {
        this.handleServerRequest(msg.id, msg.method, msg.params);
        continue;
      }

      // Server notification
      if (typeof msg.method === 'string') {
        this.emit('notification', msg.method, msg.params);
      }
    }
  }

  private handleServerRequest(id: number | string, method: string, _params: any): void {
    // Astra and Sol both run strictly in read-only mode (`approvalPolicy: "never"`).
    // If a server request still arrives, decline mutations cleanly so the RPC loop never blocks.
    if (
      method === 'item/fileChange/requestApproval' ||
      method === 'applyPatchApproval'
    ) {
      this.writeRaw({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
      return;
    }
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'execCommandApproval'
    ) {
      this.writeRaw({ jsonrpc: '2.0', id, result: { decision: 'decline' } });
      return;
    }
    this.writeRaw({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported server request in read-only bridge: ${method}` },
    });
  }

  private writeRaw(payload: unknown): void {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) {
      throw new Error('codex app-server is not running');
    }
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  private sendNotification(method: string, params?: unknown): void {
    const msg: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      msg.params = params;
    }
    this.writeRaw(msg);
  }

  private sendRequest<T = any>(
    method: string,
    params: unknown,
    timeoutMs = 60000
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timeout (${timeoutMs}ms) calling ${method}`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.writeRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private failAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  public async listModels(): Promise<DiscoveredModel[]> {
    await this.ensureStarted();
    const res = await this.sendRequest<{ data: any[] }>('model/list', {});
    const list = Array.isArray(res?.data) ? res.data : [];
    return list
      .filter((m) => !m.hidden)
      .map((m) => ({
        id: String(m.id || m.model),
        displayName: String(m.displayName || m.id),
        provider: 'codex' as const,
        description: m.description ? String(m.description) : undefined,
        efforts: Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts.map((e: any) => String(e.reasoningEffort))
          : ['low', 'medium', 'high'],
        inputModalities: Array.isArray(m.inputModalities)
          ? m.inputModalities
              .map((mod: any) => String(mod))
              .filter(
                (mod: string): mod is 'text' | 'image' | 'audio' =>
                  mod === 'text' || mod === 'image' || mod === 'audio'
              )
          : undefined,
        isDefault: Boolean(m.isDefault),
      }));
  }

  public async readRateLimits(): Promise<{
    ordinaryUsageAllowed: boolean;
    planType: string | null;
    primaryUsedPct: number;
    primaryWindowMins: number;
    primaryResetsAtUnix: number | null;
    primaryValid: boolean;
    secondaryUsedPct: number;
    secondaryWindowMins: number;
    secondaryResetsAtUnix: number | null;
    secondaryValid: boolean;
  }> {
    await this.ensureStarted();
    const res = await this.sendRequest<any>('account/rateLimits/read', undefined, 15000);
    const rl = res?.rateLimits ?? res?.rateLimitsByLimitId?.codex ?? {};
    const primaryRawUsed = rl?.primary?.usedPercent;
    const primaryRawMins = rl?.primary?.windowDurationMins;
    const primaryRawReset = rl?.primary?.resetsAt;
    const primaryValid =
      typeof primaryRawUsed === 'number' &&
      Number.isFinite(primaryRawUsed) &&
      primaryRawUsed >= 0 &&
      primaryRawUsed <= 100 &&
      typeof primaryRawMins === 'number' &&
      Number.isFinite(primaryRawMins) &&
      primaryRawMins > 0 &&
      (primaryRawReset === null ||
        primaryRawReset === undefined ||
        (typeof primaryRawReset === 'number' && Number.isFinite(primaryRawReset) && primaryRawReset > 0));

    const secondaryRawUsed = rl?.secondary?.usedPercent;
    const secondaryRawMins = rl?.secondary?.windowDurationMins;
    const secondaryRawReset = rl?.secondary?.resetsAt;
    const secondaryValid =
      typeof secondaryRawUsed === 'number' &&
      Number.isFinite(secondaryRawUsed) &&
      secondaryRawUsed >= 0 &&
      secondaryRawUsed <= 100 &&
      typeof secondaryRawMins === 'number' &&
      Number.isFinite(secondaryRawMins) &&
      secondaryRawMins > 0 &&
      (secondaryRawReset === null ||
        secondaryRawReset === undefined ||
        (typeof secondaryRawReset === 'number' && Number.isFinite(secondaryRawReset) && secondaryRawReset > 0));

    return {
      ordinaryUsageAllowed: res?.ordinaryUsageAllowed !== false,
      planType: rl?.planType ?? null,
      primaryUsedPct: typeof primaryRawUsed === 'number' ? primaryRawUsed : 0,
      primaryWindowMins: typeof primaryRawMins === 'number' ? primaryRawMins : 300,
      primaryResetsAtUnix: typeof primaryRawReset === 'number' ? primaryRawReset : null,
      primaryValid,
      secondaryUsedPct: typeof secondaryRawUsed === 'number' ? secondaryRawUsed : 0,
      secondaryWindowMins: typeof secondaryRawMins === 'number' ? secondaryRawMins : 10080,
      secondaryResetsAtUnix: typeof secondaryRawReset === 'number' ? secondaryRawReset : null,
      secondaryValid,
    };
  }

  public async startThread(opts: StartThreadOptions): Promise<string> {
    await this.ensureStarted();
    const res = await this.sendRequest<{ thread: { id: string } }>('thread/start', {
      model: opts.model,
      cwd: opts.cwd,
      approvalPolicy: 'never',
      sandbox: opts.sandbox ?? 'read-only',
      ephemeral: Boolean(opts.ephemeral),
      developerInstructions: opts.developerInstructions ?? null,
    });
    const threadId = res?.thread?.id;
    if (!threadId) {
      throw new Error('Codex thread/start did not return a thread ID');
    }
    this.loadedThreads.add(threadId);
    return threadId;
  }

  public isThreadLoaded(threadId: string): boolean {
    return this.loadedThreads.has(threadId);
  }

  public async resumeThread(opts: ResumeThreadOptions): Promise<string> {
    await this.ensureStarted();
    if (this.loadedThreads.has(opts.threadId)) {
      return opts.threadId;
    }
    const res = await this.sendRequest<{ thread?: { id?: string } }>('thread/resume', {
      threadId: opts.threadId,
      cwd: opts.cwd ?? null,
      model: opts.model ?? null,
      approvalPolicy: 'never',
      sandbox: opts.sandbox ?? 'read-only',
      developerInstructions: opts.developerInstructions ?? null,
    });
    const resolvedId = res?.thread?.id || opts.threadId;
    this.loadedThreads.add(resolvedId);
    return resolvedId;
  }

  public async listThreads(limit = 30): Promise<CodexThreadSummary[]> {
    await this.ensureStarted();
    const res = await this.sendRequest<{ data?: any[] }>(
      'thread/list',
      { limit },
      15000
    );
    const data = Array.isArray(res?.data) ? res.data : [];
    return data
      .filter((t) => t && t.id && !t.ephemeral && !t.parentThreadId)
      .map((t) => {
        const createdSec = typeof t.createdAt === 'number' ? t.createdAt : Date.now() / 1000;
        const updatedSec = typeof t.updatedAt === 'number' ? t.updatedAt : createdSec;
        const preview = String(t.preview || '').replace(/\s+/g, ' ').trim();
        const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : '';
        return {
          id: String(t.id),
          title: name || (preview.length > 64 ? `${preview.slice(0, 61)}...` : preview) || 'Codex Chat',
          preview: preview.slice(0, 120),
          cwd: String(t.cwd || ''),
          model: typeof t.model === 'string' ? t.model : null,
          source: typeof t.source === 'string' ? t.source : null,
          createdAtIso: new Date(createdSec * 1000).toISOString(),
          updatedAtIso: new Date(updatedSec * 1000).toISOString(),
        };
      });
  }

  public async readThread(threadId: string): Promise<{
    summary: CodexThreadSummary;
    messages: CodexThreadMessage[];
  }> {
    await this.ensureStarted();
    const res = await this.sendRequest<{ thread?: any }>(
      'thread/read',
      { threadId, includeTurns: true },
      20000
    );
    const t = res?.thread;
    if (!t || !t.id) {
      throw new Error(`Codex thread ${threadId} could not be read.`);
    }
    const createdSec = typeof t.createdAt === 'number' ? t.createdAt : Date.now() / 1000;
    const updatedSec = typeof t.updatedAt === 'number' ? t.updatedAt : createdSec;
    const preview = String(t.preview || '').replace(/\s+/g, ' ').trim();
    const name = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : '';

    const messages: CodexThreadMessage[] = [];
    const turns = Array.isArray(t.turns) ? t.turns : [];
    for (const turn of turns) {
      const turnTsSec =
        typeof turn?.completedAt === 'number'
          ? turn.completedAt
          : typeof turn?.startedAt === 'number'
            ? turn.startedAt
            : updatedSec;
      const items = Array.isArray(turn?.items) ? turn.items : [];
      for (const item of items) {
        if (!item) continue;
        if (item.type === 'userMessage' && Array.isArray(item.content)) {
          const text = item.content
            .filter((c: any) => c && c.type === 'text' && typeof c.text === 'string')
            .map((c: any) => c.text)
            .join('\n')
            .trim();
          if (text) {
            messages.push({
              role: 'user',
              text,
              timestampIso: new Date(
                typeof item.completedAtMs === 'number' ? item.completedAtMs : turnTsSec * 1000
              ).toISOString(),
            });
          }
        } else if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
          let displayText = item.text.trim();
          // If this was a previous AgentBridge Astra JSON turn, unwrap chat_response cleanly
          if (displayText.startsWith('{') && displayText.includes('"chat_response"')) {
            try {
              const parsed = JSON.parse(displayText);
              if (typeof parsed?.chat_response === 'string') {
                displayText = parsed.chat_response;
              }
            } catch {
              // keep raw text
            }
          }
          messages.push({
            role: 'astra',
            text: displayText,
            timestampIso: new Date(
              typeof item.completedAtMs === 'number' ? item.completedAtMs : turnTsSec * 1000
            ).toISOString(),
          });
        }
      }
    }

    return {
      summary: {
        id: String(t.id),
        title: name || (preview.length > 64 ? `${preview.slice(0, 61)}...` : preview) || 'Codex Chat',
        preview: preview.slice(0, 120),
        cwd: String(t.cwd || ''),
        model: typeof t.model === 'string' ? t.model : null,
        source: typeof t.source === 'string' ? t.source : null,
        createdAtIso: new Date(createdSec * 1000).toISOString(),
        updatedAtIso: new Date(updatedSec * 1000).toISOString(),
      },
      messages,
    };
  }

  public async interruptTurn(threadId: string, turnId: string): Promise<void> {
    if (!this.proc || this.proc.killed) return;
    try {
      await this.sendRequest('turn/interrupt', { threadId, turnId }, 10000);
    } catch {
      // ignore if turn already completed
    }
  }

  public async runTurn<T = string>(opts: RunTurnOptions): Promise<TurnExecutionResult<T>> {
    const hasImages = Array.isArray(opts.images) && opts.images.length > 0;
    let validatedImages: TransientImageAttachment[] = [];
    if (hasImages) {
      const validation = validateIncomingImageAttachments(opts.images);
      if (!validation.ok) {
        throw new Error(`Invalid image attachment: ${validation.error}`);
      }
      validatedImages = validation.attachments;
    }

    await this.ensureStarted();

    let activeTurnId: string | null = null;
    let deltaAccumulator = '';
    let completedAgentMessage: string | null = null;

    return new Promise<TurnExecutionResult<T>>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        this.off('notification', onNotification);
        if (opts.signal) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        if (activeTurnId) {
          void this.interruptTurn(opts.threadId, activeTurnId);
        }
        finishError(new Error('Turn cancelled by user'));
      };

      if (opts.signal) {
        if (opts.signal.aborted) {
          return finishError(new Error('Turn cancelled by user'));
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const onNotification = (method: string, params: any) => {
        if (!params || params.threadId !== opts.threadId) return;
        if (activeTurnId && params.turnId && params.turnId !== activeTurnId) return;

        if (method === 'item/started' && params.item) {
          if (params.item.type === 'commandExecution' && params.item.command) {
            opts.onProgress?.(`Inspecting workspace: ${params.item.command}`);
          } else if (params.item.type === 'reasoning') {
            opts.onProgress?.('Reasoning...');
          }
        } else if (method === 'item/reasoning/summaryTextDelta' && params.delta) {
          const line = String(params.delta).trim();
          if (line) opts.onProgress?.(line.slice(0, 120));
        } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          deltaAccumulator += params.delta;
        } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
          if (typeof params.item.text === 'string' && params.item.text.length > 0) {
            completedAgentMessage = params.item.text;
          }
        } else if (method === 'turn/completed' && params.turn) {
          const turn = params.turn;
          if (activeTurnId && turn.id !== activeTurnId) return;

          if (turn.status === 'interrupted') {
            return finishError(new Error('Codex turn was interrupted'));
          }
          if (turn.status === 'failed') {
            const errObj = turn.error && typeof turn.error === 'object' ? turn.error : null;
            const errMsg = redactImageDataUrls(
              errObj?.message || JSON.stringify(turn.error || 'Unknown turn failure')
            );
            const errData: Record<string, unknown> = {
              ...(errObj || {}),
              ...(errObj?.data && typeof errObj.data === 'object' ? errObj.data : {}),
              ...(errObj?.additionalDetails && typeof errObj.additionalDetails === 'object'
                ? errObj.additionalDetails
                : {}),
              ...(turn.retryAfterSeconds !== undefined ? { retryAfterSeconds: turn.retryAfterSeconds } : {}),
              ...(turn.retry_after_seconds !== undefined ? { retry_after_seconds: turn.retry_after_seconds } : {}),
              ...(turn.resetsAt !== undefined ? { resetsAt: turn.resetsAt } : {}),
            };
            const quotaInfo = classifyQuotaError({
              message: errMsg,
              code:
                errObj?.code ??
                errObj?.httpStatusCode ??
                errObj?.responseStatusCode ??
                errObj?.statusCode ??
                null,
              status:
                typeof errObj?.codexErrorInfo === 'string'
                  ? errObj.codexErrorInfo
                  : typeof errObj?.status === 'string'
                    ? errObj.status
                    : undefined,
              data: errData,
              provider: 'codex',
              poolId: 'codex',
            });
            if (quotaInfo) {
              return finishError(new QuotaExhaustedError(quotaInfo));
            }
            return finishError(new Error(`Codex turn failed: ${errMsg}`));
          }

          const finalRaw = (completedAgentMessage ?? deltaAccumulator).trim();
          let parsedValue: any = finalRaw;
          if (opts.outputSchema) {
            try {
              parsedValue = JSON.parse(finalRaw);
            } catch (parseErr) {
              return finishError(
                new Error(
                  `Failed to parse structured JSON from Codex turn: ${(parseErr as Error).message}. Raw text: ${finalRaw.slice(0, 400)}`
                )
              );
            }
          }

          if (!settled) {
            settled = true;
            cleanup();
            resolve({
              turnId: turn.id,
              rawText: finalRaw,
              parsed: parsedValue as T,
              durationMs: turn.durationMs ?? null,
            });
          }
        }
      };

      this.on('notification', onNotification);

      const sandboxPolicy =
        opts.allowWorkspaceWrite && opts.cwd
          ? {
              type: 'workspaceWrite',
              writableRoots: [opts.cwd],
              networkAccess: false,
              excludeTmpdirEnvVar: false,
              excludeSlashTmp: false,
            }
          : {
              type: 'readOnly',
              networkAccess: false,
            };

      const turnInput: Array<Record<string, unknown>> = [];
      if (opts.text.length > 0 || validatedImages.length === 0) {
        turnInput.push({
          type: 'text',
          text: opts.text,
          text_elements: [],
        });
      }
      for (const img of validatedImages) {
        turnInput.push({
          type: 'image',
          url: `data:${img.mimeType};base64,${img.base64Data}`,
        });
      }

      const turnParams: Record<string, unknown> = {
        threadId: opts.threadId,
        input: turnInput,
        approvalPolicy: 'never',
        sandboxPolicy,
      };
      if (opts.cwd) turnParams.cwd = opts.cwd;
      if (opts.model) turnParams.model = opts.model;
      if (opts.effort) turnParams.effort = opts.effort;
      if (opts.outputSchema) turnParams.outputSchema = opts.outputSchema;

      this.sendRequest<{ turn: { id: string } }>('turn/start', turnParams, 120000)
        .then((res) => {
          activeTurnId = res?.turn?.id ?? null;
          if (opts.signal?.aborted && activeTurnId) {
            void this.interruptTurn(opts.threadId, activeTurnId);
          }
        })
        .catch((err) => {
          finishError(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  public dispose(): void {
    this.failAllPending(new Error('Codex client disposed'));
    this.loadedThreads.clear();
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
    }
    this.proc = null;
    this.initPromise = null;
  }
}
