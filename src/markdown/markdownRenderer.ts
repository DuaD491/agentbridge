import MarkdownIt from 'markdown-it';

const SAFE_PROTOCOL_RE = /^(?:https?|mailto):/i;
const SAFE_LANG_RE = /^[a-zA-Z0-9_-]{1,32}$/;

export type ShellFamily = 'bash' | 'sh' | 'zsh' | 'posix' | 'powershell' | 'cmd';
export type CodeExecutionMode = 'single' | 'multi_single_line' | 'multiline' | 'ambiguous';

export interface MarkdownRenderOptions {
  codeBlockActions?: boolean;
  fileLinks?: boolean;
  sessionId?: string;
  entryId?: string;
}

export interface ParsedCodeBlock {
  index: number;
  rawInfo: string;
  lang: string;
  content: string;
  commandText: string;
  isShell: boolean;
  shellFamily: ShellFamily | null;
  shellLabel: string | null;
  isTranscript: boolean;
  hasControlChars: boolean;
  controlCharReason: string | null;
  executable: boolean;
  commandCount: number;
  executionMode: CodeExecutionMode | null;
  requiresPreviewConfirm: boolean;
  canDirectPaste: boolean;
  ambiguousReason: string | null;
  nonExecutableReason: string | null;
}

export interface ParsedFileRef {
  raw: string;
  display: string;
  line: number | null;
  column: number | null;
  source: 'markdown_link' | 'inline_code' | 'plain_text';
}

const SHELL_LANG_MAP = new Map<string, { family: ShellFamily; label: string }>([
  ['bash', { family: 'bash', label: 'Bash' }],
  ['sh', { family: 'sh', label: 'sh' }],
  ['zsh', { family: 'zsh', label: 'zsh' }],
  ['shell', { family: 'posix', label: 'Shell' }],
  ['shellscript', { family: 'posix', label: 'Shell' }],
  ['shell-script', { family: 'posix', label: 'Shell' }],
  ['powershell', { family: 'powershell', label: 'PowerShell' }],
  ['pwsh', { family: 'powershell', label: 'PowerShell' }],
  ['ps1', { family: 'powershell', label: 'PowerShell' }],
  ['ps', { family: 'powershell', label: 'PowerShell' }],
  ['cmd', { family: 'cmd', label: 'CMD' }],
  ['bat', { family: 'cmd', label: 'CMD' }],
  ['batch', { family: 'cmd', label: 'CMD' }],
  ['dos', { family: 'cmd', label: 'CMD' }],
]);

const KNOWN_FILE_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts',
  'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'json5',
  'md', 'mdx', 'markdown', 'txt', 'rst', 'adoc',
  'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties',
  'css', 'scss', 'sass', 'less',
  'html', 'htm', 'xml', 'svg',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'cmd', 'bat',
  'py', 'pyi', 'rs', 'go', 'java', 'kt', 'kts', 'scala', 'rb', 'php', 'lua', 'pl', 'r',
  'c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'hxx', 'cs', 'fs', 'swift', 'm', 'mm',
  'sql', 'graphql', 'gql', 'proto', 'prisma',
  'dockerfile', 'makefile', 'gitignore', 'gitattributes', 'vscodeignore', 'editorconfig',
  'lock', 'vsix', 'log', 'csv', 'tsv', 'wasm',
]);

const KNOWN_EXTENSIONLESS_FILES = new Set([
  'README', 'LICENSE', 'CHANGELOG', 'CONTRIBUTING', 'Makefile', 'Dockerfile', 'Procfile',
  'Jenkinsfile', 'Vagrantfile', 'Gemfile', 'Rakefile', 'AUTHORS', 'NOTICE',
]);

const PROSE_JS_NAMES = new Set([
  'node.js', 'next.js', 'react.js', 'vue.js', 'nuxt.js', 'express.js', 'd3.js',
  'three.js', 'chart.js', 'socket.io', 'angular.js', 'svelte.js', 'solid.js',
]);

const DOMAIN_TLDS = new Set([
  'com', 'org', 'net', 'io', 'dev', 'app', 'edu', 'gov', 'co', 'uk', 'de', 'fr',
  'ai', 'gg', 'me', 'tv', 'info', 'biz', 'xyz', 'cloud', 'site', 'online',
]);

/**
 * Strict allowlist for Markdown link targets.
 * Blocks javascript:, vbscript:, data:, command:, vscode:, file:, blob:,
 * protocol-relative (//) URLs, and whitespace/control-char obfuscation.
 */
export function isSafeHref(rawHref: string): boolean {
  if (typeof rawHref !== 'string') return false;
  // Strip ASCII whitespace & control characters before inspecting scheme
  const normalized = rawHref.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!normalized) return false;
  if (normalized.startsWith('//')) return false;
  // Relative anchor links (#section) are safe inside the document
  if (normalized.startsWith('#')) return true;
  return SAFE_PROTOCOL_RE.test(normalized);
}

/**
 * Detects hidden/dangerous control sequences and invisible bidi/zero-width
 * characters that could hide or alter terminal commands.
 */
export function detectHiddenControlChars(text: string): string | null {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // Allow tab (0x09), LF (0x0A), CR (0x0D)
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code === 0x1b) {
      return 'Contains ANSI/ESC control sequence (\\x1b).';
    }
    if (code < 0x20 || code === 0x7f) {
      return `Contains hidden control character (0x${code.toString(16).padStart(2, '0')}).`;
    }
    if (code >= 0x80 && code <= 0x9f) {
      return `Contains C1 control character (0x${code.toString(16).padStart(2, '0')}).`;
    }
    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c
    ) {
      return `Contains hidden bidirectional override character (U+${code.toString(16).toUpperCase().padStart(4, '0')}).`;
    }
    if (
      (code >= 0x200b && code <= 0x200d) ||
      code === 0x2060 ||
      code === 0xfeff
    ) {
      return `Contains hidden zero-width character (U+${code.toString(16).toUpperCase().padStart(4, '0')}).`;
    }
  }
  return null;
}

export function normalizeShellCommandText(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '');
}

function isPosixPromptLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (/^\$\s+\S/.test(trimmed)) return true;
  if (/^%\s+\S/.test(trimmed)) return true;
  if (/^(?:\([^)]+\)\s*)?[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[^$#%]*[$#%]\s+\S/.test(trimmed)) return true;
  return false;
}

function isPowerShellPromptLine(line: string): boolean {
  const trimmed = line.trimStart();
  return /^PS(?:\s+[A-Za-z]:\\[^>]*|\s+\/[^>]*)?>\s*/.test(trimmed);
}

function isCmdPromptLine(line: string): boolean {
  const trimmed = line.trimStart();
  return /^[A-Za-z]:\\[^>]*>\s*\S/.test(trimmed);
}

export function looksLikeTranscript(commandText: string, shellFamily: ShellFamily): boolean {
  const nonEmptyLines = commandText
    .split('\n')
    .filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0) return false;
  const first = nonEmptyLines[0];

  if (shellFamily === 'powershell') {
    return isPowerShellPromptLine(first);
  }
  if (shellFamily === 'cmd') {
    return isCmdPromptLine(first);
  }
  // POSIX family
  if (isPosixPromptLine(first)) return true;
  // Also catch multi-line snippets where a line uses a prompt marker mixed with output
  if (nonEmptyLines.length >= 2) {
    let promptCount = 0;
    for (const l of nonEmptyLines) {
      if (isPosixPromptLine(l)) promptCount++;
    }
    if (promptCount >= 1 && promptCount < nonEmptyLines.length) return true;
  }
  return false;
}

function isCommentLine(line: string, shellFamily: ShellFamily): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (shellFamily === 'cmd') {
    return /^rem(\s|$)/i.test(trimmed) || trimmed.startsWith('::');
  }
  return trimmed.startsWith('#');
}

function analyzeShellCommands(commandText: string, shellFamily: ShellFamily): {
  commandCount: number;
  executionMode: CodeExecutionMode;
  requiresPreviewConfirm: boolean;
  canDirectPaste: boolean;
  ambiguousReason: string | null;
} {
  const lines = commandText.split('\n');
  const hasNewline = commandText.includes('\n');
  const nonCommentLines = lines.filter((l) => !isCommentLine(l, shellFamily));
  const hasComments = lines.some((l) => l.trim().length > 0 && isCommentLine(l, shellFamily));

  // Quote- and escape-aware scan for chaining operators & unclosed quotes
  let inSingle = false;
  let inDouble = false;
  let chainCount = 0;
  let hasBackgroundAmp = false;
  let hasHereDoc = false;
  let hasTrailingContinuation = false;

  const isEscapeChar = (ch: string) =>
    shellFamily === 'powershell' ? ch === '`' : shellFamily === 'cmd' ? ch === '^' : ch === '\\';

  for (let i = 0; i < commandText.length; i++) {
    const ch = commandText[i];
    const next = commandText[i + 1] || '';

    if (inSingle) {
      if (shellFamily === 'powershell' && ch === "'" && next === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }

    if (inDouble) {
      if (isEscapeChar(ch) && i + 1 < commandText.length && shellFamily !== 'cmd') {
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    // Outside quotes
    if (isEscapeChar(ch) && next === '\n') {
      hasTrailingContinuation = true;
      i++;
      continue;
    }
    if (isEscapeChar(ch) && i + 1 < commandText.length && ch !== '\n') {
      i++;
      continue;
    }

    if (ch === "'") {
      if (shellFamily !== 'cmd') inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === '#') {
      if (shellFamily !== 'cmd') {
        while (i < commandText.length && commandText[i] !== '\n') i++;
        continue;
      }
    }

    if (ch === ';') {
      chainCount++;
      continue;
    }
    if (ch === '&' && next === '&') {
      chainCount++;
      i++;
      continue;
    }
    if (ch === '|' && next === '|') {
      chainCount++;
      i++;
      continue;
    }
    if (ch === '<' && next === '<' && shellFamily !== 'cmd' && shellFamily !== 'powershell') {
      hasHereDoc = true;
      i++;
      continue;
    }
    if (ch === '&' && next !== '&' && shellFamily !== 'cmd') {
      const prev = commandText[i - 1] || '';
      if (prev !== '>' && prev !== '<' && next !== '>') {
        hasBackgroundAmp = true;
      }
    }
    if (ch === '&' && next !== '&' && shellFamily === 'cmd') {
      chainCount++;
    }
  }

  const trimmedAll = commandText.trim();
  const endsWithCont =
    (shellFamily === 'powershell' && /`$/.test(trimmedAll)) ||
    (shellFamily === 'cmd' && /\^$/.test(trimmedAll)) ||
    ((shellFamily === 'bash' || shellFamily === 'sh' || shellFamily === 'zsh' || shellFamily === 'posix') &&
      /(?<!\\)\\$/.test(trimmedAll));

  const riskyPatterns: Array<[RegExp, string]> = [
    [/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:bash|sh|zsh|dash)\b/i, 'Pipes remote download directly into a shell.'],
    [/\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(?:iex|invoke-expression)\b/i, 'Pipes remote download into Invoke-Expression.'],
    [/\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i, 'Recursive forced delete command.'],
    [/\bremove-item\b[^\n]*-recurse/i, 'Recursive delete command.'],
    [/\b(?:del|erase|rmdir|rd)\s+\/s\b/i, 'Recursive Windows delete command.'],
    [/\b(?:sudo|doas)\b/i, 'Requests elevated privileges.'],
    [/\beval\s+/i, 'Dynamic eval execution.'],
    [/\bmkfs\b|\bdd\s+if=/i, 'Low-level disk operation.'],
    [/\bstart-process\b[^\n]*-verb\s+runas/i, 'Requests elevated PowerShell privileges.'],
  ];
  let ambiguousReason: string | null = null;
  if (inSingle || inDouble) {
    ambiguousReason = 'Contains unclosed quote.';
  } else if (hasHereDoc) {
    ambiguousReason = 'Contains heredoc input.';
  } else if (hasTrailingContinuation || endsWithCont) {
    ambiguousReason = 'Contains line continuation.';
  } else if (hasBackgroundAmp) {
    ambiguousReason = 'Starts a background process (&).';
  } else {
    for (const [re, msg] of riskyPatterns) {
      if (re.test(commandText)) {
        ambiguousReason = msg;
        break;
      }
    }
  }

  const commandCount = Math.max(nonCommentLines.length, 1) + (hasNewline ? 0 : chainCount);
  if (hasNewline) {
    const lineCount = nonCommentLines.length;
    const totalCmds = Math.max(lineCount, 1) + (lineCount === 1 ? chainCount : 0);
    return {
      commandCount: totalCmds,
      executionMode: ambiguousReason ? 'ambiguous' : 'multiline',
      requiresPreviewConfirm: true,
      canDirectPaste: false,
      ambiguousReason: ambiguousReason || (hasComments ? 'Contains comments and multiple lines.' : null),
    };
  }

  if (ambiguousReason) {
    return {
      commandCount,
      executionMode: 'ambiguous',
      requiresPreviewConfirm: true,
      canDirectPaste: true,
      ambiguousReason,
    };
  }

  if (chainCount > 0) {
    return {
      commandCount: chainCount + 1,
      executionMode: 'multi_single_line',
      requiresPreviewConfirm: true,
      canDirectPaste: true,
      ambiguousReason: null,
    };
  }

  return {
    commandCount: 1,
    executionMode: 'single',
    requiresPreviewConfirm: false,
    canDirectPaste: true,
    ambiguousReason: null,
  };
}

export function classifyCodeBlock(index: number, rawInfo: string, content: string): ParsedCodeBlock {
  const trimmedInfo = (rawInfo || '').trim();
  const langToken = trimmedInfo.split(/\s+/)[0] || '';
  const lang = SAFE_LANG_RE.test(langToken) ? langToken : '';
  const shellMeta = lang ? SHELL_LANG_MAP.get(lang.toLowerCase()) ?? null : null;
  const commandText = normalizeShellCommandText(content);

  if (!shellMeta) {
    return {
      index,
      rawInfo: trimmedInfo,
      lang,
      content,
      commandText,
      isShell: false,
      shellFamily: null,
      shellLabel: null,
      isTranscript: false,
      hasControlChars: false,
      controlCharReason: null,
      executable: false,
      commandCount: 0,
      executionMode: null,
      requiresPreviewConfirm: false,
      canDirectPaste: false,
      ambiguousReason: null,
      nonExecutableReason: lang ? `Non-shell code (${lang}).` : 'Unmarked code block.',
    };
  }

  const controlCharReason = detectHiddenControlChars(commandText);
  if (controlCharReason) {
    return {
      index,
      rawInfo: trimmedInfo,
      lang,
      content,
      commandText,
      isShell: true,
      shellFamily: shellMeta.family,
      shellLabel: shellMeta.label,
      isTranscript: false,
      hasControlChars: true,
      controlCharReason,
      executable: false,
      commandCount: 0,
      executionMode: null,
      requiresPreviewConfirm: true,
      canDirectPaste: false,
      ambiguousReason: null,
      nonExecutableReason: controlCharReason,
    };
  }

  if (!commandText.trim()) {
    return {
      index,
      rawInfo: trimmedInfo,
      lang,
      content,
      commandText,
      isShell: true,
      shellFamily: shellMeta.family,
      shellLabel: shellMeta.label,
      isTranscript: false,
      hasControlChars: false,
      controlCharReason: null,
      executable: false,
      commandCount: 0,
      executionMode: null,
      requiresPreviewConfirm: false,
      canDirectPaste: false,
      ambiguousReason: null,
      nonExecutableReason: 'Snippet is empty.',
    };
  }

  const nonCommentLines = commandText.split('\n').filter((l) => !isCommentLine(l, shellMeta.family));
  if (nonCommentLines.length === 0) {
    return {
      index,
      rawInfo: trimmedInfo,
      lang,
      content,
      commandText,
      isShell: true,
      shellFamily: shellMeta.family,
      shellLabel: shellMeta.label,
      isTranscript: false,
      hasControlChars: false,
      controlCharReason: null,
      executable: false,
      commandCount: 0,
      executionMode: null,
      requiresPreviewConfirm: false,
      canDirectPaste: false,
      ambiguousReason: null,
      nonExecutableReason: 'Snippet contains comments only.',
    };
  }

  if (looksLikeTranscript(commandText, shellMeta.family)) {
    return {
      index,
      rawInfo: trimmedInfo,
      lang,
      content,
      commandText,
      isShell: true,
      shellFamily: shellMeta.family,
      shellLabel: shellMeta.label,
      isTranscript: true,
      hasControlChars: false,
      controlCharReason: null,
      executable: false,
      commandCount: 0,
      executionMode: null,
      requiresPreviewConfirm: false,
      canDirectPaste: false,
      ambiguousReason: null,
      nonExecutableReason: 'Looks like a terminal transcript with prompts/output.',
    };
  }

  const analysis = analyzeShellCommands(commandText, shellMeta.family);
  return {
    index,
    rawInfo: trimmedInfo,
    lang,
    content,
    commandText,
    isShell: true,
    shellFamily: shellMeta.family,
    shellLabel: shellMeta.label,
    isTranscript: false,
    hasControlChars: false,
    controlCharReason: null,
    executable: true,
    commandCount: analysis.commandCount,
    executionMode: analysis.executionMode,
    requiresPreviewConfirm: analysis.requiresPreviewConfirm,
    canDirectPaste: analysis.canDirectPaste,
    ambiguousReason: analysis.ambiguousReason,
    nonExecutableReason: null,
  };
}

/**
 * Extracts all fenced and indented code blocks in exact render order using the
 * same markdown-it parser as renderSafeMarkdown.
 */
export function extractCodeBlocks(markdown: string): ParsedCodeBlock[] {
  if (!markdown) return [];
  const tokens = baseMarkdownParser.parse(String(markdown), {});
  const blocks: ParsedCodeBlock[] = [];
  for (const token of tokens) {
    if (token.type === 'fence') {
      blocks.push(classifyCodeBlock(blocks.length, token.info || '', token.content));
    } else if (token.type === 'code_block') {
      blocks.push(classifyCodeBlock(blocks.length, '', token.content));
    }
  }
  return blocks;
}

/**
 * Splits optional line/column suffixes (#L42, #L42C5, #L42-L50, :42, :42:5, (42,5))
 * from a file reference while preserving Windows drive letters (C:\...).
 */
export function extractFileLocation(raw: string): {
  pathPart: string;
  line: number | null;
  column: number | null;
} {
  let pathPart = String(raw || '').trim();
  let line: number | null = null;
  let column: number | null = null;

  // Fragment anchor: #L42, #L42C5, #L42-L50, #L42:5, #42
  const hashIdx = pathPart.indexOf('#');
  if (hashIdx > 0) {
    const frag = pathPart.slice(hashIdx + 1);
    const lMatch = frag.match(/^L(\d+)(?:[C:](\d+))?(?:-L?\d+(?:[C:]\d+)?)?$/i);
    if (lMatch) {
      line = Number.parseInt(lMatch[1], 10);
      column = lMatch[2] ? Number.parseInt(lMatch[2], 10) : null;
      pathPart = pathPart.slice(0, hashIdx);
      return { pathPart, line, column };
    }
    const numMatch = frag.match(/^(\d+)$/);
    if (numMatch) {
      line = Number.parseInt(numMatch[1], 10);
      pathPart = pathPart.slice(0, hashIdx);
      return { pathPart, line, column };
    }
  }

  // :line:col first (greedy .* would otherwise swallow :line into pathPart)
  const colonColMatch = pathPart.match(/^(.*[^:]):(\d+):(\d+)$/);
  if (colonColMatch && !/^[A-Za-z]$/.test(colonColMatch[1])) {
    pathPart = colonColMatch[1];
    line = Number.parseInt(colonColMatch[2], 10);
    column = Number.parseInt(colonColMatch[3], 10);
    return { pathPart, line, column };
  }

  // :line (do not match Windows drive prefix like C:\)
  const colonMatch = pathPart.match(/^(.*[^:]):(\d+)$/);
  if (colonMatch && !/^[A-Za-z]$/.test(colonMatch[1])) {
    pathPart = colonMatch[1];
    line = Number.parseInt(colonMatch[2], 10);
    column = null;
    return { pathPart, line, column };
  }

  // (line) or (line,col)
  const parenMatch = pathPart.match(/^(.*)\((\d+)(?:,\s*(\d+))?\)$/);
  if (parenMatch && parenMatch[1].length > 0) {
    pathPart = parenMatch[1];
    line = Number.parseInt(parenMatch[2], 10);
    column = parenMatch[3] ? Number.parseInt(parenMatch[3], 10) : null;
  }

  return { pathPart, line, column };
}

/**
 * Checks whether a Markdown link destination looks like a local file reference
 * (never allows unsafe executable schemes or remote/UNC hosts).
 */
export function isLikelyLocalFileLink(rawHref: string): boolean {
  if (typeof rawHref !== 'string') return false;
  if (/[\u0000-\u001f\u007f]/.test(rawHref)) return false;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (isSafeHref(trimmed)) return false;

  // Block protocol-relative //server/share and UNC paths \\server\share
  if (trimmed.startsWith('//') || trimmed.startsWith('\\\\')) return false;

  // Allow file: only with empty or localhost host (never file://evil.com/...)
  if (/^file:/i.test(trimmed)) {
    return /^file:\/\/(?:localhost)?\//i.test(trimmed);
  }

  // Reject any other explicit URI scheme (javascript:, data:, command:, vscode:, etc.)
  // while permitting Windows drive letters (C:/ or C:\).
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return false;
  }

  return true;
}

function hasPathSeparator(p: string): boolean {
  return p.includes('/') || p.includes('\\');
}

function looksLikeCodeOrCommand(text: string): boolean {
  if (/[\r\n\t]/.test(text)) return true;
  if (/[;|&$=<>`{}^*?!]/.test(text)) return true;
  if (/\s--?[a-zA-Z]/.test(text)) return true;
  if (/\(\s*\)/.test(text)) return true;
  // Two or more unescaped spaces usually indicate a command like "npm run build"
  const unescaped = text.replace(/\\ /g, '_');
  if (unescaped.split(' ').length >= 3) return true;
  if (/\s/.test(unescaped) && !hasPathSeparator(unescaped)) return true;
  return false;
}

function isPlausibleFilePath(rawCandidate: string, hasExplicitLocation: boolean): boolean {
  const { pathPart } = extractFileLocation(rawCandidate);
  if (!pathPart || pathPart.length > 300) return false;
  if (/[\u0000-\u001f\u007f]/.test(pathPart)) return false;
  if (pathPart.startsWith('//') || pathPart.startsWith('\\\\')) return false;
  if (/^file:/i.test(pathPart)) {
    return /^file:\/\/(?:localhost)?\//i.test(pathPart);
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(pathPart) && !/^[A-Za-z]:[\\/]/.test(pathPart)) {
    return false;
  }
  if (looksLikeCodeOrCommand(pathPart)) return false;

  const isWinAbs = /^[A-Za-z]:[\\/]/.test(pathPart);
  const isPosixAbs = pathPart.startsWith('/');
  const hasSep = hasPathSeparator(pathPart);

  // Extract basename after normalizing escaped spaces
  const norm = pathPart.replace(/\\ /g, ' ');
  const trimmed = norm.replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  const parts = trimmed.split(/[\\/]/);
  const base = parts[parts.length - 1] || '';
  if (!base || base === '.' || base === '..') return false;

  // Must not look like a pure version number or decimal
  if (/^v?\d+(?:\.\d+)+$/i.test(base)) return false;

  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1).toLowerCase();
    // Avoid bare prose tokens like Node.js or domain names like example.com
    if (!hasSep && !hasExplicitLocation) {
      if (PROSE_JS_NAMES.has(base.toLowerCase())) return false;
      if (DOMAIN_TLDS.has(ext) && !KNOWN_FILE_EXTS.has(ext)) return false;
      if (ext === 'js' && /^[A-Z]/.test(base) && !/^[A-Z0-9_]+$/.test(base.slice(0, dotIdx))) {
        return false;
      }
      if (!KNOWN_FILE_EXTS.has(ext)) return false;
    } else if (hasSep && !isWinAbs && !isPosixAbs) {
      // Relative path with separator: ensure ext looks alphanumeric or has explicit line
      if (!/^[a-zA-Z0-9_-]{1,16}$/.test(ext) && !hasExplicitLocation) return false;
    }
    return true;
  }

  // Extensionless filename
  if (KNOWN_EXTENSIONLESS_FILES.has(base)) return true;
  if (hasSep && hasExplicitLocation) return true;
  if (isWinAbs && base.length > 0) return true;
  // Require at least two segments for extensionless POSIX absolute paths (avoids </script>, /etc, /a)
  if (isPosixAbs && parts.filter(Boolean).length >= 2) return true;
  // Relative dotfiles like .gitignore, .env.example (dotIdx === 0)
  if (base.startsWith('.') && base.length > 1) {
    const name = base.slice(1).toLowerCase();
    if (KNOWN_FILE_EXTS.has(name) || hasSep || hasExplicitLocation) return true;
  }
  return false;
}

export function parseFileRefFromRaw(
  raw: string,
  source: 'markdown_link' | 'inline_code' | 'plain_text'
): ParsedFileRef | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const { pathPart, line, column } = extractFileLocation(trimmed);
  if (!pathPart) return null;

  if (source === 'markdown_link') {
    if (!isLikelyLocalFileLink(trimmed)) return null;
    return { raw: trimmed, display: trimmed, line, column, source };
  }

  const hasLoc = line !== null;
  if (!isPlausibleFilePath(trimmed, hasLoc)) return null;
  return { raw: trimmed, display: trimmed, line, column, source };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildFileRefButtonHtml(
  ref: ParsedFileRef,
  innerHtml: string,
  extraClass = '',
  env?: RenderEnv
): string {
  const cls = extraClass ? `md-file-ref ${extraClass}` : 'md-file-ref';
  const lineAttr = ref.line !== null ? ` data-file-line="${ref.line}"` : '';
  const colAttr = ref.column !== null ? ` data-file-col="${ref.column}"` : '';
  const sidAttr = env?.options?.sessionId ? ` data-session-id="${escapeHtmlAttr(env.options.sessionId)}"` : '';
  const eidAttr = env?.options?.entryId ? ` data-entry-id="${escapeHtmlAttr(env.options.entryId)}"` : '';
  const locSuffix =
    ref.line !== null ? `:${ref.line}${ref.column !== null ? `:${ref.column}` : ''}` : '';
  const title = `Open ${ref.display}${locSuffix && !ref.display.endsWith(locSuffix) ? locSuffix : ''} in editor`;
  return (
    `<button type="button" class="${cls}"` +
    ` data-file-ref="${escapeHtmlAttr(ref.raw)}"` +
    lineAttr +
    colAttr +
    sidAttr +
    eidAttr +
    ` title="${escapeHtmlAttr(title)}"` +
    ` aria-label="${escapeHtmlAttr(title)}">` +
    `${innerHtml}</button>`
  );
}

// Matches URLs first (to skip them), then Windows/POSIX/relative/bare file paths with optional line/col/anchor
const PLAIN_TEXT_TOKEN_RE =
  /(?:https?|mailto|ftp|ssh):\/\/[^\s<>"'`]+|mailto:[^\s<>"'`]+|\\\\[^\s<>"'`]+|\/\/[A-Za-z0-9._-]+[^\s<>"'`]*|file:\/\/[^\s<>"'`]+|[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]+(?:#L\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?|:\d+(?::\d+)?)?|\.?\.?\/(?:[A-Za-z0-9._@+%-]|\\ )+(?:\/(?:[A-Za-z0-9._@+%-]|\\ )+)*(?:#L\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?|:\d+(?::\d+)?)?|(?:[A-Za-z0-9._@+%-]+\/)+(?:[A-Za-z0-9._@+%-]|\\ )+(?:#L\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?|:\d+(?::\d+)?)?|[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}(?:#L\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?|:\d+(?::\d+)?)?|\b(?:README|LICENSE|CHANGELOG|CONTRIBUTING|Makefile|Dockerfile)\b(?:#L\d+(?:[C:]\d+)?(?:-L?\d+(?:[C:]\d+)?)?|:\d+(?::\d+)?)?/g;

function renderPlainTextWithFileRefs(text: string, env: RenderEnv): string {
  PLAIN_TEXT_TOKEN_RE.lastIndex = 0;
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = PLAIN_TEXT_TOKEN_RE.exec(text)) !== null) {
    const start = match.index;
    const rawMatch = match[0];

    // Emit preceding plain text
    if (start > lastIndex) {
      result += escapeHtmlText(text.slice(lastIndex, start));
    }

    // Never linkify URLs, protocol-relative paths, or UNC paths
    if (
      /^(?:https?|mailto|ftp|ssh):/i.test(rawMatch) ||
      rawMatch.startsWith('//') ||
      rawMatch.startsWith('\\\\')
    ) {
      result += escapeHtmlText(rawMatch);
      lastIndex = start + rawMatch.length;
      continue;
    }

    // Ensure match isn't immediately attached to a preceding identifier/URL/tag character
    // (like foo@README.md, a=src/b.ts, or </script>)
    const prevChar = start > 0 ? text[start - 1] : '';
    const badPrev = prevChar && /[A-Za-z0-9_@/:.<]/.test(prevChar);
    if (badPrev) {
      result += escapeHtmlText(rawMatch);
      lastIndex = start + rawMatch.length;
      continue;
    }

    // Strip trailing sentence punctuation that is not part of the reference
    let candidate = rawMatch;
    let trailing = '';
    while (/[.,;!?)]$/.test(candidate)) {
      trailing = candidate.slice(-1) + trailing;
      candidate = candidate.slice(0, -1);
    }
    // Strip lone trailing colon (not followed by digits)
    if (candidate.endsWith(':')) {
      trailing = ':' + trailing;
      candidate = candidate.slice(0, -1);
    }

    // Avoid linking inside a domain like "example.com/path"
    const nextChar = text[start + candidate.length] || '';
    const badNext = nextChar && /[A-Za-z0-9_/-]/.test(nextChar);

    const parsed = !badNext ? parseFileRefFromRaw(candidate, 'plain_text') : null;
    if (parsed) {
      result += buildFileRefButtonHtml(parsed, escapeHtmlText(candidate), 'md-file-ref-plain', env);
      if (trailing) result += escapeHtmlText(trailing);
    } else {
      result += escapeHtmlText(rawMatch);
    }

    lastIndex = start + rawMatch.length;
  }

  if (lastIndex < text.length) {
    result += escapeHtmlText(text.slice(lastIndex));
  }
  return result;
}

function buildCodeBlockHtml(
  parsed: ParsedCodeBlock,
  env: RenderEnv
): string {
  const langClass = parsed.lang ? ` class="language-${escapeHtmlAttr(parsed.lang)}"` : '';
  const codeHtml = `<pre class="md-code-block"><code${langClass}>${escapeHtmlText(parsed.content)}</code></pre>\n`;
  if (!env?.options?.codeBlockActions) {
    return codeHtml;
  }

  const sid = env.options.sessionId || '';
  const eid = env.options.entryId || '';
  const canBindHost = Boolean(sid && eid);
  const label = parsed.shellLabel
    ? parsed.isTranscript
      ? `${parsed.shellLabel} transcript`
      : parsed.shellLabel
    : parsed.lang || 'Code';
  const commonAttrs =
    ` data-session-id="${escapeHtmlAttr(sid)}"` +
    ` data-entry-id="${escapeHtmlAttr(eid)}"` +
    ` data-block-index="${parsed.index}"` +
    (parsed.shellFamily ? ` data-shell-family="${escapeHtmlAttr(parsed.shellFamily)}"` : '');

  const buttons: string[] = [];
  if (canBindHost) {
    const copyAria = `Copy ${label} code block`;
    buttons.push(
      `<button type="button" class="code-action-btn code-copy-btn"${commonAttrs}` +
      ` data-action="copy" data-action-state="idle"` +
      ` data-default-label="Copy"` +
      ` data-default-title="Copy exact code"` +
      ` data-default-aria-label="${escapeHtmlAttr(copyAria)}"` +
      ` title="Copy exact code" aria-label="${escapeHtmlAttr(copyAria)}">Copy</button>`
    );

    if (parsed.executable && parsed.shellFamily) {
      const pasteLabel = parsed.canDirectPaste ? 'Paste' : 'Stage';
      const pasteTitle = parsed.canDirectPaste
        ? `Paste into ${parsed.shellLabel} terminal without running`
        : 'Multiline snippet: open editable staging preview so newlines cannot auto-submit';
      const pasteAria = parsed.canDirectPaste
        ? `Paste ${parsed.shellLabel} command into terminal without running`
        : `Stage multiline ${parsed.shellLabel} snippet for preview`;
      buttons.push(
        `<button type="button" class="code-action-btn code-paste-btn"${commonAttrs}` +
        ` data-action="paste" data-action-state="idle"` +
        ` data-can-direct-paste="${parsed.canDirectPaste ? 'true' : 'false'}"` +
        ` data-default-label="${pasteLabel}"` +
        ` data-default-title="${escapeHtmlAttr(pasteTitle)}"` +
        ` data-default-aria-label="${escapeHtmlAttr(pasteAria)}"` +
        ` title="${escapeHtmlAttr(pasteTitle)}" aria-label="${escapeHtmlAttr(pasteAria)}">${pasteLabel}</button>`
      );

      const isMulti = parsed.executionMode === 'multi_single_line' || parsed.executionMode === 'multiline';
      const runLabel = isMulti
        ? 'Run all'
        : parsed.executionMode === 'ambiguous'
          ? 'Preview & Run'
          : 'Run';
      const runTitle = parsed.requiresPreviewConfirm
        ? `${parsed.ambiguousReason ? parsed.ambiguousReason + ' ' : ''}Preview and confirm before running all in ${parsed.shellLabel} terminal`
        : `Run command in ${parsed.shellLabel} terminal`;
      const runAria = parsed.requiresPreviewConfirm
        ? `Preview and confirm running ${parsed.shellLabel} block in terminal`
        : `Run ${parsed.shellLabel} command in terminal`;
      buttons.push(
        `<button type="button" class="code-action-btn code-run-btn"${commonAttrs}` +
        ` data-action="run" data-action-state="idle"` +
        ` data-exec-mode="${escapeHtmlAttr(parsed.executionMode || 'single')}"` +
        ` data-default-label="${runLabel}"` +
        ` data-default-title="${escapeHtmlAttr(runTitle)}"` +
        ` data-default-aria-label="${escapeHtmlAttr(runAria)}"` +
        ` title="${escapeHtmlAttr(runTitle)}" aria-label="${escapeHtmlAttr(runAria)}">${runLabel}</button>`
      );
    }
  }

  let badgeHtml = `<span class="md-code-lang">${escapeHtmlText(label)}</span>`;
  if (parsed.hasControlChars) {
    badgeHtml += `<span class="md-code-warn" title="${escapeHtmlAttr(parsed.controlCharReason || 'Hidden control characters detected')}">hidden controls</span>`;
  } else if (parsed.isTranscript) {
    badgeHtml += `<span class="md-code-meta" title="Detected prompt/output transcript — copy only">transcript</span>`;
  } else if (parsed.executable && parsed.executionMode === 'multi_single_line') {
    badgeHtml += `<span class="md-code-meta">${parsed.commandCount} cmds</span>`;
  } else if (parsed.executable && parsed.executionMode === 'multiline') {
    badgeHtml += `<span class="md-code-meta">multiline</span>`;
  } else if (parsed.executable && parsed.executionMode === 'ambiguous') {
    badgeHtml += `<span class="md-code-warn" title="${escapeHtmlAttr(parsed.ambiguousReason || 'Confirm before running')}">confirm</span>`;
  }

  return (
    `<div class="md-code-wrap" data-block-index="${parsed.index}"` +
    (parsed.shellFamily ? ` data-shell-family="${escapeHtmlAttr(parsed.shellFamily)}"` : '') +
    (parsed.executionMode ? ` data-exec-mode="${escapeHtmlAttr(parsed.executionMode)}"` : '') +
    `>` +
    `<div class="md-code-toolbar">` +
    `<div class="md-code-label-group">${badgeHtml}</div>` +
    (buttons.length > 0 ? `<div class="md-code-actions">${buttons.join('')}</div>` : '') +
    `</div>` +
    codeHtml +
    `</div>\n`
  );
}

interface RenderEnv {
  [key: PropertyKey]: unknown;
  options?: MarkdownRenderOptions;
  codeBlockIndex?: number;
  openLinkStack?: Array<'a' | 'button'>;
  inLinkDepth?: number;
}

function createMarkdownParser(enableChatExtensions: boolean): MarkdownIt.MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: false,
    typographer: false,
    breaks: true,
    xhtmlOut: false,
  });

  // Ensure raw HTML stays disabled and links are validated strictly.
  md.validateLink = (url: string): boolean =>
    enableChatExtensions ? isSafeHref(url) || isLikelyLocalFileLink(url) : isSafeHref(url);

  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  const defaultLinkClose =
    md.renderer.rules.link_close ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.link_open = (tokens, idx, options, rawEnv, self) => {
    const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
    const token = tokens[idx];
    const hrefIdx = token.attrIndex('href');
    env.openLinkStack = env.openLinkStack || [];
    env.inLinkDepth = (env.inLinkDepth || 0) + 1;

    if (hrefIdx >= 0 && token.attrs) {
      const href = String(token.attrs[hrefIdx][1]);
      if (isSafeHref(href)) {
        token.attrSet('target', '_blank');
        token.attrSet('rel', 'noopener noreferrer');
        env.openLinkStack.push('a');
        return defaultLinkOpen(tokens, idx, options, env, self);
      }

      if (enableChatExtensions && env?.options?.fileLinks && isLikelyLocalFileLink(href)) {
        const parsed = parseFileRefFromRaw(href, 'markdown_link');
        if (parsed) {
          env.openLinkStack.push('button');
          const lineAttr = parsed.line !== null ? ` data-file-line="${parsed.line}"` : '';
          const colAttr = parsed.column !== null ? ` data-file-col="${parsed.column}"` : '';
          const sidAttr = env?.options?.sessionId
            ? ` data-session-id="${escapeHtmlAttr(env.options.sessionId)}"`
            : '';
          const eidAttr = env?.options?.entryId
            ? ` data-entry-id="${escapeHtmlAttr(env.options.entryId)}"`
            : '';
          const title = `Open ${parsed.display} in editor`;
          return (
            `<button type="button" class="md-file-ref md-file-ref-link"` +
            ` data-file-ref="${escapeHtmlAttr(parsed.raw)}"` +
            lineAttr +
            colAttr +
            sidAttr +
            eidAttr +
            ` title="${escapeHtmlAttr(title)}"` +
            ` aria-label="${escapeHtmlAttr(title)}">`
          );
        }
      }

      // Blocked unsafe scheme: strip href
      token.attrs.splice(hrefIdx, 1);
      env.openLinkStack.push('a');
      return defaultLinkOpen(tokens, idx, options, env, self);
    }
    env.openLinkStack.push('a');
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  md.renderer.rules.link_close = (tokens, idx, options, rawEnv, self) => {
    const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
    env.inLinkDepth = Math.max(0, (env.inLinkDepth || 0) - 1);
    const kind = env.openLinkStack?.pop();
    if (kind === 'button') {
      return '</button>';
    }
    return defaultLinkClose(tokens, idx, options, env, self);
  };

  if (enableChatExtensions) {
    md.renderer.rules.code_inline = (tokens, idx, _options, rawEnv) => {
      const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
      const content = tokens[idx].content;
      const codeHtml = `<code>${escapeHtmlText(content)}</code>`;
      if (env?.options?.fileLinks && (env.inLinkDepth || 0) === 0) {
        const parsed = parseFileRefFromRaw(content, 'inline_code');
        if (parsed) {
          return buildFileRefButtonHtml(parsed, codeHtml, 'md-file-ref-code', env);
        }
      }
      return codeHtml;
    };

    md.renderer.rules.text = (tokens, idx, _options, rawEnv) => {
      const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
      const content = tokens[idx].content;
      if (env?.options?.fileLinks && (env.inLinkDepth || 0) === 0) {
        return renderPlainTextWithFileRefs(content, env);
      }
      return escapeHtmlText(content);
    };
  }

  // Prevent remote or data-URI image loading (CSP is default-src 'none').
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx];
    const alt = escapeHtmlText(token.content || 'image');
    const src = String(token.attrGet('src') || '');
    if (isSafeHref(src) && !/^mailto:/i.test(src.trim())) {
      return `<a href="${escapeHtmlAttr(src)}" target="_blank" rel="noopener noreferrer">[image: ${alt}]</a>`;
    }
    return `<span class="md-blocked-img">[image: ${alt}]</span>`;
  };

  // Wrap GFM tables for horizontal scrolling inside narrow VS Code sidebars.
  md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table class="md-table">';
  md.renderer.rules.table_close = () => '</table></div>';

  // Render fenced code blocks safely with sanitized language class (and optional chat actions).
  md.renderer.rules.fence = (tokens, idx, _options, rawEnv) => {
    const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
    const token = tokens[idx];
    const blockIndex = env.codeBlockIndex ?? 0;
    env.codeBlockIndex = blockIndex + 1;
    const parsed = classifyCodeBlock(blockIndex, token.info || '', token.content);
    return buildCodeBlockHtml(parsed, env);
  };

  md.renderer.rules.code_block = (tokens, idx, _options, rawEnv) => {
    const env: RenderEnv = (rawEnv as RenderEnv | undefined) ?? {};
    const blockIndex = env.codeBlockIndex ?? 0;
    env.codeBlockIndex = blockIndex + 1;
    const parsed = classifyCodeBlock(blockIndex, '', tokens[idx].content);
    return buildCodeBlockHtml(parsed, env);
  };

  return md;
}

const baseMarkdownParser = createMarkdownParser(false);
const chatMarkdownParser = createMarkdownParser(true);

export function renderSafeMarkdown(markdown: string, options?: MarkdownRenderOptions): string {
  if (!markdown) return '';
  const env: RenderEnv = { options, codeBlockIndex: 0, openLinkStack: [], inLinkDepth: 0 };
  const parser = options?.fileLinks || options?.codeBlockActions ? chatMarkdownParser : baseMarkdownParser;
  return parser.render(String(markdown), env);
}

export function renderSafeInlineMarkdown(
  markdown: string,
  options?: MarkdownRenderOptions
): string {
  if (!markdown) return '';
  const env: RenderEnv = { options, codeBlockIndex: 0, openLinkStack: [], inLinkDepth: 0 };
  const parser = options?.fileLinks ? chatMarkdownParser : baseMarkdownParser;
  return parser.renderInline(String(markdown), env);
}
