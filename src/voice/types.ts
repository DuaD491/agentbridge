export type VoiceLanguage = 'auto' | 'en' | 'de';
export type VoiceModelSize = 'tiny' | 'base' | 'small';

export type VoicePhase =
  | 'idle'
  | 'checking'
  | 'unavailable'
  | 'setup_required'
  | 'installing'
  | 'starting'
  | 'recording'
  | 'loading'
  | 'transcribing'
  | 'error';

export type VoiceCaptureBackendKind =
  | 'pulseaudio'
  | 'alsa'
  | 'ffmpeg_dshow'
  | 'ffmpeg_avfoundation'
  | 'none';

export type VoiceErrorCode =
  | 'WORKSPACE_UNTRUSTED'
  | 'REMOTE_NO_BRIDGE'
  | 'CAPTURE_UNAVAILABLE'
  | 'NO_MICROPHONE'
  | 'MICROPHONE_MUTED'
  | 'PYTHON_MISSING'
  | 'VENV_MISSING'
  | 'SETUP_REQUIRED'
  | 'DEPENDENCY_MISSING'
  | 'DOWNLOAD_FAILED'
  | 'DISK_FULL'
  | 'SETUP_FAILED'
  | 'MODEL_MISSING'
  | 'CAPTURE_FAILED'
  | 'NO_SPEECH'
  | 'TRANSCRIBE_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'BUSY'
  | 'STALE_SESSION'
  | 'INTERNAL_ERROR';

export interface VoiceConfig {
  language: VoiceLanguage;
  model: VoiceModelSize;
  maxDurationSeconds: number;
  source?: string;
}

export interface AudioSourceInfo {
  id: string;
  name: string;
  description: string;
  state: 'RUNNING' | 'IDLE' | 'SUSPENDED' | 'UNKNOWN';
  muted: boolean;
  isMonitor: boolean;
  format?: string;
}

export interface VoiceEnvironmentReport {
  platform: NodeJS.Platform;
  isWsl: boolean;
  isRemoteHost: boolean;
  remoteName: string | null;
  hasPulseServer: boolean;
  pulseServer: string | null;
  captureBackend: VoiceCaptureBackendKind;
  captureBinary: string | null;
  pactlBinary: string | null;
  pythonBinary: string | null;
  pythonVersion: string | null;
  hasVenvModule: boolean;
  sources: AudioSourceInfo[];
  selectedSource: AudioSourceInfo | null;
  available: boolean;
  reasonCode: VoiceErrorCode | null;
  reasonMessage: string | null;
  guidance: string | null;
}

export interface VoiceSetupStatus {
  installed: boolean;
  venvPython: string | null;
  venvDir: string;
  modelDir: string;
  installedModel: VoiceModelSize | null;
  requestedModel: VoiceModelSize;
  helperVersion: string | null;
  estimatedDownloadMb: number;
  storageDir: string;
}

export interface VoiceStateSnapshot {
  phase: VoicePhase;
  requestId: string | null;
  sessionId: string | null;
  language: VoiceLanguage;
  model: VoiceModelSize;
  maxDurationSeconds: number;
  elapsedMs: number;
  level: number; // Real RMS level in [0, 1] computed from captured PCM, 0 when not recording
  peak: number; // Real peak level in [0, 1] computed from captured PCM
  sourceName: string | null;
  backendLabel: string | null;
  setup: {
    installed: boolean;
    storageDir: string;
    estimatedDownloadMb: number;
    stage: string | null;
    progressMessage: string | null;
  };
  availability: {
    available: boolean;
    isWsl: boolean;
    isRemoteHost: boolean;
    remoteName: string | null;
    guidance: string | null;
  };
  error: {
    code: VoiceErrorCode;
    message: string;
    guidance?: string;
    retryable: boolean;
    canSetup?: boolean;
  } | null;
  statusMessage: string | null;
}

export interface VoiceTranscriptEvent {
  requestId: string;
  sessionId: string;
  text: string;
  language: string | null;
  languageProbability: number | null;
  durationSeconds: number;
  noSpeech: boolean;
}

export interface VoiceMeterEvent {
  requestId: string;
  sessionId: string;
  level: number;
  peak: number;
  elapsedMs: number;
}

export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_CHANNELS = 1;
export const VOICE_BYTES_PER_SAMPLE = 2; // s16le
export const VOICE_BYTES_PER_SECOND = VOICE_SAMPLE_RATE * VOICE_CHANNELS * VOICE_BYTES_PER_SAMPLE;
export const VOICE_DEFAULT_MODEL: VoiceModelSize = 'base';
export const VOICE_DEFAULT_LANGUAGE: VoiceLanguage = 'auto';
export const VOICE_DEFAULT_MAX_DURATION_SEC = 180;
export const VOICE_MIN_MAX_DURATION_SEC = 15;
export const VOICE_MAX_DURATION_SEC_LIMIT = 300;
export const VOICE_HELPER_VERSION = '1.0.0';

export const MODEL_DOWNLOAD_ESTIMATE_MB: Record<VoiceModelSize, number> = {
  tiny: 530, // ~455 MB isolated Python venv + ~75 MB tiny weights on disk
  base: 600, // ~457 MB isolated Python venv + ~142 MB base weights on disk
  small: 940, // ~457 MB isolated Python venv + ~485 MB small weights on disk
};

export function normalizeVoiceLanguage(raw: unknown): VoiceLanguage {
  if (typeof raw !== 'string') return VOICE_DEFAULT_LANGUAGE;
  const v = raw.trim().toLowerCase();
  if (v === 'en' || v === 'de' || v === 'auto') return v;
  return VOICE_DEFAULT_LANGUAGE;
}

export function normalizeVoiceModel(raw: unknown): VoiceModelSize {
  if (typeof raw !== 'string') return VOICE_DEFAULT_MODEL;
  const v = raw.trim().toLowerCase();
  if (v === 'tiny' || v === 'base' || v === 'small') return v;
  return VOICE_DEFAULT_MODEL;
}

export function normalizeVoiceMaxDuration(raw: unknown): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(num)) return VOICE_DEFAULT_MAX_DURATION_SEC;
  return Math.max(
    VOICE_MIN_MAX_DURATION_SEC,
    Math.min(VOICE_MAX_DURATION_SEC_LIMIT, Math.round(num))
  );
}
