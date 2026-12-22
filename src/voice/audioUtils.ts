import { VOICE_BYTES_PER_SAMPLE, VOICE_BYTES_PER_SECOND, VOICE_SAMPLE_RATE } from './types.js';

export interface PcmLevelStats {
  rms: number; // Normalized [0, 1] linear RMS
  peak: number; // Normalized [0, 1] peak sample amplitude
  meter: number; // Perceptually scaled [0, 1] for UI meter bars (still strictly 0 for silence)
  sampleCount: number;
}

/**
 * Computes real RMS, peak, and perceptually scaled meter level from signed
 * 16-bit little-endian mono PCM bytes. Returns all zeros for empty/silent buffers.
 */
export function computePcmLevel(chunk: Buffer): PcmLevelStats {
  const usableBytes = chunk.length - (chunk.length % VOICE_BYTES_PER_SAMPLE);
  if (usableBytes <= 0) {
    return { rms: 0, peak: 0, meter: 0, sampleCount: 0 };
  }

  const sampleCount = usableBytes / VOICE_BYTES_PER_SAMPLE;
  let sumSq = 0;
  let maxAbs = 0;

  for (let i = 0; i < usableBytes; i += VOICE_BYTES_PER_SAMPLE) {
    const sample = chunk.readInt16LE(i);
    const norm = sample === -32768 ? 1 : Math.abs(sample) / 32768;
    sumSq += norm * norm;
    if (norm > maxAbs) maxAbs = norm;
  }

  const rms = Math.min(1, Math.sqrt(sumSq / sampleCount));
  const peak = Math.min(1, maxAbs);

  // Strictly 0 for near-zero digital silence; gentle dB mapping for audible speech (-50 dB .. -3 dB).
  let meter = 0;
  if (rms > 0.0005) {
    const db = 20 * Math.log10(rms);
    meter = Math.max(0, Math.min(1, (db + 50) / 47));
  }

  return { rms, peak, meter, sampleCount };
}

/**
 * Bounded in-memory accumulator for raw s16le 16 kHz mono PCM.
 * Handles odd-byte chunk boundaries from subprocess pipes safely.
 */
export class BoundedPcmBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private leftover: Buffer | null = null;
  private peakRms = 0;
  private peakSample = 0;
  private truncated = false;

  constructor(maxDurationSeconds: number) {
    const rawMax = Math.floor(Math.max(0.05, maxDurationSeconds) * VOICE_BYTES_PER_SECOND);
    this.maxBytes = rawMax - (rawMax % VOICE_BYTES_PER_SAMPLE);
  }

  public get maxByteLength(): number {
    return this.maxBytes;
  }

  public get byteLength(): number {
    return this.totalBytes;
  }

  public get durationSeconds(): number {
    return this.totalBytes / VOICE_BYTES_PER_SECOND;
  }

  public get isTruncated(): boolean {
    return this.truncated;
  }

  public get isFull(): boolean {
    return this.totalBytes >= this.maxBytes;
  }

  public get maxRms(): number {
    return this.peakRms;
  }

  public get maxPeak(): number {
    return this.peakSample;
  }

  public append(rawChunk: Buffer): { stats: PcmLevelStats; acceptedBytes: number; hitLimit: boolean } {
    if (rawChunk.length === 0 || this.totalBytes >= this.maxBytes) {
      if (rawChunk.length > 0) this.truncated = true;
      return {
        stats: { rms: 0, peak: 0, meter: 0, sampleCount: 0 },
        acceptedBytes: 0,
        hitLimit: this.totalBytes >= this.maxBytes,
      };
    }

    const combined = this.leftover ? Buffer.concat([this.leftover, rawChunk]) : rawChunk;
    const evenLen = combined.length - (combined.length % VOICE_BYTES_PER_SAMPLE);
    if (evenLen === 0) {
      this.leftover = combined.subarray(0);
      return {
        stats: { rms: 0, peak: 0, meter: 0, sampleCount: 0 },
        acceptedBytes: 0,
        hitLimit: false,
      };
    }

    this.leftover = evenLen < combined.length ? Buffer.from(combined.subarray(evenLen)) : null;

    const remaining = this.maxBytes - this.totalBytes;
    const takeLen = Math.min(evenLen, remaining);
    const slice = Buffer.from(combined.subarray(0, takeLen));

    if (takeLen < evenLen) {
      this.truncated = true;
    }

    const stats = computePcmLevel(slice);
    if (stats.rms > this.peakRms) this.peakRms = stats.rms;
    if (stats.peak > this.peakSample) this.peakSample = stats.peak;

    this.chunks.push(slice);
    this.totalBytes += slice.length;

    return {
      stats,
      acceptedBytes: slice.length,
      hitLimit: this.totalBytes >= this.maxBytes,
    };
  }

  public toBuffer(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) return this.chunks[0];
    return Buffer.concat(this.chunks, this.totalBytes);
  }

  public clear(): void {
    this.chunks = [];
    this.leftover = null;
    this.totalBytes = 0;
    this.peakRms = 0;
    this.peakSample = 0;
    this.truncated = false;
  }
}

/**
 * Checks whether captured PCM is effectively silent (e.g., muted input or dead mic).
 */
export function isEffectivelySilent(pcm: Buffer, rmsThreshold = 0.0025): boolean {
  if (pcm.length < VOICE_BYTES_PER_SAMPLE * 160) {
    // Shorter than 10ms cannot carry intelligible speech
    return true;
  }
  const stats = computePcmLevel(pcm);
  return stats.rms < rmsThreshold && stats.peak < 0.01;
}

/**
 * Frames a JSON header and raw PCM bytes for stdin transmission to transcribe_helper.py:
 * [4-byte big-endian uint32 header length][UTF-8 JSON header][raw PCM bytes]
 */
export function encodeAudioFrame(
  header: {
    byteLength: number;
    sampleRate: number;
    language: 'auto' | 'en' | 'de';
    model: 'tiny' | 'base' | 'small';
  },
  pcm: Buffer
): Buffer {
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  const lenPrefix = Buffer.alloc(4);
  lenPrefix.writeUInt32BE(headerJson.length, 0);
  return Buffer.concat([lenPrefix, headerJson, pcm]);
}

/**
 * Pure helper to generate synthetic s16le mono PCM (useful for unit tests and verification).
 */
export function generateSinePcm(
  durationSeconds: number,
  frequencyHz = 440,
  amplitude = 0.5,
  sampleRate = VOICE_SAMPLE_RATE
): Buffer {
  const samples = Math.max(0, Math.round(durationSeconds * sampleRate));
  const buf = Buffer.alloc(samples * VOICE_BYTES_PER_SAMPLE);
  const clampedAmp = Math.max(0, Math.min(1, amplitude));
  for (let i = 0; i < samples; i++) {
    const val = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * clampedAmp;
    buf.writeInt16LE(Math.round(val * 32767), i * VOICE_BYTES_PER_SAMPLE);
  }
  return buf;
}

/**
 * Inserts recognized dictation text into an existing composer draft at [start, end]
 * with sensible whitespace spacing while preserving surrounding draft text.
 */
export function insertTranscriptIntoDraft(
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  rawTranscript: string
): { value: string; caret: number; inserted: string } {
  const clean = String(rawTranscript || '').trim();
  const safeDraft = String(draft || '');
  const len = safeDraft.length;
  const start = Math.max(0, Math.min(len, Number.isFinite(selectionStart) ? Math.floor(selectionStart) : len));
  const end = Math.max(start, Math.min(len, Number.isFinite(selectionEnd) ? Math.floor(selectionEnd) : start));

  if (!clean) {
    return { value: safeDraft, caret: end, inserted: '' };
  }

  const before = safeDraft.slice(0, start);
  const after = safeDraft.slice(end);

  const startsWithClosingPunct = /^[,.;:!?\)\]]/.test(clean);
  const needsLeadingSpace =
    before.length > 0 &&
    !/\s$/.test(before) &&
    !/[\/\(\[\{]$/.test(before) &&
    !startsWithClosingPunct;

  const needsTrailingSpace =
    after.length > 0 &&
    !/^\s/.test(after) &&
    !/^[,.;:!?\)\]\}]/.test(after) &&
    !/[\/\(\[\{]$/.test(clean);

  const prefix = needsLeadingSpace ? ' ' : '';
  const suffix = needsTrailingSpace ? ' ' : '';
  const inserted = prefix + clean + suffix;
  const value = before + inserted + after;
  const caret = before.length + prefix.length + clean.length;

  return { value, caret, inserted };
}

/**
 * Formats elapsed milliseconds as M:SS.
 */
export function formatElapsedTime(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}
