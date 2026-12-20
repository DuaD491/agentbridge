import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const readmePath = path.join(root, 'README.md');
const readme = fs.readFileSync(readmePath, 'utf8');
const vscodeignorePath = path.join(root, '.vscodeignore');
const vscodeignore = fs.readFileSync(vscodeignorePath, 'utf8');

// Exclude the screenshot-based Getting Started Tutorial section from the VSIX
// README so vsce does not fail on relative docs/screenshots/ image paths that
// are intentionally omitted from the package via .vscodeignore.
const stripped = readme.replace(
  /^## Getting Started Tutorial\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m,
  ''
);

// Fail loudly if any image reference remains in the packaged README.
// Match real HTML <img ... src=...> tags so prose mentioning `<img>` is allowed.
if (/docs\/screenshots\/|<img\s[^>]*\bsrc\s*=|!\[[^\]]*\]\([^)]*\)/i.test(stripped)) {
  throw new Error(
    'Packaged README still contains image or docs/screenshots/ references.'
  );
}

// vsce resolves --readme-path from files collected inside the workspace root
// and renames it to extension/readme.md. Give every run a unique temp README
// and pass a temporary ignore file that excludes README.md and all temp READMEs
// (vsce automatically re-includes its own --readme-path via `!${readmePath}`)
// so overlapping runs never collide or leak each other's temp files.
const tmpReadmeName = `.README.package.tmp-${process.pid}-${crypto.randomUUID()}.md`;
const tmpReadmePath = path.join(root, tmpReadmeName);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-pkg-'));
const tmpIgnorePath = path.join(tmpDir, '.vscodeignore');

try {
  fs.writeFileSync(tmpReadmePath, stripped, 'utf8');
  fs.writeFileSync(
    tmpIgnorePath,
    `${vscodeignore.trimEnd()}\nREADME.md\n.README.package.tmp-*.md\n`,
    'utf8'
  );
  const require = createRequire(import.meta.url);
  const vscePkgPath = require.resolve('@vscode/vsce/package.json');
  const vscePkg = JSON.parse(fs.readFileSync(vscePkgPath, 'utf8'));
  const vsceBinRel =
    typeof vscePkg.bin === 'string' ? vscePkg.bin : vscePkg.bin?.vsce;
  if (!vsceBinRel) {
    throw new Error('Could not resolve @vscode/vsce CLI entrypoint.');
  }
  const vsceBinPath = path.resolve(path.dirname(vscePkgPath), vsceBinRel);
  const args = [
    vsceBinPath,
    'package',
    '--no-dependencies',
    '--allow-missing-repository',
    '--readme-path',
    tmpReadmeName,
    '--ignoreFile',
    tmpIgnorePath,
    ...process.argv.slice(2),
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) {
    throw result.error;
  }
  process.exitCode = result.status ?? 1;
} finally {
  fs.rmSync(tmpReadmePath, { force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
