import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  MODEL_DOWNLOAD_ESTIMATE_MB,
  VOICE_HELPER_VERSION,
  VoiceErrorCode,
  VoiceModelSize,
  VoiceSetupStatus,
} from './types.js';

export interface VoiceSetupManifest {
  helperVersion: string;
  installedModel: VoiceModelSize;
  installedAtIso: string;
  requirementsHash?: string;
}

export interface SetupProgressEvent {
  stage: 'venv' | 'packages' | 'model' | 'verifying';
  message: string;
}

export class VoiceSetupError extends Error {
  public readonly code: VoiceErrorCode;
  public readonly guidance?: string;

  constructor(code: VoiceErrorCode, message: string, guidance?: string) {
    super(message);
    this.name = 'VoiceSetupError';
    this.code = code;
    this.guidance = guidance;
  }
}

export function getVenvPythonPath(venvDir: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
}

export function resolveVoicePaths(globalStoragePath: string, extensionPath: string): {
  storageDir: string;
  venvDir: string;
  modelDir: string;
  manifestPath: string;
  helperScriptPath: string;
  requirementsPath: string;
} {
  const storageDir = path.join(globalStoragePath, 'voice');
  const helperDir = path.join(extensionPath, 'resources', 'voice');
  return {
    storageDir,
    venvDir: path.join(storageDir, 'venv'),
    modelDir: path.join(storageDir, 'models'),
    manifestPath: path.join(storageDir, 'setup-manifest.json'),
    helperScriptPath: path.join(helperDir, 'transcribe_helper.py'),
    requirementsPath: path.join(helperDir, 'requirements.txt'),
  };
}

function readManifest(manifestPath: string): VoiceSetupManifest | null {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.helperVersion === 'string' &&
      (parsed.installedModel === 'tiny' ||
        parsed.installedModel === 'base' ||
        parsed.installedModel === 'small')
    ) {
      return parsed as VoiceSetupManifest;
    }
    return null;
  } catch {
    return null;
  }
}

function writeManifest(manifestPath: string, manifest: VoiceSetupManifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

function killChildProcess(proc: ChildProcess | null): void {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 2000);
  timer.unref?.();
}

export class VoiceSetupManager {
  private readonly globalStoragePath: string;
  private readonly extensionPath: string;
  private activeProcess: ChildProcess | null = null;
  private installing = false;
  private cancelled = false;

  constructor(globalStoragePath: string, extensionPath: string) {
    this.globalStoragePath = globalStoragePath;
    this.extensionPath = extensionPath;
  }

  public getPaths() {
    return resolveVoicePaths(this.globalStoragePath, this.extensionPath);
  }

  public isInstalling(): boolean {
    return this.installing;
  }

  public getStatus(requestedModel: VoiceModelSize): VoiceSetupStatus {
    const paths = this.getPaths();
    const venvPython = getVenvPythonPath(paths.venvDir);
    const hasVenvPython = fs.existsSync(venvPython);
    const manifest = readManifest(paths.manifestPath);
    const helperExists = fs.existsSync(paths.helperScriptPath);
    const installed = Boolean(
      hasVenvPython &&
        helperExists &&
        manifest &&
        manifest.installedModel === requestedModel &&
        manifest.helperVersion === VOICE_HELPER_VERSION
    );

    return {
      installed,
      venvPython: hasVenvPython ? venvPython : null,
      venvDir: paths.venvDir,
      modelDir: paths.modelDir,
      installedModel: manifest?.installedModel ?? null,
      requestedModel,
      helperVersion: manifest?.helperVersion ?? null,
      estimatedDownloadMb: MODEL_DOWNLOAD_ESTIMATE_MB[requestedModel],
      storageDir: paths.storageDir,
    };
  }

  public cancel(): void {
    this.cancelled = true;
    killChildProcess(this.activeProcess);
    this.activeProcess = null;
  }

  private runCommand(
    binary: string,
    args: string[],
    opts: {
      env?: NodeJS.ProcessEnv;
      onStdoutLine?: (line: string) => void;
      onStderrLine?: (line: string) => void;
      timeoutMs?: number;
    } = {}
  ): Promise<{ exitCode: number; stderr: string }> {
    if (this.cancelled) {
      throw new VoiceSetupError('CANCELLED', 'Voice setup was cancelled.');
    }

    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: opts.env ?? process.env,
      });
      this.activeProcess = child;

      let stderrBuf = '';
      let stdoutRem = '';
      let stderrRem = '';
      let timedOut = false;

      const timer = opts.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            killChildProcess(child);
          }, opts.timeoutMs)
        : null;

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutRem += chunk;
        const lines = stdoutRem.split(/\r?\n/);
        stdoutRem = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) opts.onStdoutLine?.(line);
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        // Keep stderr bounded so memory stays predictable.
        if (stderrBuf.length < 16384) {
          stderrBuf += chunk.slice(0, 16384 - stderrBuf.length);
        }
        stderrRem += chunk;
        const lines = stderrRem.split(/\r?\n/);
        stderrRem = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) opts.onStderrLine?.(line);
        }
      });

      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        if (this.activeProcess === child) this.activeProcess = null;
        reject(err);
      });

      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (this.activeProcess === child) this.activeProcess = null;
        if (stdoutRem.trim()) opts.onStdoutLine?.(stdoutRem);
        if (stderrRem.trim()) opts.onStderrLine?.(stderrRem);
        if (this.cancelled) {
          reject(new VoiceSetupError('CANCELLED', 'Voice setup was cancelled.'));
          return;
        }
        if (timedOut) {
          reject(
            new VoiceSetupError(
              'TIMEOUT',
              'Voice setup timed out.',
              'Check your internet connection and retry Setup.'
            )
          );
          return;
        }
        resolve({ exitCode: code ?? 1, stderr: stderrBuf });
      });
    });
  }

  public async install(params: {
    pythonBinary: string;
    hasVenvModule: boolean;
    model: VoiceModelSize;
    onProgress?: (ev: SetupProgressEvent) => void;
  }): Promise<VoiceSetupStatus> {
    if (this.installing) {
      throw new VoiceSetupError('BUSY', 'Voice setup is already running.');
    }
    if (!params.pythonBinary) {
      throw new VoiceSetupError(
        'PYTHON_MISSING',
        'Python 3 was not found on this system.',
        'Install Python 3.10+ (e.g. `sudo apt install python3 python3-venv` on WSL/Linux) and retry.'
      );
    }
    if (!params.hasVenvModule) {
      throw new VoiceSetupError(
        'VENV_MISSING',
        'Python venv module is missing.',
        'Install python3-venv (e.g. `sudo apt install python3-venv` on WSL/Linux) and retry.'
      );
    }

    const paths = this.getPaths();
    if (!fs.existsSync(paths.helperScriptPath) || !fs.existsSync(paths.requirementsPath)) {
      throw new VoiceSetupError(
        'SETUP_FAILED',
        'Packaged voice helper files are missing from the extension installation.'
      );
    }

    this.installing = true;
    this.cancelled = false;

    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
      PIP_NO_INPUT: '1',
      HF_HUB_DISABLE_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
    };

    try {
      fs.mkdirSync(paths.storageDir, { recursive: true });
      fs.mkdirSync(paths.modelDir, { recursive: true });

      const venvPython = getVenvPythonPath(paths.venvDir);
      if (!fs.existsSync(venvPython)) {
        params.onProgress?.({
          stage: 'venv',
          message: 'Creating isolated Python environment in extension storage...',
        });
        const venvRes = await this.runCommand(params.pythonBinary, ['-m', 'venv', paths.venvDir], {
          env: cleanEnv,
          timeoutMs: 120000,
        });
        if (venvRes.exitCode !== 0 || !fs.existsSync(venvPython)) {
          throw new VoiceSetupError(
            'VENV_MISSING',
            'Failed to create isolated Python environment.',
            'Ensure `python3-venv` is installed (`sudo apt install python3-venv`) and disk space is available.'
          );
        }
      }

      // Install pinned packages strictly inside the isolated venv.
      params.onProgress?.({
        stage: 'packages',
        message: 'Installing pinned faster-whisper packages (one-time download)...',
      });
      const pipRes = await this.runCommand(
        venvPython,
        [
          '-m',
          'pip',
          'install',
          '--no-cache-dir',
          '--disable-pip-version-check',
          '-r',
          paths.requirementsPath,
        ],
        {
          env: cleanEnv,
          timeoutMs: 600000,
          onStdoutLine: (line) => {
            if (/Downloading|Collecting|Installing collected packages/i.test(line)) {
              params.onProgress?.({
                stage: 'packages',
                message: line.trim().slice(0, 110),
              });
            }
          },
        }
      );

      if (pipRes.exitCode !== 0) {
        const lower = pipRes.stderr.toLowerCase();
        if (lower.includes('no space') || lower.includes('errno 28')) {
          throw new VoiceSetupError(
            'DISK_FULL',
            'Not enough disk space to install local voice packages.',
            'Free at least 1 GB of disk space and retry setup.'
          );
        }
        if (
          lower.includes('could not find a version') ||
          lower.includes('connection') ||
          lower.includes('temporary failure') ||
          lower.includes('ssl') ||
          lower.includes('network')
        ) {
          throw new VoiceSetupError(
            'DOWNLOAD_FAILED',
            'Could not download Python packages from PyPI.',
            'Check network/proxy access to pypi.org and click Retry Setup.'
          );
        }
        throw new VoiceSetupError(
          'SETUP_FAILED',
          `Package installation failed (exit ${pipRes.exitCode}).`,
          pipRes.stderr.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 200) ||
            'Verify Python 3.10–3.13 is available and retry setup.'
        );
      }

      // Download and verify the requested multilingual Whisper model into extension-owned cache.
      params.onProgress?.({
        stage: 'model',
        message: `Downloading multilingual Whisper '${params.model}' model...`,
      });
      let helperErr: { code: VoiceErrorCode; message: string } | null = null;
      const modelRes = await this.runCommand(
        venvPython,
        [
          paths.helperScriptPath,
          '--mode',
          'setup',
          '--model',
          params.model,
          '--model-dir',
          paths.modelDir,
        ],
        {
          env: cleanEnv,
          timeoutMs: 600000,
          onStdoutLine: (line) => {
            try {
              const ev = JSON.parse(line);
              if (ev.event === 'stage' && ev.stage === 'verifying') {
                params.onProgress?.({
                  stage: 'verifying',
                  message: `Verifying Whisper '${params.model}' on CPU int8...`,
                });
              } else if (ev.event === 'error') {
                helperErr = {
                  code: (ev.code as VoiceErrorCode) || 'SETUP_FAILED',
                  message: String(ev.message || 'Model setup failed.'),
                };
              }
            } catch {
              // ignore non-JSON progress lines
            }
          },
        }
      );

      if (modelRes.exitCode !== 0 || helperErr) {
        const errInfo = helperErr as { code: VoiceErrorCode; message: string } | null;
        const code = errInfo?.code || 'DOWNLOAD_FAILED';
        const message = errInfo?.message || `Model download failed (exit ${modelRes.exitCode}).`;
        throw new VoiceSetupError(
          code,
          message,
          code === 'DOWNLOAD_FAILED'
            ? 'Check network/proxy access to huggingface.co and click Retry Setup.'
            : 'Click Retry Setup or switch to a smaller model in Settings.'
        );
      }

      writeManifest(paths.manifestPath, {
        helperVersion: VOICE_HELPER_VERSION,
        installedModel: params.model,
        installedAtIso: new Date().toISOString(),
      });

      return this.getStatus(params.model);
    } finally {
      this.installing = false;
      this.activeProcess = null;
    }
  }
}
