import { spawn, ChildProcess } from 'node:child_process';
import { BoundedPcmBuffer, PcmLevelStats } from './audioUtils.js';
import {
  VOICE_CHANNELS,
  VOICE_SAMPLE_RATE,
  VoiceCaptureBackendKind,
} from './types.js';

export interface CaptureArgsOptions {
  backend: VoiceCaptureBackendKind;
  sourceName: string;
  sampleRate?: number;
  channels?: number;
}

/**
 * Builds safe argv arrays for supported local audio capture tools.
 * Never invokes a shell.
 */
export function buildCaptureArgs(opts: CaptureArgsOptions): string[] {
  const sampleRate = opts.sampleRate ?? VOICE_SAMPLE_RATE;
  const channels = opts.channels ?? VOICE_CHANNELS;

  switch (opts.backend) {
    case 'pulseaudio': {
      const args = [
        '--raw',
        '--format=s16le',
        `--rate=${sampleRate}`,
        `--channels=${channels}`,
        '--latency-msec=80',
      ];
      if (opts.sourceName) {
        args.push(`--device=${opts.sourceName}`);
      }
      return args;
    }
    case 'alsa': {
      const args = [
        '-q',
        '-t',
        'raw',
        '-f',
        'S16_LE',
        '-r',
        String(sampleRate),
        '-c',
        String(channels),
      ];
      if (opts.sourceName) {
        args.push('-D', opts.sourceName);
      }
      return args;
    }
    case 'ffmpeg_dshow': {
      return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'dshow',
        '-i',
        `audio=${opts.sourceName}`,
        '-ac',
        String(channels),
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        '-acodec',
        'pcm_s16le',
        'pipe:1',
      ];
    }
    case 'ffmpeg_avfoundation': {
      return [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'avfoundation',
        '-i',
        opts.sourceName || ':0',
        '-ac',
        String(channels),
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        '-acodec',
        'pcm_s16le',
        'pipe:1',
      ];
    }
    default:
      throw new Error(`Unsupported audio capture backend: ${opts.backend}`);
  }
}

export interface AudioCaptureCallbacks {
  onLevel: (stats: PcmLevelStats, elapsedMs: number) => void;
  onLimitReached: () => void;
  onError: (err: Error) => void;
}

export interface AudioCaptureSession {
  stop: () => Promise<{ pcm: Buffer; durationMs: number; truncated: boolean; maxRms: number }>;
  cancel: () => void;
  isActive: () => boolean;
}

export interface StartCaptureOptions {
  binary: string;
  backend: VoiceCaptureBackendKind;
  sourceName: string;
  maxDurationSeconds: number;
  env?: NodeJS.ProcessEnv;
  callbacks: AudioCaptureCallbacks;
}

function forceKillTimer(proc: ChildProcess, delayMs = 1500): NodeJS.Timeout {
  const t = setTimeout(() => {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, delayMs);
  t.unref?.();
  return t;
}

export function startAudioCapture(opts: StartCaptureOptions): AudioCaptureSession {
  const args = buildCaptureArgs({
    backend: opts.backend,
    sourceName: opts.sourceName,
  });

  const buffer = new BoundedPcmBuffer(opts.maxDurationSeconds);
  const startedAt = Date.now();
  let lastLevelEmit = 0;
  let active = true;
  let stopping = false;
  let cancelled = false;
  let limitNotified = false;
  let stderrSummary = '';
  let exitPromise: Promise<void> | null = null;
  let resolveExit: (() => void) | null = null;
  let killTimer: NodeJS.Timeout | null = null;

  const child = spawn(opts.binary, args, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: opts.env ?? process.env,
  });

  exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const maxTimer = setTimeout(() => {
    if (active && !stopping && !cancelled && !limitNotified) {
      limitNotified = true;
      opts.callbacks.onLimitReached();
    }
  }, opts.maxDurationSeconds * 1000 + 250);
  maxTimer.unref?.();

  child.stdout?.on('data', (chunk: Buffer) => {
    if (cancelled || !active) return;
    const { stats, hitLimit } = buffer.append(chunk);
    const now = Date.now();
    if (stats.sampleCount > 0 && now - lastLevelEmit >= 60) {
      lastLevelEmit = now;
      opts.callbacks.onLevel(stats, now - startedAt);
    }
    if (hitLimit && !limitNotified && !stopping && !cancelled) {
      limitNotified = true;
      opts.callbacks.onLimitReached();
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderrSummary.length < 1024) {
      stderrSummary += chunk.slice(0, 1024 - stderrSummary.length);
    }
  });

  child.on('error', (err) => {
    clearTimeout(maxTimer);
    if (killTimer) clearTimeout(killTimer);
    active = false;
    resolveExit?.();
    if (!stopping && !cancelled) {
      opts.callbacks.onError(err);
    }
  });

  child.on('close', (code) => {
    clearTimeout(maxTimer);
    if (killTimer) clearTimeout(killTimer);
    active = false;
    resolveExit?.();
    if (!stopping && !cancelled && code !== 0 && code !== null) {
      const detail = stderrSummary.trim().split(/\r?\n/).slice(-1)[0] || `exit code ${code}`;
      opts.callbacks.onError(new Error(`Audio capture stopped unexpectedly: ${detail}`));
    }
  });

  return {
    isActive: () => active && !cancelled,

    stop: async () => {
      if (cancelled) {
        return { pcm: Buffer.alloc(0), durationMs: 0, truncated: false, maxRms: 0 };
      }
      stopping = true;
      clearTimeout(maxTimer);

      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = forceKillTimer(child, 1500);
      }

      if (exitPromise) {
        await Promise.race([
          exitPromise,
          new Promise<void>((r) => {
            const t = setTimeout(r, 2500);
            t.unref?.();
          }),
        ]);
      }

      if (killTimer) clearTimeout(killTimer);
      active = false;

      const pcm = buffer.toBuffer();
      const durationMs = Date.now() - startedAt;
      const truncated = buffer.isTruncated;
      const maxRms = buffer.maxRms;
      buffer.clear();
      return { pcm, durationMs, truncated, maxRms };
    },

    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      stopping = true;
      active = false;
      clearTimeout(maxTimer);
      buffer.clear();
      if (child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = forceKillTimer(child, 800);
      }
    },
  };
}
