import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BoundedPcmBuffer,
  buildCaptureArgs,
  computePcmLevel,
  encodeAudioFrame,
  formatElapsedTime,
  generateSinePcm,
  getVenvPythonPath,
  insertTranscriptIntoDraft,
  isEffectivelySilent,
  mergePactlSourceDetails,
  parseFfmpegDshowAudioDevices,
  parsePactlShortSources,
  probeVoiceEnvironment,
  resolveTrustedExecutable,
  selectPreferredSource,
  VOICE_BYTES_PER_SECOND,
  VOICE_HELPER_VERSION,
  VoiceEnvironmentReport,
  VoiceService,
  VoiceSetupManager,
} from '../src/voice/index.js';
import type { AudioCaptureSession, StartCaptureOptions } from '../src/voice/captureBackend.js';
import type { TranscribeRequest, TranscribeResult } from '../src/voice/transcriber.js';

function makeTmpDir(prefix = 'agentbridge-voice-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeEnv(overrides: Partial<VoiceEnvironmentReport> = {}): VoiceEnvironmentReport {
  return {
    platform: 'linux',
    isWsl: true,
    isRemoteHost: false,
    remoteName: 'wsl',
    hasPulseServer: true,
    pulseServer: 'unix:/mnt/wslg/PulseServer',
    captureBackend: 'pulseaudio',
    captureBinary: '/usr/bin/parec',
    pactlBinary: '/usr/bin/pactl',
    pythonBinary: '/usr/bin/python3',
    pythonVersion: '3.12.3',
    hasVenvModule: true,
    sources: [
      {
        id: '2',
        name: 'RDPSource',
        description: 'WSLg Microphone',
        state: 'SUSPENDED',
        muted: false,
        isMonitor: false,
        format: 's16le 1ch 44100Hz',
      },
    ],
    selectedSource: {
      id: '2',
      name: 'RDPSource',
      description: 'WSLg Microphone',
      state: 'SUSPENDED',
      muted: false,
      isMonitor: false,
      format: 's16le 1ch 44100Hz',
    },
    available: true,
    reasonCode: null,
    reasonMessage: null,
    guidance: null,
    ...overrides,
  };
}

function createFakeInstalledStorage(model: 'tiny' | 'base' | 'small' = 'base'): {
  storageDir: string;
  extDir: string;
  cleanup: () => void;
} {
  const root = makeTmpDir();
  const storageDir = path.join(root, 'storage');
  const extDir = path.join(root, 'ext');
  const voiceDir = path.join(storageDir, 'voice');
  const venvDir = path.join(voiceDir, 'venv');
  const modelDir = path.join(voiceDir, 'models');
  const helperDir = path.join(extDir, 'resources', 'voice');

  fs.mkdirSync(path.dirname(getVenvPythonPath(venvDir)), { recursive: true });
  fs.writeFileSync(getVenvPythonPath(venvDir), '#!/bin/sh\n', { mode: 0o755 });
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(
    path.join(voiceDir, 'setup-manifest.json'),
    JSON.stringify({
      helperVersion: VOICE_HELPER_VERSION,
      installedModel: model,
      installedAtIso: new Date().toISOString(),
    })
  );
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(path.join(helperDir, 'transcribe_helper.py'), '# helper\n');
  fs.writeFileSync(path.join(helperDir, 'requirements.txt'), 'faster-whisper==1.2.1\n');

  return {
    storageDir,
    extDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('computePcmLevel returns strictly zero for silence and valid real levels for audio', () => {
  assert.deepEqual(computePcmLevel(Buffer.alloc(0)), {
    rms: 0,
    peak: 0,
    meter: 0,
    sampleCount: 0,
  });

  const silence = Buffer.alloc(3200); // 100ms of zeros
  const sStats = computePcmLevel(silence);
  assert.equal(sStats.rms, 0);
  assert.equal(sStats.peak, 0);
  assert.equal(sStats.meter, 0);
  assert.equal(sStats.sampleCount, 1600);

  const tone = generateSinePcm(0.1, 440, 0.5);
  const tStats = computePcmLevel(tone);
  assert.ok(tStats.rms > 0.3 && tStats.rms < 0.4, `unexpected rms ${tStats.rms}`);
  assert.ok(tStats.peak > 0.48 && tStats.peak <= 0.51, `unexpected peak ${tStats.peak}`);
  assert.ok(tStats.meter > 0.7 && tStats.meter <= 1, `unexpected meter ${tStats.meter}`);
});

test('BoundedPcmBuffer handles odd-byte boundaries, enforces max cap, and clears cleanly', () => {
  const buf = new BoundedPcmBuffer(0.1); // 3200 bytes
  assert.equal(buf.maxByteLength, 3200);

  const tone = generateSinePcm(0.2, 440, 0.4); // 6400 bytes
  const part1 = tone.subarray(0, 1001); // odd byte boundary
  const part2 = tone.subarray(1001, 4000);

  const r1 = buf.append(part1);
  assert.equal(r1.acceptedBytes, 1000);
  assert.equal(r1.hitLimit, false);

  const r2 = buf.append(part2);
  assert.equal(r2.acceptedBytes, 2200);
  assert.equal(r2.hitLimit, true);
  assert.equal(buf.isTruncated, true);
  assert.equal(buf.byteLength, 3200);

  // Exact byte alignment preserved after odd split
  assert.deepEqual(buf.toBuffer(), tone.subarray(0, 3200));

  buf.clear();
  assert.equal(buf.byteLength, 0);
  assert.equal(buf.toBuffer().length, 0);
  assert.equal(buf.isTruncated, false);
});

test('isEffectivelySilent distinguishes silence from speech-level energy', () => {
  assert.equal(isEffectivelySilent(Buffer.alloc(0)), true);
  assert.equal(isEffectivelySilent(Buffer.alloc(VOICE_BYTES_PER_SECOND)), true);
  assert.equal(isEffectivelySilent(generateSinePcm(0.2, 440, 0.0005)), true);
  assert.equal(isEffectivelySilent(generateSinePcm(0.2, 440, 0.2)), false);
});

test('encodeAudioFrame produces valid length-prefixed JSON header + raw PCM', () => {
  const pcm = generateSinePcm(0.05, 440, 0.25);
  const frame = encodeAudioFrame(
    { byteLength: pcm.length, sampleRate: 16000, language: 'de', model: 'base' },
    pcm
  );
  const headerLen = frame.readUInt32BE(0);
  const header = JSON.parse(frame.subarray(4, 4 + headerLen).toString('utf8'));
  assert.equal(header.byteLength, pcm.length);
  assert.equal(header.sampleRate, 16000);
  assert.equal(header.language, 'de');
  assert.equal(header.model, 'base');
  assert.deepEqual(frame.subarray(4 + headerLen), pcm);
});

test('insertTranscriptIntoDraft preserves draft and applies sensible spacing', () => {
  assert.deepEqual(insertTranscriptIntoDraft('', 0, 0, '  hello world  '), {
    value: 'hello world',
    caret: 11,
    inserted: 'hello world',
  });

  // Appending after word adds leading space
  const append = insertTranscriptIntoDraft('Fix the bug', 11, 11, 'in sidebar');
  assert.equal(append.value, 'Fix the bug in sidebar');
  assert.equal(append.caret, 22);

  // Inserting between two words adds both spaces
  const mid = insertTranscriptIntoDraft('Fix bug', 3, 3, 'the voice');
  assert.equal(mid.value, 'Fix the voice bug');
  assert.equal(mid.caret, 13);

  // No duplicate space when spaces already exist
  const spaced = insertTranscriptIntoDraft('Fix  bug', 4, 4, 'this');
  assert.equal(spaced.value, 'Fix this bug');

  // Punctuation attaches cleanly without leading space
  const punct = insertTranscriptIntoDraft('Hello world', 11, 11, ', please help');
  assert.equal(punct.value, 'Hello world, please help');

  // Selection replacement preserves surrounding draft
  const repl = insertTranscriptIntoDraft('Run old tests now', 4, 7, 'voice');
  assert.equal(repl.value, 'Run voice tests now');

  // Empty transcript leaves draft untouched
  assert.deepEqual(insertTranscriptIntoDraft('keep me', 7, 7, '   '), {
    value: 'keep me',
    caret: 7,
    inserted: '',
  });
});

test('formatElapsedTime formats mm:ss accurately', () => {
  assert.equal(formatElapsedTime(0), '0:00');
  assert.equal(formatElapsedTime(999), '0:00');
  assert.equal(formatElapsedTime(12300), '0:12');
  assert.equal(formatElapsedTime(65000), '1:05');
  assert.equal(formatElapsedTime(180000), '3:00');
});

test('parsePactlShortSources, mergePactlSourceDetails, and selectPreferredSource handle WSLg sources', () => {
  const shortOut = [
    '1\tRDPSink.monitor\tmodule-rdp-sink.c\ts16le 2ch 44100Hz\tSUSPENDED',
    '2\tRDPSource\tmodule-rdp-source.c\ts16le 1ch 44100Hz\tSUSPENDED',
  ].join('\n');

  const verboseOut = `
Source #1
\tState: SUSPENDED
\tName: RDPSink.monitor
\tDescription: Monitor of RDP Sink
\tMute: no
Source #2
\tState: SUSPENDED
\tName: RDPSource
\tDescription: WSLg RDP Microphone
\tMute: yes
`;

  const parsed = mergePactlSourceDetails(parsePactlShortSources(shortOut), verboseOut);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].isMonitor, true);
  assert.equal(parsed[1].isMonitor, false);
  assert.equal(parsed[1].muted, true);
  assert.equal(parsed[1].description, 'WSLg RDP Microphone');

  const selected = selectPreferredSource(parsed, null);
  assert.equal(selected?.name, 'RDPSource');

  // Only monitor sources -> null (never auto-select loopback)
  assert.equal(selectPreferredSource([parsed[0]], 'RDPSink.monitor'), null);
});

test('parseFfmpegDshowAudioDevices extracts Windows DirectShow audio sources', () => {
  const stderr = `
[dshow @ 000] DirectShow video devices (some may be both video and audio devices)
[dshow @ 000]  "Integrated Camera"
[dshow @ 000]     Alternative name "@device_pnp_..."
[dshow @ 000] DirectShow audio devices
[dshow @ 000]  "Microphone Array (Realtek)"
[dshow @ 000]     Alternative name "@device_cm_..."
[dshow @ 000] "USB Headset Mic" (audio)
`;
  const devices = parseFfmpegDshowAudioDevices(stderr);
  assert.deepEqual(
    devices.map((d) => d.name),
    ['Microphone Array (Realtek)', 'USB Headset Mic']
  );
});

test('resolveTrustedExecutable blocks workspace binaries, symlinks into workspace, and relative PATH', () => {
  const tmp = makeTmpDir();
  const wsDir = path.join(tmp, 'workspace');
  const safeDir = path.join(tmp, 'sysbin');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(safeDir, { recursive: true });

  try {
    const evilBin = path.join(wsDir, 'fake-parec');
    fs.writeFileSync(evilBin, '#!/bin/sh\n', { mode: 0o755 });

    const symBin = path.join(safeDir, 'sym-parec');
    fs.symlinkSync(evilBin, symBin);

    const goodBin = path.join(safeDir, 'good-parec');
    fs.writeFileSync(goodBin, '#!/bin/sh\n', { mode: 0o755 });

    const blockedDirect = resolveTrustedExecutable(['fake-parec'], [evilBin], {
      excludedRoots: [wsDir],
      env: { PATH: wsDir },
    });
    assert.equal(blockedDirect, null);

    const blockedSymlink = resolveTrustedExecutable(['sym-parec'], [symBin], {
      excludedRoots: [wsDir],
      env: { PATH: safeDir },
    });
    assert.equal(blockedSymlink, null);

    const blockedRelative = resolveTrustedExecutable(['good-parec'], [], {
      excludedRoots: [wsDir],
      env: { PATH: `.${path.delimiter}./sysbin` },
    });
    assert.equal(blockedRelative, null);

    const allowed = resolveTrustedExecutable(['good-parec'], [], {
      excludedRoots: [wsDir],
      env: { PATH: `${wsDir}${path.delimiter}${safeDir}` },
    });
    assert.equal(allowed, goodBin);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildCaptureArgs produces safe 16 kHz mono s16le argv arrays', () => {
  const pulse = buildCaptureArgs({ backend: 'pulseaudio', sourceName: 'RDPSource' });
  assert.ok(pulse.includes('--raw'));
  assert.ok(pulse.includes('--format=s16le'));
  assert.ok(pulse.includes('--rate=16000'));
  assert.ok(pulse.includes('--channels=1'));
  assert.ok(pulse.includes('--device=RDPSource'));

  const alsa = buildCaptureArgs({ backend: 'alsa', sourceName: 'default' });
  assert.ok(alsa.includes('S16_LE'));
  assert.ok(alsa.includes('16000'));

  const dshow = buildCaptureArgs({ backend: 'ffmpeg_dshow', sourceName: 'Mic' });
  assert.ok(dshow.includes('audio=Mic'));
  assert.ok(dshow.includes('pcm_s16le'));
});

test('probeVoiceEnvironment reports REMOTE_NO_BRIDGE on remote non-WSL host without bridge', async () => {
  const origPulse = process.env.PULSE_SERVER;
  delete process.env.PULSE_SERVER;
  try {
    const report = await probeVoiceEnvironment({ remoteName: 'ssh-remote' });
    assert.equal(report.available, false);
    assert.equal(report.isRemoteHost, true);
    assert.equal(report.reasonCode, 'REMOTE_NO_BRIDGE');
    assert.match(report.guidance || '', /remote extension host/i);
  } finally {
    if (origPulse !== undefined) process.env.PULSE_SERVER = origPulse;
  }
});

test('VoiceService blocks start when Workspace Trust is disabled', async () => {
  const env = createFakeInstalledStorage('base');
  try {
    let captureStarted = false;
    const svc = new VoiceService({
      globalStoragePath: env.storageDir,
      extensionPath: env.extDir,
      getConfig: () => ({ language: 'auto', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => 'sess-1',
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => false,
      probeEnvironment: async () => makeFakeEnv(),
      startCapture: () => {
        captureStarted = true;
        throw new Error('should not start capture');
      },
    });
    await svc.startDictation();
    const snap = svc.getSnapshot();
    assert.equal(captureStarted, false);
    assert.equal(snap.phase, 'error');
    assert.equal(snap.error?.code, 'WORKSPACE_UNTRUSTED');
    svc.dispose();
  } finally {
    env.cleanup();
  }
});

test('VoiceService lifecycle: start, real meter, stop, transcribe, and prevent duplicate starts', async () => {
  const env = createFakeInstalledStorage('base');
  try {
    let startCount = 0;
    let stopCalled = 0;
    let cancelCalled = 0;
    let capturedOpts: StartCaptureOptions | null = null;
    const transcripts: any[] = [];
    const meters: any[] = [];

    const fakeTranscriber = {
      isBusy: () => false,
      cancel: () => {},
      transcribe: async (req: TranscribeRequest): Promise<TranscribeResult> => {
        req.onStage?.('loading');
        req.onStage?.('transcribing');
        return {
          text: 'Hello from local Whisper',
          language: 'en',
          languageProbability: 0.99,
          durationSeconds: 1.0,
          noSpeech: false,
        };
      },
    };

    const svc = new VoiceService({
      globalStoragePath: env.storageDir,
      extensionPath: env.extDir,
      getConfig: () => ({ language: 'en', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => 'sess-a',
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => true,
      probeEnvironment: async () => makeFakeEnv(),
      startCapture: (opts): AudioCaptureSession => {
        startCount++;
        capturedOpts = opts;
        return {
          isActive: () => true,
          stop: async () => {
            stopCalled++;
            return {
              pcm: generateSinePcm(0.5, 440, 0.3),
              durationMs: 500,
              truncated: false,
              maxRms: 0.21,
            };
          },
          cancel: () => {
            cancelCalled++;
          },
        };
      },
      transcriber: fakeTranscriber as any,
    });

    svc.on('transcript', (ev) => transcripts.push(ev));
    svc.on('meter', (ev) => meters.push(ev));

    await svc.startDictation();
    await svc.startDictation(); // duplicate start must be ignored
    assert.equal(startCount, 1);
    assert.equal(svc.getSnapshot().phase, 'recording');

    capturedOpts!.callbacks.onLevel({ rms: 0.2, peak: 0.3, meter: 0.65, sampleCount: 960 }, 250);
    assert.equal(meters.length, 1);
    assert.equal(meters[0].level, 0.65);

    await svc.stopDictation();
    assert.equal(stopCalled, 1);
    assert.equal(cancelCalled, 0);
    assert.equal(svc.getSnapshot().phase, 'idle');
    assert.equal(transcripts.length, 1);
    assert.equal(transcripts[0].sessionId, 'sess-a');
    assert.equal(transcripts[0].text, 'Hello from local Whisper');

    svc.dispose();
  } finally {
    env.cleanup();
  }
});

test('VoiceService drops stale transcript on session change and cancels capture on webview hide', async () => {
  const env = createFakeInstalledStorage('base');
  try {
    let activeSession = 'sess-1';
    let resolveTranscribe!: (r: TranscribeResult) => void;
    let transcriberCancelled = false;
    let captureCancelled = false;
    const transcripts: any[] = [];

    const svc = new VoiceService({
      globalStoragePath: env.storageDir,
      extensionPath: env.extDir,
      getConfig: () => ({ language: 'auto', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => activeSession,
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => true,
      probeEnvironment: async () => makeFakeEnv(),
      startCapture: () => ({
        isActive: () => !captureCancelled,
        stop: async () => ({
          pcm: generateSinePcm(0.5, 440, 0.3),
          durationMs: 500,
          truncated: false,
          maxRms: 0.2,
        }),
        cancel: () => {
          captureCancelled = true;
        },
      }),
      transcriber: {
        isBusy: () => false,
        cancel: () => {
          transcriberCancelled = true;
        },
        transcribe: () =>
          new Promise<TranscribeResult>((resolve) => {
            resolveTranscribe = resolve;
          }),
      } as any,
    });

    svc.on('transcript', (ev) => transcripts.push(ev));

    // Webview hide during recording releases capture immediately
    await svc.startDictation();
    assert.equal(svc.getSnapshot().phase, 'recording');
    svc.handleWebviewHidden();
    assert.equal(captureCancelled, true);
    assert.equal(svc.getSnapshot().phase, 'idle');

    // Session switch during transcription cancels and drops stale result
    captureCancelled = false;
    await svc.startDictation();
    const stopPromise = svc.stopDictation();
    await new Promise((r) => setTimeout(r, 10));
    activeSession = 'sess-2';
    svc.handleSessionChange('sess-2');
    assert.equal(transcriberCancelled, true);
    resolveTranscribe({
      text: 'stale transcript',
      language: 'en',
      languageProbability: 0.9,
      durationSeconds: 0.5,
      noSpeech: false,
    });
    await stopPromise;
    assert.equal(transcripts.length, 0);
    assert.equal(svc.getSnapshot().phase, 'idle');

    svc.dispose();
  } finally {
    env.cleanup();
  }
});

test('VoiceService handles muted source and silent PCM gracefully without invoking Whisper', async () => {
  const env = createFakeInstalledStorage('base');
  try {
    let whisperCalled = false;
    let muted = true;

    const svc = new VoiceService({
      globalStoragePath: env.storageDir,
      extensionPath: env.extDir,
      getConfig: () => ({ language: 'auto', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => 'sess-1',
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => true,
      probeEnvironment: async () =>
        makeFakeEnv({
          selectedSource: {
            id: '2',
            name: 'RDPSource',
            description: 'WSLg Mic',
            state: 'SUSPENDED',
            muted,
            isMonitor: false,
          },
        }),
      startCapture: () => ({
        isActive: () => true,
        stop: async () => ({
          pcm: Buffer.alloc(16000), // pure silence
          durationMs: 500,
          truncated: false,
          maxRms: 0,
        }),
        cancel: () => {},
      }),
      transcriber: {
        isBusy: () => false,
        cancel: () => {},
        transcribe: async () => {
          whisperCalled = true;
          return { text: 'bad', language: 'en', languageProbability: 1, durationSeconds: 0.5, noSpeech: false };
        },
      } as any,
    });

    await svc.startDictation();
    assert.equal(svc.getSnapshot().phase, 'error');
    assert.equal(svc.getSnapshot().error?.code, 'MICROPHONE_MUTED');

    muted = false;
    await svc.startDictation();
    assert.equal(svc.getSnapshot().phase, 'recording');
    await svc.stopDictation();
    assert.equal(whisperCalled, false);
    assert.equal(svc.getSnapshot().phase, 'error');
    assert.equal(svc.getSnapshot().error?.code, 'NO_SPEECH');

    svc.dispose();
  } finally {
    env.cleanup();
  }
});

test('VoiceService requires explicit confirmation before starting setup download', async () => {
  const tmp = makeTmpDir();
  const extDir = path.join(tmp, 'ext');
  fs.mkdirSync(path.join(extDir, 'resources', 'voice'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'resources', 'voice', 'transcribe_helper.py'), '#');
  fs.writeFileSync(path.join(extDir, 'resources', 'voice', 'requirements.txt'), 'faster-whisper==1.2.1\n');

  try {
    let installCalled = false;
    const manager = new VoiceSetupManager(tmp, extDir);
    const origInstall = manager.install.bind(manager);
    manager.install = async (args) => {
      installCalled = true;
      return origInstall(args);
    };

    const svc = new VoiceService({
      globalStoragePath: tmp,
      extensionPath: extDir,
      setupManager: manager,
      getConfig: () => ({ language: 'auto', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => 'sess-1',
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => true,
      confirmSetupDownload: async () => false,
      probeEnvironment: async () => makeFakeEnv(),
    });

    await svc.startSetup({ confirmed: false });
    assert.equal(installCalled, false);

    // Also test missing python error reporting in setup manager
    await assert.rejects(
      () => origInstall({ pythonBinary: '', hasVenvModule: false, model: 'base' }),
      (err: any) => err.code === 'PYTHON_MISSING'
    );
    await assert.rejects(
      () => origInstall({ pythonBinary: '/usr/bin/python3', hasVenvModule: false, model: 'base' }),
      (err: any) => err.code === 'VENV_MISSING'
    );

    svc.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('VoiceService startSetup stops cleanly if cancelled during async preflight check', async () => {
  const tmp = makeTmpDir();
  const extDir = path.join(tmp, 'ext');
  fs.mkdirSync(path.join(extDir, 'resources', 'voice'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'resources', 'voice', 'transcribe_helper.py'), '#');
  fs.writeFileSync(path.join(extDir, 'resources', 'voice', 'requirements.txt'), 'faster-whisper==1.2.1\n');

  try {
    let installCalled = false;
    let resolveProbe!: (e: VoiceEnvironmentReport) => void;
    const manager = new VoiceSetupManager(tmp, extDir);
    manager.install = async () => {
      installCalled = true;
      return manager.getStatus('base');
    };

    const svc = new VoiceService({
      globalStoragePath: tmp,
      extensionPath: extDir,
      setupManager: manager,
      getConfig: () => ({ language: 'auto', model: 'base', maxDurationSeconds: 60 }),
      getActiveSessionId: () => 'sess-1',
      getExcludedRoots: () => [],
      getRemoteName: () => 'wsl',
      isWorkspaceTrusted: () => true,
      confirmSetupDownload: async () => true,
      probeEnvironment: () =>
        new Promise<VoiceEnvironmentReport>((resolve) => {
          resolveProbe = resolve;
        }),
    });

    const setupPromise = svc.startSetup({ confirmed: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getSnapshot().phase, 'checking');
    svc.cancel('user');
    resolveProbe(makeFakeEnv());
    await setupPromise;

    assert.equal(installCalled, false);
    assert.equal(svc.getSnapshot().phase, 'idle');
    svc.dispose();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transcribe_helper.py validates synthetic stdin frames without writing bytecode or accessing mic', () => {
  const helperPath = path.resolve('resources/voice/transcribe_helper.py');
  const tmpModelDir = makeTmpDir('agentbridge-voice-model-');
  const pycacheDir = path.join(path.dirname(helperPath), '__pycache__');
  const existedBefore = fs.existsSync(pycacheDir);
  const beforeEntries = existedBefore ? fs.readdirSync(pycacheDir).sort() : [];

  try {
    // Missing header (empty stdin) -> structured error (either INVALID_INPUT or DEPENDENCY_MISSING)
    let rawOut = '';
    try {
      rawOut = execFileSync(
        'python3',
        ['-B', helperPath, '--mode', 'transcribe', '--model', 'base', '--model-dir', tmpModelDir],
        {
          input: Buffer.alloc(0),
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        }
      );
    } catch (err: any) {
      rawOut = String(err.stdout || '');
    }
    const lines = rawOut
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.ok(lines.length >= 1, `Expected JSON line event from helper, got: ${rawOut}`);
    assert.equal(lines[0].event, 'error');
    assert.equal(lines[0].ok, false);
    assert.ok(
      lines[0].code === 'INVALID_INPUT' || lines[0].code === 'DEPENDENCY_MISSING',
      `Unexpected error code: ${lines[0].code}`
    );

    // Invalid language in a synthetic frame header
    const pcm = generateSinePcm(0.05, 440, 0.2);
    const badFrame = encodeAudioFrame(
      { byteLength: pcm.length, sampleRate: 16000, language: 'xx' as any, model: 'base' },
      pcm
    );
    let badLangOut = '';
    try {
      badLangOut = execFileSync(
        'python3',
        ['-B', helperPath, '--mode', 'transcribe', '--model', 'base', '--model-dir', tmpModelDir],
        {
          input: badFrame,
          encoding: 'utf8',
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        }
      );
    } catch (err: any) {
      badLangOut = String(err.stdout || '');
    }
    const badLines = badLangOut
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    assert.equal(badLines[0]?.event, 'error');
    assert.ok(
      badLines[0]?.code === 'INVALID_INPUT' || badLines[0]?.code === 'DEPENDENCY_MISSING',
      `Unexpected error code: ${badLines[0]?.code}`
    );

    // Confirm no new __pycache__ entries were generated
    const afterEntries = fs.existsSync(pycacheDir) ? fs.readdirSync(pycacheDir).sort() : [];
    assert.deepEqual(afterEntries, beforeEntries);
  } finally {
    fs.rmSync(tmpModelDir, { recursive: true, force: true });
  }
});
