import type { QuotaExhaustionInfo, QuotaPoolId } from '../types.js';

export class QuotaExhaustedError extends Error {
  public readonly details: QuotaExhaustionInfo;

  constructor(details: QuotaExhaustionInfo) {
    super(details.reason);
    this.name = 'QuotaExhaustedError';
    this.details = details;
  }
}

export function isQuotaExhaustedError(err: unknown): err is QuotaExhaustedError {
  return err instanceof QuotaExhaustedError || (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'QuotaExhaustedError' &&
    Boolean((err as { details?: unknown }).details)
  );
}

const CANCELLATION_RE = /\b(cancelled|canceled|interrupted|aborted|abort(?:error)?|turn cancelled by user|reviewer cancelled by user|helium execution was cancelled)\b/i;

export function isCancellationError(err: unknown): boolean {
  if (!err) return false;
  if (isQuotaExhaustedError(err)) return false;
  if (typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return CANCELLATION_RE.test(msg);
}

export function inferQuotaPoolForModel(
  provider: 'codex' | 'antigravity',
  modelId: string
): QuotaPoolId {
  if (provider === 'codex') return 'codex';
  if (/(?:claude|anthropic|sonnet|opus|3p-|gpt-oss)/i.test(modelId)) {
    return 'antigravity_claude';
  }
  return 'antigravity_gemini';
}

const EXPLICIT_QUOTA_STATUS_RE =
  /^(?:RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|QUOTA_EXCEEDED|INSUFFICIENT_QUOTA|TOO_MANY_REQUESTS|USAGE_LIMIT_REACHED)$/i;

const EXPLICIT_QUOTA_CODE_SET = new Set<string | number>([
  429,
  '429',
  -32029,
  '-32029',
  'RESOURCE_EXHAUSTED',
  'RATE_LIMIT_EXCEEDED',
  'QUOTA_EXCEEDED',
  'INSUFFICIENT_QUOTA',
  'TOO_MANY_REQUESTS',
  'usage_limit_reached',
  'rate_limit_exceeded',
  'insufficient_quota',
  'usageLimitExceeded',
]);

const EXPLICIT_QUOTA_MESSAGE_PATTERNS: RegExp[] = [
  /\bresource[_\s-]+exhausted\b/i,
  /\binsufficient[_\s-]+quota\b/i,
  /\bquota[_\s-]+(?:exceeded|exhausted|reached|depleted|limit)\b/i,
  /\b(?:exceeded|exhausted|reached|hit)\s+(?:your\s+|the\s+)?(?:current\s+|api\s+|model\s+|hourly\s+|daily\s+|weekly\s+|5h\s+|5-hour\s+)?(?:quota|usage\s+limit|rate\s+limit)\b/i,
  /\busage[_\s-]+limit[_\s-]+(?:reached|exceeded|hit)\b/i,
  /\brate[_\s-]+limit[_\s-]+(?:exceeded|reached|hit|error)\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\bhttp\s*429\b|\bstatus(?:\s+code)?[:=\s]+429\b|\berror\s*\(?429\)?/i,
  /\bordinary\s+usage\s+is\s+not\s+allowed\b/i,
  /\bcredit\s+balance\s+is\s+too\s+low\b|\bout\s+of\s+credits\b/i,
  /\b(?:model|account)\s+quota\s+(?:is\s+)?(?:full|empty|exhausted|exceeded)\b/i,
  /\blimit\s+will\s+reset\b|\btry\s+again\s+after\s+(?:\d+|your\s+quota)/i,
  /\b(?:individual|free|pro|plus)\s+(?:tier\s+)?quota\s+reached\b/i,
];

function parseDurationToMs(text: string): number | null {
  let totalMs = 0;
  let matched = false;

  const dayRe = /(\d+(?:\.\d+)?)\s*(?:d|day|days)\b/gi;
  const hourRe = /(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)\b/gi;
  const minRe = /(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)\b/gi;
  const secRe = /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/gi;

  for (const [re, mult] of [
    [dayRe, 86_400_000],
    [hourRe, 3_600_000],
    [minRe, 60_000],
    [secRe, 1_000],
  ] as Array<[RegExp, number]>) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val >= 0) {
        totalMs += val * mult;
        matched = true;
      }
    }
  }

  return matched && totalMs > 0 ? Math.round(totalMs) : null;
}

export function parseRetryMetadata(
  text: string,
  nowMs = Date.now()
): { retryAfterMs: number | null; resetsAtIso: string | null } {
  if (!text) return { retryAfterMs: null, resetsAtIso: null };

  let retryAfterMs: number | null = null;
  let resetsAtIso: string | null = null;

  // 1. ISO timestamp in reset hints
  const isoMatch = text.match(
    /(?:reset(?:s)?(?:\s+at)?|retry(?:\s+at|\s+after)?|available\s+at)[:=\s]+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i
  );
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1]);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      resetsAtIso = new Date(parsed).toISOString();
      retryAfterMs = parsed - nowMs;
      return { retryAfterMs, resetsAtIso };
    }
  }

  // 2. Retry-After header style (seconds)
  const retryHeader = text.match(/retry[-_\s]?after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|m|min|mins|h|hr|hours)?/i);
  if (retryHeader) {
    const n = Number(retryHeader[1]);
    const unit = (retryHeader[2] || 's').toLowerCase();
    if (Number.isFinite(n) && n > 0) {
      const mult =
        unit === 'ms'
          ? 1
          : unit.startsWith('h')
            ? 3_600_000
            : unit.startsWith('m')
              ? 60_000
              : 1_000;
      retryAfterMs = Math.round(n * mult);
      resetsAtIso = new Date(nowMs + retryAfterMs).toISOString();
      return { retryAfterMs, resetsAtIso };
    }
  }

  // 3. Natural phrasing: "try again in 15m 30s", "resets in 2 hours", "quota resets in 45 minutes"
  const phraseMatch = text.match(
    /(?:try\s+again\s+in|retry\s+in|reset(?:s)?\s+in|back\s+in|wait)\s+([0-9.\s]+(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)(?:[\s,and]+[0-9.\s]+(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?))*)/i
  );
  if (phraseMatch) {
    const durMs = parseDurationToMs(phraseMatch[1]);
    if (durMs) {
      retryAfterMs = durMs;
      resetsAtIso = new Date(nowMs + durMs).toISOString();
    }
  }

  return { retryAfterMs, resetsAtIso };
}

function extractStructuredReset(
  data: Record<string, unknown> | null | undefined,
  nowMs: number,
  depth = 0
): { retryAfterMs: number | null; resetsAtIso: string | null } {
  if (!data || typeof data !== 'object' || depth > 3) {
    return { retryAfterMs: null, resetsAtIso: null };
  }

  const rawResetUnix =
    data.resetsAt ??
    data.resets_at ??
    data.resetAt ??
    data.reset_at ??
    data.resetTime ??
    data.reset_time;
  if (typeof rawResetUnix === 'number' && Number.isFinite(rawResetUnix)) {
    const ms = rawResetUnix > 1e12 ? rawResetUnix : rawResetUnix * 1000;
    if (ms > nowMs) {
      return { retryAfterMs: Math.round(ms - nowMs), resetsAtIso: new Date(ms).toISOString() };
    }
  } else if (typeof rawResetUnix === 'string') {
    const parsed = Date.parse(rawResetUnix);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return { retryAfterMs: Math.round(parsed - nowMs), resetsAtIso: new Date(parsed).toISOString() };
    }
  }

  const rawRetrySec =
    data.retryAfterSeconds ??
    data.retry_after_seconds ??
    data.retryAfter ??
    data.retry_after;
  if (typeof rawRetrySec === 'number' && Number.isFinite(rawRetrySec) && rawRetrySec > 0) {
    const ms = Math.round(rawRetrySec * 1000);
    return { retryAfterMs: ms, resetsAtIso: new Date(nowMs + ms).toISOString() };
  }

  const rawRetryMs = data.retryAfterMs ?? data.retry_after_ms;
  if (typeof rawRetryMs === 'number' && Number.isFinite(rawRetryMs) && rawRetryMs > 0) {
    const ms = Math.round(rawRetryMs);
    return { retryAfterMs: ms, resetsAtIso: new Date(nowMs + ms).toISOString() };
  }

  for (const key of ['error', 'data', 'details', 'additionalDetails', 'codexErrorInfo']) {
    const nested = data[key];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const found = extractStructuredReset(nested as Record<string, unknown>, nowMs, depth + 1);
      if (found.retryAfterMs !== null || found.resetsAtIso !== null) {
        return found;
      }
    }
  }

  return { retryAfterMs: null, resetsAtIso: null };
}

function collectStructuredQuotaCode(
  value: unknown,
  depth = 0
): string | number | null {
  if (value === undefined || value === null || depth > 4) return null;
  if (typeof value === 'number' || typeof value === 'string') {
    if (EXPLICIT_QUOTA_CODE_SET.has(value) || EXPLICIT_QUOTA_STATUS_RE.test(value.toString().trim())) {
      return value;
    }
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) return null;

  const obj = value as Record<string, unknown>;
  for (const key of [
    'code',
    'status',
    'statusCode',
    'status_code',
    'httpStatusCode',
    'http_status_code',
    'responseStatusCode',
    'response_status_code',
    'error_code',
    'errorCode',
    'type',
    'reason',
  ]) {
    if (obj[key] !== undefined && obj[key] !== null) {
      const matched = collectStructuredQuotaCode(obj[key], depth + 1);
      if (matched !== null) return matched;
    }
  }

  for (const key of [
    'codexErrorInfo',
    'error',
    'data',
    'details',
    'additionalDetails',
    'responseError',
    'httpConnectionFailed',
    'responseTooManyFailedAttempts',
  ]) {
    if (obj[key] && typeof obj[key] === 'object') {
      const matched = collectStructuredQuotaCode(obj[key], depth + 1);
      if (matched !== null) return matched;
    }
  }

  // Handle discriminated union objects like { httpConnectionFailed: { httpStatusCode: 429 } }
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const matched = collectStructuredQuotaCode(val, depth + 1);
      if (matched !== null) return matched;
    }
  }

  return null;
}

function summarizeReason(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 260 ? `${cleaned.slice(0, 257)}...` : cleaned;
}

export function classifyQuotaError(params: {
  message?: string;
  stderr?: string;
  status?: string;
  code?: number | string | null;
  data?: Record<string, unknown> | null;
  provider: 'codex' | 'antigravity';
  poolId: QuotaPoolId;
  nowMs?: number;
}): QuotaExhaustionInfo | null {
  const nowMs = params.nowMs ?? Date.now();
  const combined = [params.status, params.message, params.stderr]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n');

  if (params.status && /^(?:SUCCESS|OK|COMPLETED)$/i.test(params.status.trim())) {
    return null;
  }

  if (CANCELLATION_RE.test(params.status || '') || CANCELLATION_RE.test(params.message || '')) {
    return null;
  }

  const statusTrimmed = (params.status || '').trim();
  const structuredCodeMatch =
    collectStructuredQuotaCode(params.code) ??
    collectStructuredQuotaCode(statusTrimmed || null) ??
    collectStructuredQuotaCode(params.data);

  const isCodeMatch = structuredCodeMatch !== null;
  const isMessageMatch = EXPLICIT_QUOTA_MESSAGE_PATTERNS.some((re) => re.test(combined));

  if (!isCodeMatch && !isMessageMatch) {
    return null;
  }

  const structured = extractStructuredReset(params.data, nowMs);
  const parsedFromText = parseRetryMetadata(combined, nowMs);

  const retryAfterMs = structured.retryAfterMs ?? parsedFromText.retryAfterMs;
  const resetsAtIso = structured.resetsAtIso ?? parsedFromText.resetsAtIso;

  return {
    poolId: params.poolId,
    provider: params.provider,
    reason: summarizeReason(
      params.message || params.stderr || params.status || (structuredCodeMatch !== null ? `Error ${structuredCodeMatch}` : ''),
      `${params.provider} quota or rate limit exceeded`
    ),
    resetsAtIso,
    retryAfterMs,
    statusCode: structuredCodeMatch ?? (statusTrimmed || null),
  };
}
