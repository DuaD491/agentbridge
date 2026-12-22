import { spawn, ChildProcess } from 'node:child_process';
import { encodeAudioFrame } from './audioUtils.js';
import {
  VOICE_SAMPLE_RATE,
  VoiceErrorCode,
  VoiceLanguage,
  VoiceModelSize,
} from './types.js';

export class VoiceTranscribeError extends Error {
  public readonly code: VoiceErrorCode;
  public readonly guidance?: string;

  constructor(code: VoiceErrorCode, message: string, guidance?: string) {
    super(message);
    this.name = 'VoiceTranscribeError';
    this.code = code;
    this.guidance = guidance;
  }
}

export interface TranscribeResult {
  text: string;
  language: string | null;
  languageProbability: number | null;
  durationSeconds: number;
  noSpeech: boolean;
}

export interface TranscribeRequest {
  venvPython: string;
  helperScriptPath: string;
  modelDir: string;
  model: VoiceModelSize;
  language: VoiceLanguage;
  pcm: Buffer;
  timeoutMs?: number;
  onStage?: (stage: 'loading' | 'transcribing') => void;
}

function killChild(proc: ChildProcess | null): void {
  if (!proc || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const t = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 1500);
  t.unref?.();
}

export class LocalWhisperTranscriber {
  private activeProcess: ChildProcess | null = null;
  private cancelled = false;

  public cancel(): void {
    this.cancelled = true;
    killChild(this.activeProcess);
    this.activeProcess = null;
  }

  public isBusy(): boolean {
    return this.activeProcess !== null;
  }

  public async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    if (this.activeProcess) {
      throw new VoiceTranscribeError('BUSY', 'A transcription is already in progress.');
    }

    this.cancelled = false;

    const frame = encodeAudioFrame(
      {
        byteLength: req.pcm.length,
        sampleRate: VOICE_SAMPLE_RATE,
        language: req.language,
        model: req.model,
      },
      req.pcm
    );

    const args = [
      req.helperScriptPath,
      '--mode',
      'transcribe',
      '--model',
      req.model,
      '--model-dir',
      req.modelDir,
      '--language',
      req.language,
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HF_HUB_DISABLE_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
      TOKENIZERS_PARALLELISM: 'false',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
    };

    const timeoutMs = req.timeoutMs ?? 120000;

    return new Promise<TranscribeResult>((resolve, reject) => {
      const child = spawn(req.venvPython, args, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      this.activeProcess = child;

      let settled = false;
      let stdoutRem = '';
      let stderrBuf = '';
      let resultPayload: TranscribeResult | null = null;
      let helperErr: { code: VoiceErrorCode; message: string } | null = null;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.activeProcess === child) this.activeProcess = null;
        fn();
      };

      const timer = setTimeout(() => {
        killChild(child);
        finish(() =>
          reject(
            new VoiceTranscribeError(
              'TIMEOUT',
              'Local transcription timed out.',
              'Try a shorter dictation or select the faster `tiny` model in settings.'
            )
          )
        );
      }, timeoutMs);
      timer.unref?.();

      const processLine = (line: string) => {
        if (!line.trim()) return;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'stage' && (ev.stage === 'loading' || ev.stage === 'transcribing')) {
            req.onStage?.(ev.stage);
          } else if (ev.event === 'result' && ev.ok === true) {
            resultPayload = {
              text: typeof ev.text === 'string' ? ev.text : '',
              language: typeof ev.language === 'string' ? ev.language : null,
              languageProbability:
                typeof ev.languageProbability === 'number' ? ev.languageProbability : null,
              durationSeconds: typeof ev.durationSeconds === 'number' ? ev.durationSeconds : 0,
              noSpeech: Boolean(ev.noSpeech),
            };
          } else if (ev.event === 'error') {
            helperErr = {
              code: (ev.code as VoiceErrorCode) || 'TRANSCRIBE_FAILED',
              message: String(ev.message || 'Local transcription failed.'),
            };
          }
        } catch {
          // Ignore non-JSON noise from native libraries on stdout.
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutRem += chunk;
        const lines = stdoutRem.split(/\r?\n/);
        stdoutRem = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        // Keep stderr bounded and never expose raw audio/transcripts.
        if (stderrBuf.length < 4096) {
          stderrBuf += chunk.slice(0, 4096 - stderrBuf.length);
        }
      });

      child.on('error', (err) => {
        finish(() =>
          reject(
            new VoiceTranscribeError(
              'DEPENDENCY_MISSING',
              `Could not start local Whisper helper: ${err.message}`,
              'Run Voice Setup from the sidebar to repair the local runtime.'
            )
          )
        );
      });

      child.on('close', (code) => {
        if (stdoutRem.trim()) processLine(stdoutRem);
        if (this.cancelled) {
          finish(() => reject(new VoiceTranscribeError('CANCELLED', 'Dictation cancelled.')));
          return;
        }
        if (resultPayload) {
          const res = resultPayload;
          finish(() => resolve(res));
          return;
        }
        if (helperErr) {
          const err = helperErr as { code: VoiceErrorCode; message: string };
          finish(() =>
            reject(
              new VoiceTranscribeError(
                err.code,
                err.message,
                err.code === 'MODEL_MISSING' || err.code === 'DEPENDENCY_MISSING'
                  ? 'Run Voice Setup from the sidebar and retry.'
                  : undefined
              )
            )
          );
          return;
        }
        const tail = stderrBuf.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 200);
        finish(() =>
          reject(
            new VoiceTranscribeError(
              'TRANSCRIBE_FAILED',
              `Local Whisper exited unexpectedly (code ${code ?? 'unknown'}).${tail ? ` ${tail}` : ''}`,
              'Retry dictation or re-run Voice Setup.'
            )
          )
        );
      });

      // Write audio frame over stdin strictly in memory and close stdin.
      child.stdin?.on('error', () => {
        // Process may have exited early; close handler will report the error.
      });
      try {
        child.stdin?.end(frame);
      } catch (err) {
        killChild(child);
        finish(() =>
          reject(
            new VoiceTranscribeError(
              'TRANSCRIBE_FAILED',
              `Failed to send audio to local helper: ${err instanceof Error ? err.message : String(err)}`
            )
          )
        );
      }
    });
  }
}
