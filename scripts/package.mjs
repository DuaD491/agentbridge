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

// Replace the screenshot-based Getting Started Tutorial section in the VSIX
// README with a compact guide linking to GitHub plus voice and attachment
// quick-start instructions, so vsce does not fail on docs/screenshots/ paths
// omitted via .vscodeignore.
const packagedGuide = `## Illustrated Getting Started Guide

Screenshots are excluded from the VSIX to keep the package lightweight. **[View the illustrated Getting Started Tutorial on GitHub](https://github.com/DuaD491/agentbridge#getting-started-tutorial)** for screenshots of the sidebar, routing, usage monitor, analytics, and prompts views.

### Local Whisper Voice Dictation

- **Setup**: Optional and offline (CPU \`int8\`). Requires **Workspace Trust** and **Python 3** with \`venv\` (\`sudo apt update && sudo apt install -y python3 python3-venv\` on WSL/Linux). First click prompts for confirmation before creating an isolated virtualenv in \`globalStorageUri/voice/\` (\`tiny\` ~530 MB, default \`base\` ~600 MB, \`small\` ~940 MB).
- **Use**: Click the microphone button beside **Send** (or run **AgentBridge: Toggle Voice Dictation**), speak, then click **Stop** to transcribe. Press \`Escape\` or run **AgentBridge: Cancel Voice Dictation** to cancel. Transcribed text stays editable and is never auto-sent.
- **Settings**: Configure \`agentbridge.voiceLanguage\` (\`auto\`, \`en\`, \`de\`), \`agentbridge.voiceModel\` (\`tiny\`, \`base\`, \`small\`), \`agentbridge.voiceMaxDurationSeconds\` (\`15\`–\`300\`, default \`180\`), and optional \`agentbridge.voiceSource\`.
- **Windows / WSL2**: Uses WSLg PulseAudio (\`parec\` / \`pactl\`, preferring \`RDPSource\`). Install \`pulseaudio-utils\` if missing and check Windows microphone privacy permissions (\`wsl --shutdown\` if audio stalls). Linux also supports ALSA (\`arecord\`); native Windows/macOS use \`ffmpeg\`.

### JPEG & PNG Image Attachments

- Focus the **Conversation** composer and press **Ctrl+V** (**Cmd+V** on macOS) to paste clipboard JPEG/JPG or PNG images, or click the **image picker** button beside the microphone and **Send** button to select local \`.jpg\`, \`.jpeg\`, or \`.png\` files.
- Up to **4 images** per message, **5 MB** each, **12 MB** total, and **4096×4096 px** max. Previews stay removable and are sent only when you press **Send** (\`Ctrl+Enter\` / \`Cmd+Enter\`).

`;

const stripped = readme
  .replace(
    /^## Getting Started Tutorial\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/m,
    packagedGuide
  )
  .replace(
    // Also remove the top overview screenshot (and its immediately following italic caption).
    /^!\[[^\]]*\]\(docs\/screenshots\/[^)]+\)(?:\r?\n\r?\n\*[^*\r\n]+(?:\*\*[^*]+\*\*[^*\r\n]+)*\*)?\r?\n\r?\n/m,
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
