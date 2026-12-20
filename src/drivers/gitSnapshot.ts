import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GitWorkspaceDelta } from '../types.js';

const execFileAsync = promisify(execFile);

export interface WorkspaceSnapshot {
  cwd: string;
  isGitRepo: boolean;
  hasHeadCommit: boolean;
  fileDigests: Map<string, string | 'DELETED'>;
  hadDirtyFiles: boolean;
}

function hashFileOrDeleted(absPath: string): string | 'DELETED' {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return 'DELETED';
    const buf = fs.readFileSync(absPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return 'DELETED';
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
    fileDigests.set(relPath, hashFileOrDeleted(path.join(cwd, relPath)));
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

    const currentHash = hashFileOrDeleted(path.join(baseline.cwd, relPath));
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
    try {
      const abs = path.join(baseline.cwd, relPath);
      const raw = fs.readFileSync(abs, 'utf8');
      untrackedSnapshots.push({
        file: relPath,
        contentPreview: raw.length > 4000 ? `${raw.slice(0, 4000)}\n... [truncated]` : raw,
      });
    } catch {
      // skip binary or unreadable file
    }
  }

  return {
    changedFiles: changedByHelium,
    statusShort: filteredStatusLines.join('\n'),
    diffText,
    untrackedSnapshots,
    hadPreExistingDirtyFiles: baseline.hadDirtyFiles,
  };
}
