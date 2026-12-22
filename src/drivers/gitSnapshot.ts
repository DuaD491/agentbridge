import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitWorkspaceDelta } from '../types.js';

const execFileAsync = promisify(execFile);

export const MAX_UNTRACKED_PREVIEW_CHARS = 4000;
export const MAX_UNTRACKED_PREVIEW_BYTES = 16 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

export interface WorkspaceSnapshot {
  cwd: string;
  isGitRepo: boolean;
  hasHeadCommit: boolean;
  fileDigests: Map<string, string | 'DELETED'>;
  hadDirtyFiles: boolean;
}

type ResolvedWorkspaceEntry =
  | { kind: 'regular'; absPath: string; followSymlink: boolean }
  | { kind: 'external_symlink'; absPath: string }
  | { kind: 'non_regular'; absPath: string }
  | { kind: 'missing' };

function isPathInsideOrEqual(rootDir: string, candidatePath: string): boolean {
  const normRoot = path.resolve(rootDir);
  const normCand = path.resolve(candidatePath);
  if (normRoot === normCand) return true;
  const rel = path.relative(normRoot, normCand);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveWorkspaceEntry(workspaceRoot: string, relPath: string): ResolvedWorkspaceEntry {
  const absPath = path.resolve(workspaceRoot, relPath);
  if (!isPathInsideOrEqual(workspaceRoot, absPath)) {
    return { kind: 'external_symlink', absPath };
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(workspaceRoot);
  } catch {
    return { kind: 'missing' };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absPath);
  } catch {
    return { kind: 'missing' };
  }

  if (lstat.isSymbolicLink()) {
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(absPath);
    } catch {
      // Dangling symlink — treat safely without attempting to open.
      return { kind: 'external_symlink', absPath };
    }
    if (!isPathInsideOrEqual(realRoot, realTarget)) {
      return { kind: 'external_symlink', absPath };
    }
    let targetStat: fs.Stats;
    try {
      targetStat = fs.statSync(realTarget);
    } catch {
      return { kind: 'missing' };
    }
    if (!targetStat.isFile()) {
      return { kind: 'non_regular', absPath };
    }
    return { kind: 'regular', absPath: realTarget, followSymlink: true };
  }

  // Guard against parent directory symlinks escaping the workspace.
  try {
    const realParent = fs.realpathSync(path.dirname(absPath));
    if (!isPathInsideOrEqual(realRoot, realParent)) {
      return { kind: 'external_symlink', absPath };
    }
  } catch {
    return { kind: 'missing' };
  }

  if (!lstat.isFile()) {
    return { kind: 'non_regular', absPath };
  }

  return { kind: 'regular', absPath, followSymlink: false };
}

function openFlagsForRegularRead(followSymlink: boolean): number {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  return fs.constants.O_RDONLY | (followSymlink ? 0 : noFollow);
}

/**
 * Strips up to 3 trailing bytes forming an incomplete UTF-8 sequence when a
 * bounded read stops in the middle of a multi-byte character.
 */
function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  const len = buf.length;
  if (len === 0) return buf;
  const lookback = Math.min(3, len);
  for (let i = 1; i <= lookback; i++) {
    const byte = buf[len - i];
    if ((byte & 0b1000_0000) === 0) {
      // ASCII byte — no incomplete multi-byte sequence at the tail.
      return buf;
    }
    if ((byte & 0b1100_0000) === 0b1100_0000) {
      // Leading byte of a multi-byte sequence.
      let expectedLen = 0;
      if ((byte & 0b1110_0000) === 0b1100_0000) expectedLen = 2;
      else if ((byte & 0b1111_0000) === 0b1110_0000) expectedLen = 3;
      else if ((byte & 0b1111_1000) === 0b1111_0000) expectedLen = 4;
      if (expectedLen > i) {
        return buf.subarray(0, len - i);
      }
      return buf;
    }
  }
  return buf;
}

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

export function isLikelyBinaryBuffer(buf: Buffer, truncatedAtByteLimit = false): boolean {
  if (buf.length === 0) return false;
  if (buf.includes(0)) return true;

  let controlBytes = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b < 0x09 || (b > 0x0d && b < 0x20)) {
      controlBytes++;
    }
  }
  if (controlBytes / buf.length > 0.05) {
    return true;
  }

  const slice = truncatedAtByteLimit ? trimIncompleteTrailingUtf8(buf) : buf;
  try {
    utf8FatalDecoder.decode(slice);
  } catch {
    return true;
  }
  return false;
}

function hashFileOrDeleted(workspaceRoot: string, relPath: string): string | 'DELETED' {
  const entry = resolveWorkspaceEntry(workspaceRoot, relPath);
  if (entry.kind === 'external_symlink') {
    try {
      const target = fs.readlinkSync(entry.absPath);
      return `SYMLINK:${crypto.createHash('sha256').update(target).digest('hex')}`;
    } catch {
      return 'DELETED';
    }
  }
  if (entry.kind !== 'regular') {
    return 'DELETED';
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(entry.absPath, openFlagsForRegularRead(entry.followSymlink));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return 'DELETED';
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let offset = 0;
    while (true) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } catch {
    return 'DELETED';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function readUntrackedFilePreview(workspaceRoot: string, relPath: string): string {
  const entry = resolveWorkspaceEntry(workspaceRoot, relPath);
  if (entry.kind === 'external_symlink') {
    return '[Symlink omitted: points outside workspace]';
  }
  if (entry.kind === 'non_regular') {
    return '[Non-regular file omitted]';
  }
  if (entry.kind === 'missing') {
    return '[Unreadable file omitted]';
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(entry.absPath, openFlagsForRegularRead(entry.followSymlink));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return '[Non-regular file omitted]';
    }

    const toRead = Math.min(stat.size, MAX_UNTRACKED_PREVIEW_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }

    const sample = buf.subarray(0, bytesRead);
    const truncatedAtByteLimit = stat.size > bytesRead;
    if (isLikelyBinaryBuffer(sample, truncatedAtByteLimit)) {
      return `[Binary file omitted (${stat.size} bytes)]`;
    }

    const validUtf8 = truncatedAtByteLimit ? trimIncompleteTrailingUtf8(sample) : sample;
    const text = utf8FatalDecoder.decode(validUtf8);
    if (text.includes('\0')) {
      return `[Binary file omitted (${stat.size} bytes)]`;
    }

    if (text.length > MAX_UNTRACKED_PREVIEW_CHARS || truncatedAtByteLimit) {
      return `${text.slice(0, MAX_UNTRACKED_PREVIEW_CHARS)}\n... [truncated]`;
    }
    return text;
  } catch {
    return '[Unreadable file omitted]';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function parsePorcelainPaths(porcelainOutput: string): string[] {
  const files: string[] = [];
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let filePart = rawLine.slice(3).trim();
    const arrowIdx = filePart.indexOf(' -> ');
    if (arrowIdx !== -1) {
      filePart = filePart.slice(arrowIdx + 4).trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      filePart = filePart.slice(1, -1);
    }
    if (filePart) files.push(filePart);
  }
  return files;
}

export async function captureBaselineSnapshot(cwd: string): Promise<WorkspaceSnapshot> {
  let isGitRepo = false;
  let hasHeadCommit = false;
  const fileDigests = new Map<string, string | 'DELETED'>();

  try {
    const inside = (await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])).trim();
    isGitRepo = inside === 'true';
  } catch {
    isGitRepo = false;
  }

  if (!isGitRepo) {
    return { cwd, isGitRepo: false, hasHeadCommit: false, fileDigests, hadDirtyFiles: false };
  }

  try {
    await runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    hasHeadCommit = true;
  } catch {
    hasHeadCommit = false;
  }

  const porcelain = await runGit(cwd, ['status', '--porcelain', '-uall']);
  const dirtyPaths = parsePorcelainPaths(porcelain);
  for (const relPath of dirtyPaths) {
    fileDigests.set(relPath, hashFileOrDeleted(cwd, relPath));
  }

  return {
    cwd,
    isGitRepo: true,
    hasHeadCommit,
    fileDigests,
    hadDirtyFiles: dirtyPaths.length > 0,
  };
}

export async function capturePostHeliumDelta(baseline: WorkspaceSnapshot): Promise<GitWorkspaceDelta> {
  if (!baseline.isGitRepo) {
    return {
      changedFiles: [],
      statusShort: '(Workspace is not a Git repository)',
      diffText: '',
      untrackedSnapshots: [],
      hadPreExistingDirtyFiles: false,
    };
  }

  const porcelain = await runGit(baseline.cwd, ['status', '--porcelain', '-uall']);
  const statusLines = porcelain.split(/\r?\n/).filter((l) => l.length >= 4);

  const changedByHelium: string[] = [];
  const untrackedCreatedByHelium: string[] = [];
  const filteredStatusLines: string[] = [];

  const seenNow = new Set<string>();

  for (const line of statusLines) {
    const code = line.slice(0, 2);
    const [relPath] = parsePorcelainPaths(line);
    if (!relPath) continue;
    seenNow.add(relPath);

    const currentHash = hashFileOrDeleted(baseline.cwd, relPath);
    const prevHash = baseline.fileDigests.get(relPath);

    if (prevHash === undefined || prevHash !== currentHash) {
      changedByHelium.push(relPath);
      filteredStatusLines.push(line);
      if (code === '??' && currentHash !== 'DELETED') {
        untrackedCreatedByHelium.push(relPath);
      }
    }
  }

  // Check if a file that was previously dirty was reverted/committed/cleaned by Helium
  for (const [prevPath] of baseline.fileDigests) {
    if (!seenNow.has(prevPath)) {
      changedByHelium.push(prevPath);
    }
  }

  const trackedChanged = changedByHelium.filter((f) => !untrackedCreatedByHelium.includes(f));
  let diffText = '';
  if (trackedChanged.length > 0) {
    try {
      const diffArgs = baseline.hasHeadCommit
        ? ['diff', 'HEAD', '--', ...trackedChanged]
        : ['diff', '--', ...trackedChanged];
      diffText = await runGit(baseline.cwd, diffArgs);
    } catch {
      diffText = await runGit(baseline.cwd, ['diff']);
    }
  }

  const untrackedSnapshots: Array<{ file: string; contentPreview: string }> = [];
  for (const relPath of untrackedCreatedByHelium.slice(0, 15)) {
    untrackedSnapshots.push({
      file: relPath,
      contentPreview: readUntrackedFilePreview(baseline.cwd, relPath),
    });
  }

  return {
    changedFiles: changedByHelium,
    statusShort: filteredStatusLines.join('\n'),
    diffText,
    untrackedSnapshots,
    hadPreExistingDirtyFiles: baseline.hadDirtyFiles,
  };
}
