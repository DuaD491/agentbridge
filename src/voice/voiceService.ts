import { EventEmitter } from 'node:events';
import { isEffectivelySilent } from './audioUtils.js';
import {
  AudioCaptureSession,
  startAudioCapture as defaultStartAudioCapture,
  StartCaptureOptions,
} from './captureBackend.js';
import {
  getBackendLabel,
  probeVoiceEnvironment as defaultProbeEnvironment,
  ProbeEnvironmentOptions,
} from './environment.js';
import { VoiceSetupError, VoiceSetupManager } from './setupManager.js';
import { LocalWhisperTranscriber, VoiceTranscribeError } from './transcriber.js';
import {
  MODEL_DOWNLOAD_ESTIMATE_MB,
  VOICE_DEFAULT_LANGUAGE,
  VOICE_DEFAULT_MAX_DURATION_SEC,
  VOICE_DEFAULT_MODEL,
  VoiceConfig,
  VoiceEnvironmentReport,
  VoiceErrorCode,
  VoiceMeterEvent,
  VoicePhase,
  VoiceSetupStatus,
  VoiceStateSnapshot,
  VoiceTranscriptEvent,
} from './types.js';

export interface VoiceServiceDependencies {
  globalStoragePath: string;
  extensionPath: string;
  getConfig: () => VoiceConfig;
  getActiveSessionId: () => string;
  getExcludedRoots: () => string[];
  getRemoteName: () => string | null;
  isWorkspaceTrusted: () => boolean;
  confirmSetupDownload?: (info: {
    model: string;
    estimatedDownloadMb: number;
    storageDir: string;
  }) => Promise<boolean>;
  probeEnvironment?: (opts: ProbeEnvironmentOptions) => Promise<VoiceEnvironmentReport>;
  startCapture?: (opts: StartCaptureOptions) => AudioCaptureSession;
  setupManager?: VoiceSetupManager;
  transcriber?: LocalWhisperTranscriber;
}

export class VoiceService extends EventEmitter {
  private readonly deps: VoiceServiceDependencies;
  private readonly probeEnv: (opts: ProbeEnvironmentOptions) => Promise<VoiceEnvironmentReport>;
  private readonly startCaptureFn: (opts: StartCaptureOptions) => AudioCaptureSession;
  private readonly setupManager: VoiceSetupManager;
  private readonly transcriber: LocalWhisperTranscriber;

  private phase: VoicePhase = 'idle';
  private requestSeq = 0;
  private activeRequestId: string | null = null;
  private activeSessionId: string | null = null;
  private captureSession: AudioCaptureSession | null = null;
  private lastEnv: VoiceEnvironmentReport | null = null;
  private lastSetupStatus: VoiceSetupStatus | null = null;
  private startedAtMs = 0;
  private elapsedMs = 0;
  private level = 0;
  private peak = 0;
  private elapsedTimer: NodeJS.Timeout | null = null;
  private setupStage: string | null = null;
  private setupProgressMessage: string | null = null;
  private statusMessage: string | null = null;
  private errorState: VoiceStateSnapshot['error'] = null;
  private disposed = false;

  constructor(deps: VoiceServiceDependencies) {
    super();
    this.deps = deps;
    this.probeEnv = deps.probeEnvironment ?? defaultProbeEnvironment;
    this.startCaptureFn = deps.startCapture ?? defaultStartAudioCapture;
    this.setupManager =
      deps.setupManager ?? new VoiceSetupManager(deps.globalStoragePath, deps.extensionPath);
    this.transcriber = deps.transcriber ?? new LocalWhisperTranscriber();
  }

  public getSnapshot(): VoiceStateSnapshot {
    const cfg = this.safeConfig();
    const paths = this.setupManager.getPaths();
    const setupInstalled = this.lastSetupStatus
      ? this.lastSetupStatus.installed && this.lastSetupStatus.requestedModel === cfg.model
      : this.setupManager.getStatus(cfg.model).installed;

    return {
      phase: this.phase,
      requestId: this.activeRequestId,
      sessionId: this.activeSessionId,
      language: cfg.language,
      model: cfg.model,
      maxDurationSeconds: cfg.maxDurationSeconds,
      elapsedMs: this.elapsedMs,
      level: this.phase === 'recording' ? this.level : 0,
      peak: this.phase === 'recording' ? this.peak : 0,
      sourceName: this.lastEnv?.selectedSource?.description || this.lastEnv?.selectedSource?.name || null,
      backendLabel: this.lastEnv ? getBackendLabel(this.lastEnv.captureBackend, this.lastEnv.isWsl) : null,
      setup: {
        installed: setupInstalled,
        storageDir: paths.storageDir,
        estimatedDownloadMb: MODEL_DOWNLOAD_ESTIMATE_MB[cfg.model],
        stage: this.setupStage,
        progressMessage: this.setupProgressMessage,
      },
      availability: {
        available: this.lastEnv ? this.lastEnv.available : true,
        isWsl: this.lastEnv?.isWsl ?? false,
        isRemoteHost: this.lastEnv?.isRemoteHost ?? false,
        remoteName: this.lastEnv?.remoteName ?? this.deps.getRemoteName(),
        guidance: this.lastEnv?.guidance ?? null,
      },
      error: this.errorState,
      statusMessage: this.statusMessage,
    };
  }

  private safeConfig(): VoiceConfig {
    try {
      return this.deps.getConfig();
    } catch {
      return {
        language: VOICE_DEFAULT_LANGUAGE,
        model: VOICE_DEFAULT_MODEL,
        maxDurationSeconds: VOICE_DEFAULT_MAX_DURATION_SEC,
      };
    }
  }

  private emitState(): void {
    if (this.disposed) return;
    this.emit('stateChanged', this.getSnapshot());
  }

  private emitMeter(requestId: string, sessionId: string): void {
    if (this.disposed) return;
    const ev: VoiceMeterEvent = {
      requestId,
      sessionId,
      level: this.level,
      peak: this.peak,
      elapsedMs: this.elapsedMs,
    };
    this.emit('meter', ev);
  }

  private startElapsedTimer(requestId: string, sessionId: string): void {
    this.stopElapsedTimer();
    this.elapsedTimer = setInterval(() => {
      if (
        this.disposed ||
        this.phase !== 'recording' ||
        this.activeRequestId !== requestId ||
        this.activeSessionId !== sessionId
      ) {
        this.stopElapsedTimer();
        return;
      }
      this.elapsedMs = Math.max(0, Date.now() - this.startedAtMs);
      this.emitMeter(requestId, sessionId);
    }, 250);
    this.elapsedTimer.unref?.();
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  private resetTransientState(): void {
    this.stopElapsedTimer();
    this.activeRequestId = null;
    this.activeSessionId = null;
    this.startedAtMs = 0;
    this.elapsedMs = 0;
    this.level = 0;
    this.peak = 0;
    this.setupStage = null;
    this.setupProgressMessage = null;
  }

  private setError(
    code: VoiceErrorCode,
    message: string,
    opts: { guidance?: string; retryable?: boolean; canSetup?: boolean } = {}
  ): void {
    this.stopElapsedTimer();
    this.level = 0;
    this.peak = 0;
    this.phase = code === 'REMOTE_NO_BRIDGE' || code === 'CAPTURE_UNAVAILABLE' ? 'unavailable' : 'error';
    this.statusMessage = null;
    this.errorState = {
      code,
      message,
      guidance: opts.guidance,
      retryable: opts.retryable ?? true,
      canSetup: opts.canSetup ?? false,
    };
    this.emitState();
  }

  public isBusy(): boolean {
    return (
      this.phase === 'checking' ||
      this.phase === 'installing' ||
      this.phase === 'starting' ||
      this.phase === 'recording' ||
      this.phase === 'loading' ||
      this.phase === 'transcribing'
    );
  }

  /**
   * Checks environment availability and setup status without starting the microphone.
   */
  public async refreshStatus(): Promise<VoiceStateSnapshot> {
    if (this.disposed) return this.getSnapshot();
    const cfg = this.safeConfig();
    const env = await this.probeEnv({
      excludedRoots: this.deps.getExcludedRoots(),
      remoteName: this.deps.getRemoteName(),
      configuredSource: cfg.source,
    });
    this.lastEnv = env;
    this.lastSetupStatus = this.setupManager.getStatus(cfg.model);

    // Do not interrupt an active recording, transcription, or install.
    if (!this.isBusy()) {
      if (!env.available) {
        this.errorState = env.reasonCode
          ? {
              code: env.reasonCode,
              message: env.reasonMessage || 'Local voice capture is unavailable.',
              guidance: env.guidance || undefined,
              retryable: true,
              canSetup: false,
            }
          : null;
        this.phase = 'unavailable';
      } else if (!this.lastSetupStatus.installed) {
        if (this.phase === 'unavailable' || this.phase === 'setup_required') {
          this.phase = 'setup_required';
        }
      } else if (this.phase === 'unavailable' || this.phase === 'setup_required') {
        this.phase = 'idle';
        this.errorState = null;
      }
      this.emitState();
    }
    return this.getSnapshot();
  }

  /**
   * Toggles dictation: starts if idle, stops and transcribes if recording.
   */
  public async toggleDictation(sessionIdOverride?: string): Promise<void> {
    if (this.disposed) return;
    if (this.phase === 'recording') {
      await this.stopDictation();
      return;
    }
    if (this.phase === 'starting' || this.phase === 'loading' || this.phase === 'transcribing') {
      // Ignore accidental double-toggles during transitional states.
      return;
    }
    if (this.phase === 'installing' || this.phase === 'checking') {
      return;
    }
    await this.startDictation(sessionIdOverride);
  }

  /**
   * Starts recording strictly on explicit user action for the active session.
   */
  public async startDictation(sessionIdOverride?: string): Promise<void> {
    if (this.disposed) return;

    // Prevent overlapping captures or setup.
    if (this.isBusy() || this.captureSession?.isActive() || this.transcriber.isBusy() || this.setupManager.isInstalling()) {
      return;
    }

    if (!this.deps.isWorkspaceTrusted()) {
      this.setError(
        'WORKSPACE_UNTRUSTED',
        'Workspace Trust is required before starting local voice dictation.',
        {
          guidance: 'Trust this workspace in VS Code, or continue using typed chat.',
          retryable: true,
        }
      );
      return;
    }

    const sessionId = sessionIdOverride ?? this.deps.getActiveSessionId();
    const requestId = `voice-${++this.requestSeq}`;
    const cfg = this.safeConfig();

    this.errorState = null;
    this.statusMessage = 'Checking microphone and local Whisper runtime...';
    this.phase = 'checking';
    this.activeRequestId = requestId;
    this.activeSessionId = sessionId;
    this.emitState();

    let env: VoiceEnvironmentReport;
    try {
      env = await this.probeEnv({
        excludedRoots: this.deps.getExcludedRoots(),
        remoteName: this.deps.getRemoteName(),
        configuredSource: cfg.source,
      });
    } catch (err) {
      if (this.activeRequestId !== requestId) return;
      this.resetTransientState();
      this.setError(
        'CAPTURE_UNAVAILABLE',
        `Could not check audio environment: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true }
      );
      return;
    }

    // Abort if cancelled, hidden, disposed, or session changed during async check.
    if (this.disposed || this.activeRequestId !== requestId || this.deps.getActiveSessionId() !== sessionId) {
      return;
    }

    this.lastEnv = env;
    if (!env.available || !env.captureBinary || !env.selectedSource || env.captureBackend === 'none') {
      this.resetTransientState();
      this.setError(
        env.reasonCode || 'CAPTURE_UNAVAILABLE',
        env.reasonMessage || 'No supported local microphone capture backend is available.',
        { guidance: env.guidance || undefined, retryable: true }
      );
      return;
    }

    const setupStatus = this.setupManager.getStatus(cfg.model);
    this.lastSetupStatus = setupStatus;
    if (!setupStatus.installed || !setupStatus.venvPython) {
      this.resetTransientState();
      this.phase = 'setup_required';
      this.statusMessage = null;
      this.errorState = null;
      this.emitState();
      return;
    }

    if (env.selectedSource.muted) {
      this.resetTransientState();
      this.setError(
        'MICROPHONE_MUTED',
        `Microphone "${env.selectedSource.description || env.selectedSource.name}" is muted.`,
        {
          guidance: env.isWsl
            ? 'Unmute your microphone in Windows Sound Settings and retry.'
            : 'Unmute your microphone in system sound settings and retry.',
          retryable: true,
        }
      );
      return;
    }

    this.phase = 'starting';
    this.statusMessage = 'Opening microphone...';
    this.emitState();

    try {
      const cap = this.startCaptureFn({
        binary: env.captureBinary,
        backend: env.captureBackend,
        sourceName: env.selectedSource.name,
        maxDurationSeconds: cfg.maxDurationSeconds,
        callbacks: {
          onLevel: (stats, elapsedMs) => {
            if (this.activeRequestId !== requestId || this.phase !== 'recording') return;
            this.level = stats.meter;
            this.peak = stats.peak;
            this.elapsedMs = elapsedMs;
            this.emitMeter(requestId, sessionId);
          },
          onLimitReached: () => {
            if (this.activeRequestId !== requestId || this.phase !== 'recording') return;
            void this.stopDictation(true);
          },
          onError: (err) => {
            if (this.activeRequestId !== requestId) return;
            this.captureSession?.cancel();
            this.captureSession = null;
            this.resetTransientState();
            this.setError('CAPTURE_FAILED', err.message, {
              guidance: env.isWsl
                ? 'Verify WSLg audio is running (`pactl list short sources`) and retry.'
                : 'Check your microphone connection and retry.',
              retryable: true,
            });
          },
        },
      });

      // Double-check ownership immediately after spawning.
      if (this.disposed || this.activeRequestId !== requestId || this.deps.getActiveSessionId() !== sessionId) {
        cap.cancel();
        return;
      }

      this.captureSession = cap;
      this.startedAtMs = Date.now();
      this.elapsedMs = 0;
      this.level = 0;
      this.peak = 0;
      this.phase = 'recording';
      this.statusMessage = 'Recording locally... Click Stop or press Escape to cancel.';
      this.startElapsedTimer(requestId, sessionId);
      this.emitState();
    } catch (err) {
      this.resetTransientState();
      this.setError(
        'CAPTURE_FAILED',
        `Failed to start microphone capture: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true }
      );
    }
  }

  /**
   * Stops active capture, releases the microphone promptly, and transcribes locally.
   */
  public async stopDictation(reachedLimit = false): Promise<void> {
    if (this.disposed) return;
    if (this.phase !== 'recording' || !this.captureSession || !this.activeRequestId || !this.activeSessionId) {
      return;
    }

    const requestId = this.activeRequestId;
    const sessionId = this.activeSessionId;
    const cap = this.captureSession;
    this.captureSession = null;
    this.stopElapsedTimer();
    this.level = 0;
    this.peak = 0;

    this.phase = 'loading';
    this.statusMessage = reachedLimit
      ? 'Max duration reached — loading local Whisper...'
      : 'Stopping microphone and loading local Whisper...';
    this.emitState();

    const captured = await cap.stop();

    // Check if cancelled, hidden, disposed, or session changed while stopping.
    if (this.disposed || this.activeRequestId !== requestId || this.deps.getActiveSessionId() !== sessionId) {
      return;
    }

    const cfg = this.safeConfig();
    if (captured.pcm.length === 0 || isEffectivelySilent(captured.pcm)) {
      const muted = Boolean(this.lastEnv?.selectedSource?.muted);
      this.resetTransientState();
      this.setError(
        muted ? 'MICROPHONE_MUTED' : 'NO_SPEECH',
        muted
          ? 'Input appears muted — no audio signal received.'
          : 'No speech detected — check that your microphone is unmuted and close enough.',
        {
          guidance: this.lastEnv?.isWsl
            ? 'Check Windows Microphone privacy & input level, then retry.'
            : 'Check your microphone input level and retry.',
          retryable: true,
        }
      );
      return;
    }

    const setupStatus = this.setupManager.getStatus(cfg.model);
    if (!setupStatus.installed || !setupStatus.venvPython) {
      this.resetTransientState();
      this.phase = 'setup_required';
      this.statusMessage = null;
      this.emitState();
      return;
    }

    const paths = this.setupManager.getPaths();
    try {
      const result = await this.transcriber.transcribe({
        venvPython: setupStatus.venvPython,
        helperScriptPath: paths.helperScriptPath,
        modelDir: paths.modelDir,
        model: cfg.model,
        language: cfg.language,
        pcm: captured.pcm,
        onStage: (stage) => {
          if (this.disposed || this.activeRequestId !== requestId) return;
          this.phase = stage;
          this.statusMessage =
            stage === 'loading'
              ? `Loading local Whisper (${cfg.model})...`
              : `Transcribing locally (${cfg.language === 'auto' ? 'auto-detect' : cfg.language})...`;
          this.emitState();
        },
      });

      // Discard stale or cross-session transcripts strictly.
      if (this.disposed || this.activeRequestId !== requestId || this.deps.getActiveSessionId() !== sessionId) {
        return;
      }

      this.resetTransientState();
      if (result.noSpeech || !result.text.trim()) {
        this.setError('NO_SPEECH', 'No speech detected in recording.', {
          guidance: 'Speak clearly and check that your microphone is not muted.',
          retryable: true,
        });
        return;
      }

      this.phase = 'idle';
      this.errorState = null;
      this.statusMessage = null;
      this.emitState();

      const event: VoiceTranscriptEvent = {
        requestId,
        sessionId,
        text: result.text.trim(),
        language: result.language,
        languageProbability: result.languageProbability,
        durationSeconds: result.durationSeconds,
        noSpeech: false,
      };
      this.emit('transcript', event);
    } catch (err) {
      if (this.disposed || this.activeRequestId !== requestId) return;
      this.resetTransientState();
      if (err instanceof VoiceTranscribeError) {
        if (err.code === 'CANCELLED') {
          this.phase = 'idle';
          this.errorState = null;
          this.statusMessage = null;
          this.emitState();
          return;
        }
        this.setError(err.code, err.message, {
          guidance: err.guidance,
          retryable: true,
          canSetup: err.code === 'MODEL_MISSING' || err.code === 'DEPENDENCY_MISSING',
        });
        return;
      }
      this.setError(
        'TRANSCRIBE_FAILED',
        `Local transcription failed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true }
      );
    }
  }

  /**
   * Starts isolated one-time runtime/model setup after explicit user confirmation.
   */
  public async startSetup(opts: { confirmed?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (this.isBusy() || this.setupManager.isInstalling()) return;

    if (!this.deps.isWorkspaceTrusted()) {
      this.setError(
        'WORKSPACE_UNTRUSTED',
        'Workspace Trust is required before setting up local voice dictation.',
        { guidance: 'Trust this workspace in VS Code and retry.', retryable: true }
      );
      return;
    }

    const cfg = this.safeConfig();
    const paths = this.setupManager.getPaths();

    // Always require explicit confirmation before downloading packages/models.
    let confirmed = Boolean(opts.confirmed);
    if (this.deps.confirmSetupDownload) {
      confirmed = await this.deps.confirmSetupDownload({
        model: cfg.model,
        estimatedDownloadMb: MODEL_DOWNLOAD_ESTIMATE_MB[cfg.model],
        storageDir: paths.storageDir,
      });
    }
    if (!confirmed || this.disposed) {
      return;
    }

    this.phase = 'checking';
    this.errorState = null;
    this.statusMessage = 'Checking Python and audio environment...';
    this.emitState();

    const env = await this.probeEnv({
      excludedRoots: this.deps.getExcludedRoots(),
      remoteName: this.deps.getRemoteName(),
      configuredSource: cfg.source,
    });
    if (this.disposed || this.phase !== 'checking') {
      return;
    }
    this.lastEnv = env;

    if (!env.available) {
      this.setError(
        env.reasonCode || 'CAPTURE_UNAVAILABLE',
        env.reasonMessage || 'No local audio capture backend available.',
        { guidance: env.guidance || undefined, retryable: true }
      );
      return;
    }
    if (!env.pythonBinary) {
      this.setError(
        'PYTHON_MISSING',
        'Python 3 was not found on this system.',
        {
          guidance: env.isWsl
            ? 'Install Python and venv in WSL (`sudo apt update && sudo apt install -y python3 python3-venv`), then retry.'
            : 'Install Python 3.10+ with venv support and retry.',
          retryable: true,
        }
      );
      return;
    }
    if (!env.hasVenvModule) {
      this.setError(
        'VENV_MISSING',
        'Python venv module is missing.',
        {
          guidance: env.isWsl
            ? 'Install python3-venv in WSL (`sudo apt update && sudo apt install -y python3-venv`), then retry.'
            : 'Install Python venv support and retry.',
          retryable: true,
        }
      );
      return;
    }

    this.phase = 'installing';
    this.setupStage = 'venv';
    this.setupProgressMessage = 'Preparing isolated Python environment...';
    this.statusMessage = this.setupProgressMessage;
    this.emitState();

    try {
      const status = await this.setupManager.install({
        pythonBinary: env.pythonBinary,
        hasVenvModule: env.hasVenvModule,
        model: cfg.model,
        onProgress: (ev) => {
          if (this.disposed || this.phase !== 'installing') return;
          this.setupStage = ev.stage;
          this.setupProgressMessage = ev.message;
          this.statusMessage = ev.message;
          this.emitState();
        },
      });
      this.lastSetupStatus = status;
      this.resetTransientState();
      this.phase = 'idle';
      this.errorState = null;
      this.statusMessage = `Local Whisper (${cfg.model}) is ready.`;
      this.emitState();
    } catch (err) {
      this.resetTransientState();
      if (err instanceof VoiceSetupError) {
        if (err.code === 'CANCELLED') {
          this.phase = 'setup_required';
          this.errorState = null;
          this.statusMessage = null;
          this.emitState();
          return;
        }
        this.setError(err.code, err.message, {
          guidance: err.guidance,
          retryable: true,
          canSetup: true,
        });
        return;
      }
      this.setError(
        'SETUP_FAILED',
        `Voice setup failed: ${err instanceof Error ? err.message : String(err)}`,
        { retryable: true, canSetup: true }
      );
    }
  }

  /**
   * Cancels any active recording, transcription, or setup immediately and releases hardware.
   */
  public cancel(reason = 'cancelled'): void {
    const hadCapture = Boolean(this.captureSession);
    const wasInstalling = this.phase === 'installing';
    const wasActive = this.isBusy() || hadCapture || this.transcriber.isBusy() || this.setupManager.isInstalling();

    if (this.captureSession) {
      this.captureSession.cancel();
      this.captureSession = null;
    }
    this.transcriber.cancel();
    if (wasInstalling || this.setupManager.isInstalling()) {
      this.setupManager.cancel();
    }

    if (!wasActive) {
      return;
    }

    this.resetTransientState();
    this.errorState = null;
    this.statusMessage = null;
    const cfg = this.safeConfig();
    this.phase = wasInstalling && !this.setupManager.getStatus(cfg.model).installed ? 'setup_required' : 'idle';
    if (!this.disposed) {
      this.emit('cancelled', { reason });
      this.emitState();
    }
  }

  public dismissError(): void {
    if (this.isBusy()) return;
    this.errorState = null;
    this.statusMessage = null;
    const cfg = this.safeConfig();
    const setupInstalled = this.setupManager.getStatus(cfg.model).installed;
    if (this.lastEnv && !this.lastEnv.available) {
      this.phase = 'unavailable';
    } else if (!setupInstalled) {
      this.phase = 'setup_required';
    } else {
      this.phase = 'idle';
    }
    this.emitState();
  }

  public handleSessionChange(newSessionId: string): void {
    if (this.activeSessionId && this.activeSessionId !== newSessionId) {
      this.cancel('session_changed');
    }
  }

  public handleWebviewHidden(): void {
    if (
      this.phase === 'checking' ||
      this.phase === 'starting' ||
      this.phase === 'recording' ||
      this.phase === 'loading' ||
      this.phase === 'transcribing'
    ) {
      this.cancel('webview_hidden');
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.cancel('disposed');
    this.disposed = true;
    this.removeAllListeners();
  }
}
