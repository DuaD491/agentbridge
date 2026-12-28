import crypto from 'node:crypto';
import type {
  AllowedImageMimeType,
  DiscoveredModel,
  ImageAttachmentMetadata,
  TransientImageAttachment,
} from '../types.js';

export const ALLOWED_IMAGE_MIME_TYPES: readonly AllowedImageMimeType[] = [
  'image/jpeg',
  'image/png',
] as const;

export const MAX_IMAGES_PER_MESSAGE = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB per image
export const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MiB total per message
export const MAX_IMAGE_DIMENSION = 4096;
export const MAX_IMAGE_PIXELS = 4096 * 4096; // 16,777,216 pixels
export const MIN_IMAGE_DIMENSION = 1;

const MAX_BASE64_CHARS_PER_IMAGE = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_FILENAME_LENGTH = 120;

const BASE64_CANONICAL_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

export function isAllowedImageMimeType(value: unknown): value is AllowedImageMimeType {
  return value === 'image/jpeg' || value === 'image/png';
}

export function normalizeDeclaredImageMime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  return lower;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function sanitizeImageFilename(
  rawName: unknown,
  fallbackMime: AllowedImageMimeType = 'image/png'
): string {
  const ext = fallbackMime === 'image/jpeg' ? 'jpg' : 'png';
  const fallback = `image.${ext}`;
  if (typeof rawName !== 'string') return fallback;
  // Strip any directory components without treating the input as a real path.
  const stripped = rawName
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .split(/[\\/]/)
    .pop()
    ?.trim();
  if (!stripped) return fallback;
  const safe = stripped.replace(/[<>:"|?*]/g, '_').slice(0, MAX_FILENAME_LENGTH).trim();
  return safe || fallback;
}

function validateDimensions(width: number, height: number): { ok: true } | { ok: false; error: string } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < MIN_IMAGE_DIMENSION || height < MIN_IMAGE_DIMENSION) {
    return { ok: false, error: 'Image has invalid or zero dimensions.' };
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    return {
      ok: false,
      error: `Image dimensions (${width}×${height}) exceed the maximum allowed ${MAX_IMAGE_DIMENSION}×${MAX_IMAGE_DIMENSION} pixels.`,
    };
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    return {
      ok: false,
      error: `Image resolution (${width}×${height}) exceeds the maximum allowed ${MAX_IMAGE_PIXELS.toLocaleString('en-US')} pixels.`,
    };
  }
  return { ok: true };
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    ((bytes[offset + 1] << 16) >>> 0) +
    ((bytes[offset + 2] << 8) >>> 0) +
    bytes[offset + 3]
  );
}

function detectPngDimensions(
  bytes: Uint8Array
): { ok: true; mimeType: 'image/png'; width: number; height: number } | { ok: false; error: string } {
  // Minimum PNG: 8-byte signature + 25-byte IHDR chunk (4 len + 4 type + 13 data + 4 CRC)
  if (bytes.length < 33) {
    return { ok: false, error: 'PNG file is truncated or corrupted.' };
  }
  const ihdrLen = readUint32BE(bytes, 8);
  const isIhdr =
    bytes[12] === 0x49 && // I
    bytes[13] === 0x48 && // H
    bytes[14] === 0x44 && // D
    bytes[15] === 0x52;   // R
  if (ihdrLen !== 13 || !isIhdr) {
    return { ok: false, error: 'PNG file is missing a valid IHDR header.' };
  }

  const width = readUint32BE(bytes, 16);
  const height = readUint32BE(bytes, 20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const validBitDepth = bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
  const validColorType =
    colorType === 0 || colorType === 2 || colorType === 3 || colorType === 4 || colorType === 6;
  if (!validBitDepth || !validColorType) {
    return { ok: false, error: 'PNG header specifies an unsupported bit depth or color type.' };
  }

  const dimCheck = validateDimensions(width, height);
  if (!dimCheck.ok) return dimCheck;

  // Walk chunk boundaries to catch truncated/malformed files without decoding pixels.
  let offset = 8;
  let sawIend = false;
  let chunkCount = 0;
  while (offset + 12 <= bytes.length && chunkCount < 10_000) {
    const chunkLen = readUint32BE(bytes, offset);
    const type0 = bytes[offset + 4];
    const type1 = bytes[offset + 5];
    const type2 = bytes[offset + 6];
    const type3 = bytes[offset + 7];
    const nextOffset = offset + 12 + chunkLen;
    if (nextOffset > bytes.length || nextOffset < offset + 12) {
      return { ok: false, error: 'PNG file is truncated or has a corrupted chunk length.' };
    }
    if (
      type0 === 0x49 && // I
      type1 === 0x45 && // E
      type2 === 0x4e && // N
      type3 === 0x44    // D
    ) {
      sawIend = true;
      break;
    }
    offset = nextOffset;
    chunkCount += 1;
  }
  if (!sawIend) {
    return { ok: false, error: 'PNG file is truncated or missing its IEND marker.' };
  }

  return { ok: true, mimeType: 'image/png', width, height };
}

function detectJpegDimensions(
  bytes: Uint8Array
): { ok: true; mimeType: 'image/jpeg'; width: number; height: number } | { ok: false; error: string } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    return { ok: false, error: 'JPEG file header is invalid or truncated.' };
  }

  let offset = 2;
  let segments = 0;
  while (offset < bytes.length && segments < 10_000) {
    if (bytes[offset] !== 0xff) {
      return { ok: false, error: 'JPEG file structure is corrupted.' };
    }
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.length) {
      return { ok: false, error: 'JPEG file is truncated.' };
    }
    const marker = bytes[offset++];
    // Stuffed zero byte or standalone restart/SOI/TEM markers
    if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    // EOI or Start of Scan before SOF frame header
    if (marker === 0xd9 || marker === 0xda) {
      return { ok: false, error: 'JPEG file is missing frame dimension metadata.' };
    }
    if (offset + 2 > bytes.length) {
      return { ok: false, error: 'JPEG file is truncated inside a marker segment.' };
    }
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) {
      return { ok: false, error: 'JPEG file has a truncated or invalid segment length.' };
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8) {
        return { ok: false, error: 'JPEG frame header is truncated.' };
      }
      const precision = bytes[offset + 2];
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const components = bytes[offset + 7];
      if (precision <= 0 || components <= 0) {
        return { ok: false, error: 'JPEG frame header has invalid sample metadata.' };
      }
      const dimCheck = validateDimensions(width, height);
      if (!dimCheck.ok) return dimCheck;
      return { ok: true, mimeType: 'image/jpeg', width, height };
    }

    offset += segLen;
    segments += 1;
  }

  return { ok: false, error: 'JPEG file is missing a supported Start-of-Frame header.' };
}

function sniffUnsupportedFormat(bytes: Uint8Array): string | null {
  if (bytes.length >= 6) {
    const ascii6 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (ascii6 === 'GIF87a' || ascii6 === 'GIF89a') return 'GIF';
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff === 'RIFF' && webp === 'WEBP') return 'WebP';
    const ftyp = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (ftyp === 'ftyp') return 'HEIC/AVIF';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'BMP';
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) {
    return 'TIFF';
  }
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    return 'PDF';
  }
  const head = Buffer.from(bytes.slice(0, Math.min(bytes.length, 256))).toString('utf8').trimStart();
  if (/^<(?:\?xml|svg)\b/i.test(head)) return 'SVG';
  return null;
}

export function detectImageFormatAndDimensions(
  bytes: Uint8Array
): { ok: true; mimeType: AllowedImageMimeType; width: number; height: number } | { ok: false; error: string } {
  if (!bytes || bytes.length === 0) {
    return { ok: false, error: 'Image file is empty.' };
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: `Image size (${formatByteSize(bytes.length)}) exceeds the maximum allowed ${formatByteSize(MAX_IMAGE_BYTES)} per image.`,
    };
  }

  // PNG magic: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return detectPngDimensions(bytes);
  }

  // JPEG magic: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return detectJpegDimensions(bytes);
  }

  const detectedUnsupported = sniffUnsupportedFormat(bytes);
  if (detectedUnsupported) {
    return {
      ok: false,
      error: `Unsupported image format (${detectedUnsupported}). Only JPEG and PNG images are supported.`,
    };
  }

  return {
    ok: false,
    error: 'Unsupported or unrecognized file content. Only valid JPEG and PNG images are supported.',
  };
}

export function validateBase64Payload(
  raw: unknown
): { ok: true; base64: string; bytes: Buffer } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Image data is missing or not a string.' };
  }
  if (raw.length === 0) {
    return { ok: false, error: 'Image data is empty.' };
  }
  if (raw.length > MAX_BASE64_CHARS_PER_IMAGE) {
    return {
      ok: false,
      error: `Image exceeds the maximum allowed size of ${formatByteSize(MAX_IMAGE_BYTES)} per image.`,
    };
  }
  if (!BASE64_CANONICAL_RE.test(raw)) {
    return { ok: false, error: 'Image data is not valid base64.' };
  }
  const bytes = Buffer.from(raw, 'base64');
  if (bytes.length === 0) {
    return { ok: false, error: 'Decoded image data is empty.' };
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      error: `Image size (${formatByteSize(bytes.length)}) exceeds the maximum allowed ${formatByteSize(MAX_IMAGE_BYTES)} per image.`,
    };
  }
  return { ok: true, base64: raw, bytes };
}

export function validateImageBuffer(params: {
  bytes: Uint8Array;
  name?: unknown;
  declaredMime?: unknown;
  id?: unknown;
}): { ok: true; attachment: TransientImageAttachment } | { ok: false; error: string } {
  const detected = detectImageFormatAndDimensions(params.bytes);
  if (!detected.ok) return detected;

  const declaredNorm = normalizeDeclaredImageMime(params.declaredMime);
  if (declaredNorm !== null) {
    if (!isAllowedImageMimeType(declaredNorm)) {
      return {
        ok: false,
        error: `Unsupported declared image type (${declaredNorm}). Only JPEG and PNG images are supported.`,
      };
    }
    if (declaredNorm !== detected.mimeType) {
      return {
        ok: false,
        error: `Image content (${detected.mimeType}) does not match declared MIME type (${declaredNorm}).`,
      };
    }
  }

  const name = sanitizeImageFilename(params.name, detected.mimeType);
  const rawId = typeof params.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(params.id.trim())
    ? params.id.trim()
    : crypto.randomUUID();
  const base64Data = Buffer.from(params.bytes).toString('base64');

  return {
    ok: true,
    attachment: {
      id: rawId,
      name,
      mimeType: detected.mimeType,
      byteLength: params.bytes.length,
      width: detected.width,
      height: detected.height,
      base64Data,
    },
  };
}

/**
 * Validates untrusted image attachment payloads from the webview.
 * Explicitly ignores any path/uri/filePath fields so callers can never trigger arbitrary file reads.
 */
export function validateIncomingImageAttachments(
  raw: unknown
): { ok: true; attachments: TransientImageAttachment[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, attachments: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'Image attachments must be an array.' };
  }
  if (raw.length === 0) {
    return { ok: true, attachments: [] };
  }
  if (raw.length > MAX_IMAGES_PER_MESSAGE) {
    return {
      ok: false,
      error: `Too many images attached (${raw.length}). You can attach up to ${MAX_IMAGES_PER_MESSAGE} images per message.`,
    };
  }

  const validated: TransientImageAttachment[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `Attachment #${i + 1} is invalid.` };
    }
    const obj = item as Record<string, unknown>;
    const label = typeof obj.name === 'string' && obj.name.trim()
      ? sanitizeImageFilename(obj.name)
      : `image #${i + 1}`;

    const b64 = validateBase64Payload(obj.base64Data);
    if (!b64.ok) {
      return { ok: false, error: `${label}: ${b64.error}` };
    }

    const res = validateImageBuffer({
      bytes: b64.bytes,
      name: obj.name,
      declaredMime: obj.mimeType,
      id: obj.id,
    });
    if (!res.ok) {
      return { ok: false, error: `${label}: ${res.error}` };
    }

    totalBytes += res.attachment.byteLength;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      return {
        ok: false,
        error: `Combined image size (${formatByteSize(totalBytes)}) exceeds the maximum allowed ${formatByteSize(MAX_TOTAL_IMAGE_BYTES)} per message.`,
      };
    }

    validated.push({
      ...res.attachment,
      base64Data: b64.base64,
    });
  }

  return { ok: true, attachments: validated };
}

export function toImageAttachmentMetadata(
  att: ImageAttachmentMetadata | TransientImageAttachment
): ImageAttachmentMetadata {
  return {
    id: att.id,
    name: att.name,
    mimeType: att.mimeType,
    byteLength: att.byteLength,
    width: att.width,
    height: att.height,
  };
}

export function normalizeImageAttachmentMetadataList(
  raw: unknown
): ImageAttachmentMetadata[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ImageAttachmentMetadata[] = [];
  for (const item of raw.slice(0, MAX_IMAGES_PER_MESSAGE)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (!isAllowedImageMimeType(obj.mimeType)) continue;
    const byteLength = Number(obj.byteLength);
    const width = Number(obj.width);
    const height = Number(obj.height);
    if (
      !Number.isFinite(byteLength) ||
      byteLength <= 0 ||
      byteLength > MAX_IMAGE_BYTES ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < MIN_IMAGE_DIMENSION ||
      width > MAX_IMAGE_DIMENSION ||
      height < MIN_IMAGE_DIMENSION ||
      height > MAX_IMAGE_DIMENSION
    ) {
      continue;
    }
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : crypto.randomUUID();
    out.push({
      id,
      name: sanitizeImageFilename(obj.name, obj.mimeType),
      mimeType: obj.mimeType,
      byteLength: Math.round(byteLength),
      width,
      height,
    });
  }
  return out.length > 0 ? out : undefined;
}

export function formatAttachmentSummaryLine(attachments: ImageAttachmentMetadata[]): string {
  return attachments
    .map((a) => {
      const fmt = a.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG';
      return `${a.name} (${fmt}, ${a.width}×${a.height}, ${formatByteSize(a.byteLength)})`;
    })
    .join(', ');
}

export function buildImageTurnPromptNote(attachments: ImageAttachmentMetadata[]): string {
  if (attachments.length === 0) return '';
  const list = attachments
    .map((a, idx) => {
      const fmt = a.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG';
      return `  ${idx + 1}. ${a.name} (${fmt}, ${a.width}×${a.height}, ${formatByteSize(a.byteLength)})`;
    })
    .join('\n');
  return [
    `[AgentBridge Attached Images — ${attachments.length} image${attachments.length === 1 ? '' : 's'} attached to this turn]`,
    list,
    'If you delegate this coding request to Helium, describe all relevant visual details, UI layouts, text, error messages, or requirements visible in the attached image(s) inside helium_instructions.objective and sol_verification.must_verify, because Helium and the reviewer receive only the text task brief.',
  ].join('\n');
}

export function redactImageDataUrls(text: string): string {
  if (!text) return '';
  return text.replace(/data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g, '[redacted-image-data]');
}

/**
 * Checks whether a Codex model supports image inputs based on discovered `inputModalities`.
 * Per Codex app-server protocol schema (`ModelListResponse.json`), omitted `inputModalities`
 * defaults to `["text", "image"]`. Explicitly listed modalities without `"image"` return false.
 */
export function isCodexModelImageCapable(
  modelId: string,
  discoveredCodexModels: DiscoveredModel[]
): boolean {
  const entry = discoveredCodexModels.find(
    (m) => m.id === modelId && (!m.provider || m.provider === 'codex')
  );
  if (!entry || !Array.isArray(entry.inputModalities)) {
    return true;
  }
  return entry.inputModalities.includes('image');
}
