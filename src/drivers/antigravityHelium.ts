import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { DiscoveredModel, HeliumRunResult } from '../types.js';
import {
  classifyQuotaError,
  inferQuotaPoolForModel,
  QuotaExhaustedError,
} from '../usage/quotaError.js';

const execFileAsync = promisify(execFile);

export interface RunHeliumOptions {
  prompt: string;
  cwd: string;
  model: string;
  resumeConversationId?: string | null;
  skipPermissions?: boolean;
  onProgress?: (statusText: string) => void;
  signal?: AbortSignal;
}

export interface RunAntigravityReviewOptions<T = unknown> {
  prompt: string;
  cwd: string;
  model: string;
  allowDocEdits?: boolean;
  skipPermissions?: boolean;
  jsonSchema?: Record<string, unknown>;
  resumeConversationId?: string | null;
  onProgress?: (statusText: string) => void;
  signal?: AbortSignal;
}

export interface AntigravityReviewResult<T = unknown> {
  conversationId: string | null;
  rawText: string;
  parsed: T;
  durationSeconds: number;
  totalTokens: number;
}

export interface RawAntigravityUsageBucket {
  id: string;
  name: string;
  window: '5h' | 'weekly' | string;
  remaining_fraction: number;
  reset_time?: string;
}

export interface RawAntigravityUsageGroup {
  name: string;
  description?: string;
  buckets: RawAntigravityUsageBucket[];
}

function hasStructuredResultError(r: any): boolean {
  if (!r || typeof r !== 'object') return false;
  if (r.error_code !== undefined && r.error_code !== null) {
    const ec = r.error_code;
    if (ec !== 0 && ec !== '' && ec !== 'OK' && ec !== 'SUCCESS') {
      return true;
    }
  }
  if (r.error === undefined || r.error === null || r.error === false || r.error === '') {
    return false;
  }
  if (typeof r.error === 'string') {
    return r.error.trim().length > 0;
  }
  if (typeof r.error === 'object') {
    if (Object.keys(r.error).length === 0) return false;
    if (typeof r.error.status === 'string' && /^(?:OK|SUCCESS)$/i.test(r.error.status.trim())) {
      return false;
    }
    return true;
  }
  return Boolean(r.error);
}

/**
 * Final argv safeguard for CLI prompt arguments: escapes any remaining actual
 * NUL byte (U+0000) to visible `\0` text without altering literal backslash
 * sequences, other arguments, or caller-owned source strings.
 */
export function sanitizePromptForArgv(prompt: string): string {
  if (!prompt.includes('\0')) return prompt;
  return prompt.replace(/\0/g, '\\0');
}

function buildAgyPromptArgs(prompt: string, model: string, extraArgs: string[]): string[] {
  return ['-p', sanitizePromptForArgv(prompt), '--model', model, ...extraArgs];
}

function formatSpawnStartError(roleLabel: string, err: unknown): Error {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as any).code === 'string'
      ? ` [${(err as any).code}]`
      : '';
  const msg = err instanceof Error ? err.message : String(err);
  return new Error(`Failed to start ${roleLabel}${code}: ${msg}`);
}

export class AntigravityHeliumDriver {
  private agyBinaryPath: string;
  private lastVerifiedModels: DiscoveredModel[] = [];
  private hasVerifiedCatalog = false;

  constructor(agyBinaryPath: string) {
    this.agyBinaryPath = agyBinaryPath;
  }

  public setBinaryPath(agyBinaryPath: string): void {
    this.agyBinaryPath = agyBinaryPath;
  }

  public hasVerifiedModelCatalog(): boolean {
    return this.hasVerifiedCatalog;
  }

  public getVerifiedModels(): DiscoveredModel[] {
    return [...this.lastVerifiedModels];
  }

  public async listModels(): Promise<DiscoveredModel[]> {
    try {
      const { stdout } = await execFileAsync(this.agyBinaryPath, ['models'], {
        encoding: 'utf8',
        timeout: 15000,
      });
      const parsed: DiscoveredModel[] = [];
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('Fetching')) continue;
        const parts = line.split(/\t+/);
        if (parts.length >= 2) {
          const id = parts[0].trim();
          const displayName = parts[1].trim();
          parsed.push({
            id,
            displayName,
            provider: 'antigravity',
            isDefault: id === 'gemini-helium-high',
          });
        }
      }
      if (parsed.length > 0) {
        this.lastVerifiedModels = parsed;
        this.hasVerifiedCatalog = true;
        return [...parsed];
      }
      // Retain last verified catalog if CLI returned empty output; never invent unverified IDs.
      return [...this.lastVerifiedModels];
    } catch {
      // Retain last verified catalog on refresh failure; never return hardcoded IDs as discovered.
      return [...this.lastVerifiedModels];
    }
  }

  public async readQuotaUsage(): Promise<RawAntigravityUsageGroup[]> {
    const { stdout } = await execFileAsync(this.agyBinaryPath, ['usage', '--json'], {
      encoding: 'utf8',
      timeout: 15000,
      env: {
        ...process.env,
        AGY_CLI_NONINTERACTIVE_HEADLESS: 'true',
      },
    });
    const trimmed = stdout.trim();
    const firstBrace = trimmed.indexOf('{');
    const jsonStr = firstBrace >= 0 ? trimmed.slice(firstBrace) : trimmed;
    const parsed = JSON.parse(jsonStr);
    const groups = parsed?.command?.data?.groups;
    return Array.isArray(groups) ? groups : [];
  }

  public async runHelium(opts: RunHeliumOptions): Promise<HeliumRunResult> {
    const args: string[] = buildAgyPromptArgs(opts.prompt, opts.model, [
      '--output-format',
      'stream-json',
      '--no-server',
    ]);

    if (opts.skipPermissions !== false) {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
    } else {
      args.push('--mode', 'accept-edits');
    }

    if (opts.resumeConversationId) {
      args.push('--resume', opts.resumeConversationId);
    }

    const startTime = Date.now();

    return new Promise<HeliumRunResult>((resolve, reject) => {
      if (opts.signal?.aborted) {
        return resolve({
          conversationId: opts.resumeConversationId ?? null,
          status: 'INTERRUPTED',
          responseText: 'Cancelled before Helium started.',
          durationSeconds: 0,
          stepsSummary: [],
        });
      }

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.agyBinaryPath, args, {
          cwd: opts.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            AGY_CLI_NONINTERACTIVE_HEADLESS: 'true',
          },
        });
      } catch (err) {
        return reject(formatSpawnStartError('Antigravity CLI (agy)', err));
      }

      let stdoutBuf = '';
      let stderrBuf = '';
      let conversationId: string | null = opts.resumeConversationId ?? null;
      let streamedResponse = '';
      let finalResultText: string | null = null;
      let finalStatus: 'SUCCESS' | 'FAILED' | 'INTERRUPTED' = 'SUCCESS';
      let explicitSuccessResult = false;
      let resultStatusRaw: string | undefined;
      let resultErrorRaw: string | undefined;
      let resultErrorCode: string | number | null = null;
      let resultErrorData: Record<string, unknown> | null = null;
      let durationSeconds = 0;
      let totalTokens = 0;
      const stepsSummary: string[] = [];
      let interrupted = false;

      const onAbort = () => {
        interrupted = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL');
        }, 3000);
      };

      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const processLine = (line: string) => {
        if (!line) return;
        let evt: any;
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }

        if (evt.conversation_id && typeof evt.conversation_id === 'string') {
          conversationId = evt.conversation_id;
        }

        if (evt.event === 'init') {
          opts.onProgress?.(`Helium initialized (${evt.init?.model || opts.model})`);
        } else if (evt.event === 'step_update' && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id) conversationId = su.conversation_id;

          if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
            streamedResponse += su.text_delta;
            const preview = su.text_delta.replace(/\s+/g, ' ').trim();
            if (preview.length > 0) {
              opts.onProgress?.(`Helium: ${preview.slice(0, 100)}`);
            }
          } else if (su.step_type && su.step_type !== 'user_input' && su.step_type !== 'agent_response') {
            const label = su.tool_name
              ? `${su.step_type}: ${su.tool_name}`
              : `${su.step_type} (${su.state || 'running'})`;
            if (su.state === 'ACTIVE') {
              stepsSummary.push(label);
              opts.onProgress?.(`Helium executing ${label}`);
            }
          }
        } else if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id) conversationId = r.conversation_id;
          if (typeof r.response === 'string') {
            finalResultText = r.response;
          }
          if (typeof r.duration_seconds === 'number') {
            durationSeconds = r.duration_seconds;
          }
          if (typeof r.usage?.total_tokens === 'number') {
            totalTokens = r.usage.total_tokens;
          }
          if (hasStructuredResultError(r)) {
            finalStatus = 'FAILED';
            explicitSuccessResult = false;
          } else if (r.status === 'SUCCESS') {
            explicitSuccessResult = true;
          } else if (r.status && r.status !== 'SUCCESS') {
            finalStatus = 'FAILED';
            resultStatusRaw = String(r.status);
          }
          const envelopeData: Record<string, unknown> = {};
          for (const k of [
            'status',
            'error_code',
            'errorCode',
            'httpStatusCode',
            'http_status_code',
            'statusCode',
            'retry_after_seconds',
            'retryAfterSeconds',
            'retry_after_ms',
            'retryAfterMs',
            'retry_after',
            'retryAfter',
            'resets_at',
            'resetsAt',
            'reset_at',
            'resetAt',
            'reset_time',
            'resetTime',
          ]) {
            if (r[k] !== undefined && r[k] !== null) {
              envelopeData[k] = r[k];
            }
          }
          if (r.error !== undefined && r.error !== null) {
            if (typeof r.error === 'string') {
              resultErrorRaw = r.error;
            } else if (typeof r.error === 'object') {
              resultErrorRaw =
                typeof r.error.message === 'string'
                  ? r.error.message
                  : JSON.stringify(r.error);
              resultErrorCode =
                r.error.code ??
                r.error.statusCode ??
                r.error.httpStatusCode ??
                r.error.status ??
                null;
              envelopeData.error = r.error;
              if (typeof r.error.status === 'string' && !resultStatusRaw) {
                resultStatusRaw = r.error.status;
              }
            }
          }
          if (r.error_code !== undefined && r.error_code !== null && resultErrorCode === null) {
            resultErrorCode = r.error_code;
          }
          if (Object.keys(envelopeData).length > 0) {
            resultErrorData = { ...(resultErrorData || {}), ...envelopeData };
          }
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          processLine(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        reject(formatSpawnStartError('Antigravity CLI (agy)', err));
      });

      child.on('close', (code) => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        if (stdoutBuf.trim()) {
          processLine(stdoutBuf.trim());
        }
        if (!durationSeconds) {
          durationSeconds = (Date.now() - startTime) / 1000;
        }
        if (interrupted) {
          return resolve({
            conversationId,
            status: 'INTERRUPTED',
            responseText: (finalResultText ?? streamedResponse).trim() || 'Interrupted by user.',
            durationSeconds,
            stepsSummary,
            totalTokens,
          });
        }
        if (code !== 0 && finalStatus === 'SUCCESS') {
          finalStatus = 'FAILED';
        }
        const responseText = (finalResultText ?? streamedResponse).trim();
        const rawError =
          finalStatus === 'FAILED'
            ? (resultErrorRaw || stderrBuf.slice(-2000) || undefined)
            : undefined;
        // Only classify quota exhaustion on failed runs, and NEVER pass successful model response text
        // (even if the process exited nonzero after an explicit SUCCESS result event!).
        const quotaExhausted =
          finalStatus === 'FAILED'
            ? classifyQuotaError({
                status: resultStatusRaw,
                message:
                  resultErrorRaw ||
                  (!explicitSuccessResult && code !== 0 ? (finalResultText ?? undefined) : undefined),
                stderr: stderrBuf,
                code: resultErrorCode,
                data: resultErrorData,
                provider: 'antigravity',
                poolId: inferQuotaPoolForModel('antigravity', opts.model),
              }) ?? undefined
            : undefined;
        resolve({
          conversationId,
          status: finalStatus,
          responseText,
          durationSeconds,
          stepsSummary,
          totalTokens,
          rawError,
          quotaExhausted,
        });
      });
    });
  }

  /**
   * Runs a verification/documentation or follow-up turn in Antigravity (Claude Sonnet 5.5 or Gemini Neon).
   * When `allowDocEdits` is true, permits workspace file edits so the reviewer can update documentation
   * after approving; follow-up Q&A turns stay strictly read-only (`--mode plan --sandbox`).
   */
  public async runReview<T = string>(
    opts: RunAntigravityReviewOptions<T>
  ): Promise<AntigravityReviewResult<T>> {
    const args: string[] = buildAgyPromptArgs(opts.prompt, opts.model, [
      '--disable-slash-commands',
      '--output-format',
      'stream-json',
      '--no-server',
    ]);

    if (opts.allowDocEdits) {
      if (opts.skipPermissions !== false) {
        args.push('--mode', 'auto', '--dangerously-skip-permissions');
      } else {
        args.push('--mode', 'accept-edits');
      }
    } else {
      args.push('--mode', 'plan', '--sandbox');
    }

    if (opts.jsonSchema) {
      args.push('--json-schema', JSON.stringify(opts.jsonSchema));
    }

    if (opts.resumeConversationId) {
      args.push('--resume', opts.resumeConversationId);
    }

    const startTime = Date.now();

    return new Promise<AntigravityReviewResult<T>>((resolve, reject) => {
      if (opts.signal?.aborted) {
        return reject(new Error('Review cancelled by user'));
      }

      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.agyBinaryPath, args, {
          cwd: opts.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            AGY_CLI_NONINTERACTIVE_HEADLESS: 'true',
          },
        });
      } catch (err) {
        return reject(formatSpawnStartError('Antigravity reviewer (agy)', err));
      }

      let stdoutBuf = '';
      let stderrBuf = '';
      let conversationId: string | null = opts.resumeConversationId ?? null;
      let streamedResponse = '';
      let finalResultText: string | null = null;
      let structuredOutput: unknown = undefined;
      let durationSeconds = 0;
      let totalTokens = 0;
      let interrupted = false;
      let failedStatus = false;
      let explicitSuccessResult = false;
      let resultStatusRaw: string | undefined;
      let resultErrorRaw: string | undefined;
      let resultErrorCode: string | number | null = null;
      let resultErrorData: Record<string, unknown> | null = null;

      const onAbort = () => {
        interrupted = true;
        child.kill('SIGTERM');
        setTimeout(() => {
          if (!child.killed) child.kill('SIGKILL');
        }, 3000);
      };

      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      const processLine = (line: string) => {
        if (!line) return;
        let evt: any;
        try {
          evt = JSON.parse(line);
        } catch {
          return;
        }
        if (evt.conversation_id) conversationId = String(evt.conversation_id);
        if (evt.event === 'step_update' && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id) conversationId = String(su.conversation_id);
          if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
            streamedResponse += su.text_delta;
            const preview = su.text_delta.replace(/\s+/g, ' ').trim();
            if (preview) opts.onProgress?.(preview.slice(0, 100));
          } else if (su.step_type && su.state === 'ACTIVE' && su.step_type !== 'user_input') {
            opts.onProgress?.(`Inspecting (${su.tool_name || su.step_type})...`);
          }
        } else if (evt.event === 'result' && evt.result) {
          const r = evt.result;
          if (r.conversation_id) conversationId = String(r.conversation_id);
          if (typeof r.response === 'string') finalResultText = r.response;
          if (r.structured_output !== undefined) structuredOutput = r.structured_output;
          if (typeof r.duration_seconds === 'number') durationSeconds = r.duration_seconds;
          if (typeof r.usage?.total_tokens === 'number') totalTokens = r.usage.total_tokens;
          if (hasStructuredResultError(r)) {
            failedStatus = true;
            explicitSuccessResult = false;
          } else if (r.status === 'SUCCESS') {
            explicitSuccessResult = true;
          } else if (r.status && r.status !== 'SUCCESS') {
            failedStatus = true;
            resultStatusRaw = String(r.status);
          }
          const envelopeData: Record<string, unknown> = {};
          for (const k of [
            'status',
            'error_code',
            'errorCode',
            'httpStatusCode',
            'http_status_code',
            'statusCode',
            'retry_after_seconds',
            'retryAfterSeconds',
            'retry_after_ms',
            'retryAfterMs',
            'retry_after',
            'retryAfter',
            'resets_at',
            'resetsAt',
            'reset_at',
            'resetAt',
            'reset_time',
            'resetTime',
          ]) {
            if (r[k] !== undefined && r[k] !== null) {
              envelopeData[k] = r[k];
            }
          }
          if (r.error !== undefined && r.error !== null) {
            if (typeof r.error === 'string') {
              resultErrorRaw = r.error;
            } else if (typeof r.error === 'object') {
              resultErrorRaw =
                typeof r.error.message === 'string'
                  ? r.error.message
                  : JSON.stringify(r.error);
              resultErrorCode =
                r.error.code ??
                r.error.statusCode ??
                r.error.httpStatusCode ??
                r.error.status ??
                null;
              envelopeData.error = r.error;
              if (typeof r.error.status === 'string' && !resultStatusRaw) {
                resultStatusRaw = r.error.status;
              }
            }
          }
          if (r.error_code !== undefined && r.error_code !== null && resultErrorCode === null) {
            resultErrorCode = r.error_code;
          }
          if (Object.keys(envelopeData).length > 0) {
            resultErrorData = { ...(resultErrorData || {}), ...envelopeData };
          }
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        let nl: number;
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          processLine(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        reject(formatSpawnStartError('Antigravity reviewer (agy)', err));
      });

      child.on('close', (code) => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        if (stdoutBuf.trim()) processLine(stdoutBuf.trim());
        if (!durationSeconds) durationSeconds = (Date.now() - startTime) / 1000;

        if (interrupted) {
          return reject(new Error('Reviewer cancelled by user'));
        }
        if (code !== 0 || failedStatus) {
          const errDetail = resultErrorRaw || stderrBuf.slice(-800) || (!explicitSuccessResult ? finalResultText : null) || 'Unknown error';
          const quotaInfo = classifyQuotaError({
            status: resultStatusRaw,
            message:
              resultErrorRaw ||
              (!explicitSuccessResult ? (finalResultText ?? undefined) : undefined),
            stderr: stderrBuf,
            code: resultErrorCode,
            data: resultErrorData,
            provider: 'antigravity',
            poolId: inferQuotaPoolForModel('antigravity', opts.model),
          });
          if (quotaInfo) {
            return reject(new QuotaExhaustedError(quotaInfo));
          }
          return reject(
            new Error(
              `Antigravity reviewer (${opts.model}) failed (exit=${code}): ${errDetail}`
            )
          );
        }

        const rawText = (finalResultText ?? streamedResponse).trim();

        if (!opts.jsonSchema) {
          return resolve({
            conversationId,
            rawText,
            parsed: rawText as unknown as T,
            durationSeconds,
            totalTokens,
          });
        }

        if (structuredOutput !== undefined && structuredOutput !== null) {
          return resolve({
            conversationId,
            rawText: JSON.stringify(structuredOutput),
            parsed: structuredOutput as T,
            durationSeconds,
            totalTokens,
          });
        }

        // Fallback extraction of last JSON object if structured_output field wasn't populated
        try {
          const lastBrace = rawText.lastIndexOf('}');
          const firstBrace = rawText.indexOf('{');
          const candidate =
            firstBrace >= 0 && lastBrace > firstBrace
              ? rawText.slice(firstBrace, lastBrace + 1)
              : rawText;
          const parsedObj = JSON.parse(candidate);
          return resolve({
            conversationId,
            rawText,
            parsed: parsedObj as T,
            durationSeconds,
            totalTokens,
          });
        } catch (err) {
          return reject(
            new Error(
              `Failed to parse structured JSON verdict from ${opts.model}: ${(err as Error).message}`
            )
          );
        }
      });
    });
  }
}
