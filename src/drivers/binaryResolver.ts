import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface BinaryLookupOptions {
  configuredPath?: string;
  openaiExtensionPath?: string;
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(binName: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [binName], { encoding: 'utf8', timeout: 3000 })
      .trim()
      .split(/\r?\n/)[0];
    return out && fs.existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

function platformCodexSubpath(): string[] {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (process.platform === 'linux') {
    return ['bin', `linux-${arch}`, 'codex'];
  }
  if (process.platform === 'darwin') {
    return ['bin', `macos-${arch}`, 'codex'];
  }
  if (process.platform === 'win32') {
    return ['bin', `windows-${arch}`, 'codex.exe'];
  }
  return ['bin', 'codex'];
}

export function resolveCodexBinary(opts: BinaryLookupOptions = {}): string {
  if (opts.configuredPath && isExecutableFile(opts.configuredPath)) {
    return opts.configuredPath;
  }

  const subpath = platformCodexSubpath();
  if (opts.openaiExtensionPath) {
    const candidate = path.join(opts.openaiExtensionPath, ...subpath);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  // Scan VS Code Server / Desktop extensions directories as fallback
  const home = os.homedir();
  const extRoots = [
    path.join(home, '.vscode-server', 'extensions'),
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.antigravity-server', 'extensions'),
  ];

  for (const root of extRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const matches = fs
        .readdirSync(root)
        .filter((name) => name.startsWith('openai.chatgpt-'))
        .sort();
      for (let i = matches.length - 1; i >= 0; i--) {
        const candidate = path.join(root, matches[i], ...subpath);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }

  const fromPath = findOnPath('codex');
  if (fromPath) return fromPath;

  throw new Error(
    'Could not locate the `codex` binary. Install the OpenAI Codex VS Code extension (`openai.chatgpt`) or set `agentbridge.codexPath` in VS Code Settings.'
  );
}

export function resolveAgyBinary(configuredPath?: string): string {
  if (configuredPath && isExecutableFile(configuredPath)) {
    return configuredPath;
  }

  if (process.env.ANTIGRAVITY_AGENTAPI_EXE && isExecutableFile(process.env.ANTIGRAVITY_AGENTAPI_EXE)) {
    return process.env.ANTIGRAVITY_AGENTAPI_EXE;
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, '.gemini', 'bin', 'agy'),
    path.join(home, '.local', 'bin', 'agy'),
  ];

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const fromPath = findOnPath('agy');
  if (fromPath) {
    // Guard against Remote-WSL editor shim (`.../remote-cli/agy`) which opens editor windows instead of running the agent CLI
    if (!fromPath.includes(`${path.sep}remote-cli${path.sep}`)) {
      return fromPath;
    }
  }

  throw new Error(
    'Could not locate the Antigravity agent CLI (`agy`). Expected `/home/<user>/.gemini/bin/agy` or set `agentbridge.agyPath` in VS Code Settings.'
  );
}
