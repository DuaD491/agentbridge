import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AudioSourceInfo,
  VoiceCaptureBackendKind,
  VoiceEnvironmentReport,
} from './types.js';

const execFileAsync = promisify(execFile);

export interface TrustedExecutableOptions {
  /** Workspace root paths that must never be searched for executables. */
  excludedRoots?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function isPathInsideOrEqual(rootDir: string, candidatePath: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normCand = path.resolve(candidatePath);
  if (normRoot === normCand) return true;
  const rel = path.relative(normRoot, normCand);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function isExecutableFile(filePath: string): boolean {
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

/**
 * Resolves a system executable from trusted fixed locations and absolute PATH
 * entries outside of any workspace folder. Never resolves relative paths or
 * executables located inside an open workspace.
 */
export function resolveTrustedExecutable(
  names: string[],
  fixedAbsolutePaths: string[],
  opts: TrustedExecutableOptions = {}
): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const excludedRoots = (opts.excludedRoots ?? []).filter(Boolean);

  const isAllowed = (candidate: string): boolean => {
    if (!candidate || !path.isAbsolute(candidate)) return false;
    for (const root of excludedRoots) {
      if (isPathInsideOrEqual(root, candidate)) return false;
    }
    // Check resolved real path as well so symlinks into a workspace are rejected.
    try {
      const real = fs.realpathSync(candidate);
      for (const root of excludedRoots) {
        try {
          const realRoot = fs.realpathSync(root);
          if (isPathInsideOrEqual(realRoot, real)) return false;
        } catch {
          if (isPathInsideOrEqual(root, real)) return false;
        }
      }
    } catch {
      return false;
    }
    return isExecutableFile(candidate);
  };

  for (const abs of fixedAbsolutePaths) {
    if (isAllowed(abs)) return abs;
  }

  const sep = platform === 'win32' ? ';' : ':';
  const rawPath = env.PATH || env.Path || '';
  const dirs = rawPath.split(sep).filter(Boolean);
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue; // Reject relative PATH entries like "."
    if (excludedRoots.some((root) => isPathInsideOrEqual(root, dir))) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isAllowed(candidate)) return candidate;
    }
  }
  return null;
}

export function detectIsWsl(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  remoteName: string | null = null
): boolean {
  if (platform !== 'linux') return false;
  if (remoteName && remoteName.toLowerCase() === 'wsl') return true;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  if (env.PULSE_SERVER && env.PULSE_SERVER.includes('/mnt/wslg/')) return true;
  try {
    const version = fs.readFileSync('/proc/version', 'utf8');
    return /microsoft|wsl/i.test(version);
  } catch {
    return false;
  }
}

export function checkPulseServerSocket(pulseServer: string | null | undefined): boolean {
  if (!pulseServer || typeof pulseServer !== 'string') return false;
  const trimmed = pulseServer.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('unix:')) {
    const sockPath = trimmed.slice('unix:'.length);
    try {
      const stat = fs.statSync(sockPath);
      return stat.isSocket() || stat.isFile();
    } catch {
      return false;
    }
  }
  // tcp: / explicit remote PulseAudio URI configured by user
  return /^(tcp4?|tcp6):/i.test(trimmed);
}

/**
 * Parses output of `pactl list short sources`.
 * Format: <index>\t<name>\t<driver>\t<sample-spec>\t<state>
 */
export function parsePactlShortSources(stdout: string): AudioSourceInfo[] {
  const results: AudioSourceInfo[] = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\t+/);
    if (cols.length < 2) continue;
    const id = cols[0].trim();
    const name = cols[1].trim();
    const format = cols[3]?.trim() || undefined;
    const stateRaw = (cols[4] || '').trim().toUpperCase();
    const state: AudioSourceInfo['state'] =
      stateRaw === 'RUNNING' || stateRaw === 'IDLE' || stateRaw === 'SUSPENDED'
        ? stateRaw
        : 'UNKNOWN';
    const isMonitor = name.toLowerCase().endsWith('.monitor');
    results.push({
      id,
      name,
      description: name,
      state,
      muted: false,
      isMonitor,
      format,
    });
  }
  return results;
}

/**
 * Enriches short source entries with mute state and human descriptions from
 * `pactl list sources`.
 */
export function mergePactlSourceDetails(
  sources: AudioSourceInfo[],
  verboseStdout: string
): AudioSourceInfo[] {
  const byName = new Map<string, { muted?: boolean; description?: string }>();
  let currentName: string | null = null;
  for (const rawLine of String(verboseStdout || '').split(/\r?\n/)) {
    const nameMatch = rawLine.match(/^\s*Name:\s*(.+)$/);
    if (nameMatch) {
      currentName = nameMatch[1].trim();
      if (!byName.has(currentName)) byName.set(currentName, {});
      continue;
    }
    if (!currentName) continue;
    const entry = byName.get(currentName)!;
    const muteMatch = rawLine.match(/^\s*Mute:\s*(yes|no)/i);
    if (muteMatch) {
      entry.muted = muteMatch[1].toLowerCase() === 'yes';
      continue;
    }
    const descMatch = rawLine.match(/^\s*Description:\s*(.+)$/);
    if (descMatch) {
      entry.description = descMatch[1].trim();
    }
  }

  return sources.map((src) => {
    const detail = byName.get(src.name);
    if (!detail) return src;
    return {
      ...src,
      muted: detail.muted ?? src.muted,
      description: detail.description || src.description,
    };
  });
}

/**
 * Selects the preferred microphone source (never choosing a .monitor loopback
 * unless explicitly configured by the user).
 */
export function selectPreferredSource(
  sources: AudioSourceInfo[],
  defaultSourceName: string | null,
  configuredSource?: string
): AudioSourceInfo | null {
  const requested = (configuredSource || '').trim();
  if (requested) {
    const exact = sources.find((s) => s.name === requested || s.id === requested);
    if (exact) return exact;
  }

  const mics = sources.filter((s) => !s.isMonitor);
  if (mics.length === 0) return null;

  if (defaultSourceName) {
    const match = mics.find((s) => s.name === defaultSourceName);
    if (match) return match;
  }

  // Prefer WSLg RDP source when present.
  const rdp = mics.find((s) => s.name.toLowerCase().includes('rdpsource'));
  if (rdp) return rdp;

  return mics[0];
}

/**
 * Parses `ffmpeg -list_devices true -f dshow -i dummy` stderr output on Windows
 * to discover DirectShow audio capture device names without recording audio.
 */
export function parseFfmpegDshowAudioDevices(stderr: string): AudioSourceInfo[] {
  const out: AudioSourceInfo[] = [];
  let inAudioSection = false;
  let idx = 1;
  for (const rawLine of String(stderr || '').split(/\r?\n/)) {
    if (/DirectShow audio devices/i.test(rawLine)) {
      inAudioSection = true;
      continue;
    }
    if (/DirectShow video devices/i.test(rawLine)) {
      inAudioSection = false;
      continue;
    }
    // Newer ffmpeg emits inline `(audio)` tag even without section headers
    const inlineAudio = rawLine.match(/"([^"]+)"\s*\(audio\)/i);
    if (inlineAudio) {
      const name = inlineAudio[1].trim();
      if (name && !out.some((d) => d.name === name)) {
        out.push({
          id: String(idx++),
          name,
          description: name,
          state: 'UNKNOWN',
          muted: false,
          isMonitor: false,
        });
      }
      continue;
    }
    if (!inAudioSection) continue;
    if (/Alternative name/i.test(rawLine)) continue;
    const match = rawLine.match(/"([^"]+)"/);
    if (match) {
      const name = match[1].trim();
      if (name && !out.some((d) => d.name === name)) {
        out.push({
          id: String(idx++),
          name,
          description: name,
          state: 'UNKNOWN',
          muted: false,
          isMonitor: false,
        });
      }
    }
  }
  return out;
}

export interface ProbeEnvironmentOptions {
  excludedRoots?: string[];
  remoteName?: string | null;
  configuredSource?: string;
}

export async function probePulseSources(
  pactlBinary: string,
  configuredSource?: string
): Promise<{ sources: AudioSourceInfo[]; defaultSource: string | null; selected: AudioSourceInfo | null }> {
  const env = { ...process.env };
  const execOpts = { encoding: 'utf8' as const, timeout: 4000, env, maxBuffer: 2 * 1024 * 1024 };

  const shortRes = await execFileAsync(pactlBinary, ['list', 'short', 'sources'], execOpts);
  let sources = parsePactlShortSources(shortRes.stdout);

  try {
    const verboseRes = await execFileAsync(pactlBinary, ['list', 'sources'], execOpts);
    sources = mergePactlSourceDetails(sources, verboseRes.stdout);
  } catch {
    // Non-fatal: short sources still give us device names & states.
  }

  let defaultSource: string | null = null;
  try {
    const defRes = await execFileAsync(pactlBinary, ['get-default-source'], execOpts);
    const trimmed = defRes.stdout.trim();
    if (trimmed) defaultSource = trimmed;
  } catch {
    // Older PulseAudio versions may not support get-default-source.
  }

  return {
    sources,
    defaultSource,
    selected: selectPreferredSource(sources, defaultSource, configuredSource),
  };
}

export async function probePythonRuntime(
  pythonBinary: string
): Promise<{ version: string | null; hasVenv: boolean }> {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  try {
    const res = await execFileAsync(
      pythonBinary,
      ['-c', 'import sys, venv; print(sys.version.split()[0])'],
      { encoding: 'utf8', timeout: 5000, env }
    );
    return { version: res.stdout.trim() || null, hasVenv: true };
  } catch {
    try {
      const res = await execFileAsync(
        pythonBinary,
        ['-c', 'import sys; print(sys.version.split()[0])'],
        { encoding: 'utf8', timeout: 5000, env }
      );
      return { version: res.stdout.trim() || null, hasVenv: false };
    } catch {
      return { version: null, hasVenv: false };
    }
  }
}

export async function probeVoiceEnvironment(
  opts: ProbeEnvironmentOptions = {}
): Promise<VoiceEnvironmentReport> {
  const platform = process.platform;
  const remoteName = opts.remoteName ?? null;
  const isRemoteHost = Boolean(remoteName && remoteName.toLowerCase() !== 'wsl');
  const isWsl = detectIsWsl(platform, process.env, remoteName);
  const pulseServer = process.env.PULSE_SERVER?.trim() || null;
  const hasPulseServer = checkPulseServerSocket(pulseServer);

  const trustedOpts: TrustedExecutableOptions = {
    excludedRoots: opts.excludedRoots,
    platform,
    env: process.env,
  };

  // Discover Python 3 runtime (never from workspace).
  const pythonBinary =
    platform === 'win32'
      ? resolveTrustedExecutable(
          ['python3.exe', 'python.exe'],
          [
            path.join(process.env.LocalAppData || '', 'Programs', 'Python', 'Python312', 'python.exe'),
            path.join(process.env.LocalAppData || '', 'Programs', 'Python', 'Python311', 'python.exe'),
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Python312', 'python.exe'),
            path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Python311', 'python.exe'),
          ],
          trustedOpts
        )
      : resolveTrustedExecutable(
          ['python3'],
          ['/usr/bin/python3', '/usr/local/bin/python3', '/opt/homebrew/bin/python3'],
          trustedOpts
        );

  const pyInfo = pythonBinary ? await probePythonRuntime(pythonBinary) : { version: null, hasVenv: false };

  const baseReport: VoiceEnvironmentReport = {
    platform,
    isWsl,
    isRemoteHost,
    remoteName,
    hasPulseServer,
    pulseServer,
    captureBackend: 'none',
    captureBinary: null,
    pactlBinary: null,
    pythonBinary,
    pythonVersion: pyInfo.version,
    hasVenvModule: pyInfo.hasVenv,
    sources: [],
    selectedSource: null,
    available: false,
    reasonCode: null,
    reasonMessage: null,
    guidance: null,
  };

  // Remote non-WSL hosts MUST have an explicit working audio bridge socket;
  // never silently capture from a remote server's physical microphone.
  if (isRemoteHost) {
    const pactl = resolveTrustedExecutable(['pactl'], ['/usr/bin/pactl', '/usr/local/bin/pactl'], trustedOpts);
    const parec = resolveTrustedExecutable(['parec'], ['/usr/bin/parec', '/usr/local/bin/parec'], trustedOpts);
    if (!hasPulseServer || !pactl || !parec) {
      return {
        ...baseReport,
        pactlBinary: pactl,
        captureBinary: parec,
        reasonCode: 'REMOTE_NO_BRIDGE',
        reasonMessage: `Remote extension host (${remoteName}) has no local audio bridge.`,
        guidance:
          'A remote extension host without a PulseAudio bridge cannot record your desktop microphone. Open this workspace locally or in WSL2 (with WSLg), or configure a local PULSE_SERVER audio bridge.',
      };
    }

    try {
      const pulse = await probePulseSources(pactl, opts.configuredSource);
      if (!pulse.selected) {
        return {
          ...baseReport,
          pactlBinary: pactl,
          captureBinary: parec,
          sources: pulse.sources,
          reasonCode: 'NO_MICROPHONE',
          reasonMessage: 'Remote audio bridge connected, but no microphone source is exposed.',
          guidance:
            'Verify your desktop PulseAudio bridge forwards a microphone input source, or open this workspace locally / in WSL2 with WSLg.',
        };
      }
      return {
        ...baseReport,
        captureBackend: 'pulseaudio',
        pactlBinary: pactl,
        captureBinary: parec,
        sources: pulse.sources,
        selectedSource: pulse.selected,
        available: true,
      };
    } catch {
      return {
        ...baseReport,
        pactlBinary: pactl,
        captureBinary: parec,
        reasonCode: 'REMOTE_NO_BRIDGE',
        reasonMessage: `Remote extension host (${remoteName}) cannot reach a local audio bridge.`,
        guidance:
          'A remote extension host without a working PulseAudio bridge cannot record your desktop microphone. Open this workspace locally or in WSL2 with WSLg.',
      };
    }
  }

  // Linux / WSL: prefer WSLg / PulseAudio via parec + pactl.
  if (platform === 'linux') {
    const parec = resolveTrustedExecutable(['parec'], ['/usr/bin/parec', '/usr/local/bin/parec'], trustedOpts);
    const pactl = resolveTrustedExecutable(['pactl'], ['/usr/bin/pactl', '/usr/local/bin/pactl'], trustedOpts);

    if (parec && pactl) {
      try {
        const pulse = await probePulseSources(pactl, opts.configuredSource);
        if (pulse.selected) {
          return {
            ...baseReport,
            captureBackend: 'pulseaudio',
            captureBinary: parec,
            pactlBinary: pactl,
            sources: pulse.sources,
            selectedSource: pulse.selected,
            available: true,
          };
        }
        if (pulse.sources.length > 0 && !pulse.selected) {
          return {
            ...baseReport,
            captureBackend: 'pulseaudio',
            captureBinary: parec,
            pactlBinary: pactl,
            sources: pulse.sources,
            reasonCode: 'NO_MICROPHONE',
            reasonMessage: 'No microphone input source found in PulseAudio.',
            guidance: isWsl
              ? 'Check Windows Settings → Privacy & Security → Microphone and ensure WSLg audio input is enabled, then restart WSL (`wsl --shutdown`).'
              : 'Connect or enable a microphone in your system sound settings and retry.',
          };
        }
      } catch (err) {
        if (isWsl) {
          return {
            ...baseReport,
            captureBackend: 'none',
            captureBinary: parec,
            pactlBinary: pactl,
            reasonCode: 'CAPTURE_UNAVAILABLE',
            reasonMessage: `WSLg PulseAudio is unreachable (${err instanceof Error ? err.message : 'pactl failed'}).`,
            guidance:
              'Ensure WSLg is enabled (`PULSE_SERVER=unix:/mnt/wslg/PulseServer`) and run `wsl --shutdown` if audio stopped responding.',
          };
        }
      }
    }

    // Non-WSL Linux fallback: ALSA arecord.
    if (!isWsl) {
      const arecord = resolveTrustedExecutable(['arecord'], ['/usr/bin/arecord', '/bin/arecord'], trustedOpts);
      if (arecord) {
        return {
          ...baseReport,
          captureBackend: 'alsa',
          captureBinary: arecord,
          pactlBinary: pactl,
          selectedSource: {
            id: 'default',
            name: opts.configuredSource?.trim() || 'default',
            description: 'ALSA default capture device',
            state: 'UNKNOWN',
            muted: false,
            isMonitor: false,
          },
          available: true,
        };
      }
    }

    return {
      ...baseReport,
      captureBackend: 'none',
      captureBinary: parec,
      pactlBinary: pactl,
      reasonCode: 'CAPTURE_UNAVAILABLE',
      reasonMessage: isWsl
        ? 'WSLg audio capture tools (parec / pactl) are missing.'
        : 'No supported Linux audio capture tool found (parec/pactl or arecord).',
      guidance: isWsl
        ? 'Install PulseAudio client utilities in WSL (`sudo apt install pulseaudio-utils`) and verify `pactl list short sources` lists RDPSource.'
        : 'Install `pulseaudio-utils` (recommended) or `alsa-utils` and connect a microphone.',
    };
  }

  // Native Windows fallback: ffmpeg DirectShow when available.
  if (platform === 'win32') {
    const ffmpeg = resolveTrustedExecutable(
      ['ffmpeg.exe', 'ffmpeg'],
      [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin', 'ffmpeg.exe'),
        path.join(os.homedir(), 'scoop', 'shims', 'ffmpeg.exe'),
      ],
      trustedOpts
    );
    if (!ffmpeg) {
      return {
        ...baseReport,
        reasonCode: 'CAPTURE_UNAVAILABLE',
        reasonMessage: 'No Windows audio capture backend found (ffmpeg missing).',
        guidance:
          'For this setup, opening the workspace in WSL2 (with WSLg) is recommended. On native Windows, install `ffmpeg` on PATH (with DirectShow microphone access) and retry.',
      };
    }

    try {
      let stderr = '';
      try {
        const res = await execFileAsync(
          ffmpeg,
          ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
          { encoding: 'utf8', timeout: 5000 }
        );
        stderr = (res.stderr || '') + '\n' + (res.stdout || '');
      } catch (err: any) {
        // ffmpeg exits non-zero when listing dshow devices with `-i dummy`.
        stderr = (err?.stderr || '') + '\n' + (err?.stdout || '');
      }
      const devices = parseFfmpegDshowAudioDevices(stderr);
      const selected = selectPreferredSource(devices, null, opts.configuredSource);
      if (!selected) {
        return {
          ...baseReport,
          captureBinary: ffmpeg,
          sources: devices,
          reasonCode: 'NO_MICROPHONE',
          reasonMessage: 'No DirectShow microphone device was detected on Windows.',
          guidance:
            'Check Windows Settings → Privacy & Security → Microphone and ensure a microphone is connected, or open the workspace in WSL2 with WSLg.',
        };
      }
      return {
        ...baseReport,
        captureBackend: 'ffmpeg_dshow',
        captureBinary: ffmpeg,
        sources: devices,
        selectedSource: selected,
        available: true,
      };
    } catch {
      return {
        ...baseReport,
        captureBinary: ffmpeg,
        reasonCode: 'CAPTURE_UNAVAILABLE',
        reasonMessage: 'Failed to enumerate Windows DirectShow audio devices.',
        guidance: 'Open the workspace in WSL2 (with WSLg) or verify ffmpeg works in PowerShell.',
      };
    }
  }

  // macOS fallback: ffmpeg avfoundation when available.
  if (platform === 'darwin') {
    const ffmpeg = resolveTrustedExecutable(
      ['ffmpeg'],
      ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'],
      trustedOpts
    );
    if (!ffmpeg) {
      return {
        ...baseReport,
        reasonCode: 'CAPTURE_UNAVAILABLE',
        reasonMessage: 'No macOS audio capture backend found (ffmpeg missing).',
        guidance: 'Install ffmpeg (`brew install ffmpeg`) and grant microphone permission, or use typed chat.',
      };
    }
    return {
      ...baseReport,
      captureBackend: 'ffmpeg_avfoundation',
      captureBinary: ffmpeg,
      selectedSource: {
        id: '0',
        name: opts.configuredSource?.trim() || ':0',
        description: 'Default macOS audio input (:0)',
        state: 'UNKNOWN',
        muted: false,
        isMonitor: false,
      },
      available: true,
    };
  }

  return {
    ...baseReport,
    reasonCode: 'CAPTURE_UNAVAILABLE',
    reasonMessage: `Unsupported platform for local voice capture (${platform}).`,
    guidance: 'Open this workspace in WSL2 (with WSLg) or Linux/Windows with a supported audio capture tool.',
  };
}

export function getBackendLabel(backend: VoiceCaptureBackendKind, isWsl: boolean): string {
  switch (backend) {
    case 'pulseaudio':
      return isWsl ? 'WSLg PulseAudio (parec)' : 'PulseAudio (parec)';
    case 'alsa':
      return 'ALSA (arecord)';
    case 'ffmpeg_dshow':
      return 'Windows DirectShow (ffmpeg)';
    case 'ffmpeg_avfoundation':
      return 'macOS AVFoundation (ffmpeg)';
    case 'none':
      return 'Unavailable';
  }
}
