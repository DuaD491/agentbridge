import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AntigravityHeliumDriver } from '../src/drivers/antigravityHelium.js';
import {
  captureBaselineSnapshot,
  capturePostHeliumDelta,
  isLikelyBinaryBuffer,
  MAX_UNTRACKED_PREVIEW_BYTES,
  MAX_UNTRACKED_PREVIEW_CHARS,
  readUntrackedFilePreview,
} from '../src/drivers/gitSnapshot.js';
import { buildSolReviewPrompt } from '../src/orchestrator/schemas.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-snapshot-test-'));
  execFileSync('git', ['init'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'initial\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

test('isLikelyBinaryBuffer detects NUL, control bytes, and invalid UTF-8 while allowing safe text and split tail UTF-8', () => {
  assert.equal(isLikelyBinaryBuffer(Buffer.alloc(0)), false);
  assert.equal(isLikelyBinaryBuffer(Buffer.from('Hello äöüß € 🚀\n\t\\0 literal')), false);

  // Simulated .pyc-style NUL byte at offset 4
  const pycHeader = Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, 0x00, 0x00, 0x00, 0x00, 0x41, 0x42]);
  assert.equal(isLikelyBinaryBuffer(pycHeader), true);

  // Non-NUL invalid UTF-8 (JPEG-like magic bytes)
  const jpegLike = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x4a, 0x46, 0x49, 0x46]);
  assert.equal(isLikelyBinaryBuffer(jpegLike), true);

  // Non-NUL high ratio of control characters
  const ctrlHeavy = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x41, 0x42, 0x43, 0x44]);
  assert.equal(isLikelyBinaryBuffer(ctrlHeavy), true);

  // Valid UTF-8 truncated mid-character (3-byte € split after 2 bytes)
  const euro = Buffer.from('abc€', 'utf8'); // 6 bytes: 61 62 63 e2 82 ac
  const splitEuro = euro.subarray(0, 5); // ends with incomplete e2 82
  assert.equal(isLikelyBinaryBuffer(splitEuro, true), false);
  assert.equal(isLikelyBinaryBuffer(splitEuro, false), true);
});

test('gitSnapshot omits binary untracked files, blocks external symlinks, preserves text & truncation, and dispatches clean reviewer prompt', async () => {
  const repoDir = initTempGitRepo();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-outside-test-'));
  const fakeCliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-fake-agy-'));

  try {
    // External secret + binary file outside the workspace
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_WORKSPACE\n', 'utf8');
    const outsideSubdir = path.join(outsideDir, 'linked-sub');
    fs.mkdirSync(outsideSubdir, { recursive: true });
    fs.writeFileSync(path.join(outsideSubdir, 'escape.txt'), 'ESCAPED_PARENT_SECRET\n', 'utf8');

    const baseline = await captureBaselineSnapshot(repoDir);

    // 1. Binary file with NUL bytes (simulated Python bytecode fixture outside our real repo)
    const pycDir = path.join(repoDir, 'bin');
    fs.mkdirSync(pycDir, { recursive: true });
    const fakePyc = Buffer.concat([
      Buffer.from([0xcb, 0x0d, 0x0d, 0x0a, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from('BINARY_SENTINEL_PAYLOAD'),
      Buffer.from([0x00, 0x01, 0x02, 0xff]),
    ]);
    fs.writeFileSync(path.join(pycDir, 'fixture.bin'), fakePyc);

    // 2. Non-NUL invalid UTF-8 binary file
    fs.writeFileSync(path.join(repoDir, 'raw-invalid.dat'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x41]));

    // 3. Normal safe UTF-8 text file including literal backslash-zero and umlauts
    fs.writeFileSync(
      path.join(repoDir, 'safe-notes.txt'),
      'Grüße aus Berlin\nLiteral escape: \\0 stays literal\nPath: C:\\temp\\new\n',
      'utf8'
    );

    // 4. Large UTF-8 file (> 16 KB) with a multi-byte character straddling the exact 16 KB boundary
    const prefixAscii = 'A'.repeat(MAX_UNTRACKED_PREVIEW_BYTES - 1);
    const largeUtf8 = `${prefixAscii}€${'Z'.repeat(500)}`;
    fs.writeFileSync(path.join(repoDir, 'large-text.txt'), largeUtf8, 'utf8');

    // 5. File symlink pointing outside workspace
    fs.symlinkSync(outsideSecret, path.join(repoDir, 'outside-link.txt'));

    // 6. Parent directory symlink escaping workspace
    fs.symlinkSync(outsideSubdir, path.join(repoDir, 'outside-dir-link'));

    // 7. Tracked modification
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'updated\n', 'utf8');

    const delta = await capturePostHeliumDelta(baseline);

    // Changed filenames must all be preserved
    assert.ok(delta.changedFiles.includes('bin/fixture.bin'));
    assert.ok(delta.changedFiles.includes('raw-invalid.dat'));
    assert.ok(delta.changedFiles.includes('safe-notes.txt'));
    assert.ok(delta.changedFiles.includes('large-text.txt'));
    assert.ok(delta.changedFiles.includes('outside-link.txt'));
    assert.ok(delta.changedFiles.includes('tracked.txt'));

    const byFile = new Map(delta.untrackedSnapshots.map((u) => [u.file, u.contentPreview]));

    // Binary payloads must be omitted with explicit marker and zero NUL bytes
    const binPreview = byFile.get('bin/fixture.bin')!;
    assert.ok(binPreview.includes(`[Binary file omitted (${fakePyc.length} bytes)]`));
    assert.equal(binPreview.includes('\0'), false);
    assert.equal(binPreview.includes('BINARY_SENTINEL_PAYLOAD'), false);

    const invalidPreview = byFile.get('raw-invalid.dat')!;
    assert.equal(invalidPreview, '[Binary file omitted (5 bytes)]');

    // Safe text preserved verbatim including literal \0
    const safePreview = byFile.get('safe-notes.txt')!;
    assert.ok(safePreview.includes('Grüße aus Berlin'));
    assert.ok(safePreview.includes('Literal escape: \\0 stays literal'));
    assert.ok(safePreview.includes('Path: C:\\temp\\new'));

    // Large UTF-8 file stays text and is truncated properly
    const largePreview = byFile.get('large-text.txt')!;
    assert.ok(!largePreview.includes('Binary file omitted'));
    assert.ok(largePreview.endsWith('\n... [truncated]'));
    assert.ok(largePreview.startsWith('A'.repeat(MAX_UNTRACKED_PREVIEW_CHARS)));

    // External symlink must never leak outside contents
    const linkPreview = byFile.get('outside-link.txt')!;
    assert.equal(linkPreview, '[Symlink omitted: points outside workspace]');
    assert.equal(linkPreview.includes('TOP_SECRET_OUTSIDE_WORKSPACE'), false);

    // Direct helper check for parent directory symlink escape
    const parentEscapePreview = readUntrackedFilePreview(repoDir, 'outside-dir-link/escape.txt');
    assert.equal(parentEscapePreview, '[Symlink omitted: points outside workspace]');
    assert.equal(parentEscapePreview.includes('ESCAPED_PARENT_SECRET'), false);

    // Assemble reviewer prompt and verify zero NUL bytes and intact omission markers
    const reviewPrompt = buildSolReviewPrompt({
      originalUserPrompt: 'Check binary omission',
      delegation: {
        task_title: 'Verify binary snapshot fix',
        review_needed: true,
        review_reason: 'Safety verification',
        helium_instructions: {
          objective: 'Ensure binary files do not break review.',
          target_files: ['src/drivers/gitSnapshot.ts'],
          invariants_to_preserve: ['Preserve safe text previews'],
          verification_commands: ['npm test'],
        },
        sol_verification: {
          effort: 'medium',
          must_verify: ['No raw binary or NUL bytes in reviewer prompt'],
          summary_instructions: 'Summarize verification.',
        },
      },
      heliumResult: {
        conversationId: 'conv-1',
        status: 'SUCCESS',
        responseText: 'Done',
        durationSeconds: 1.2,
        stepsSummary: [],
      },
      gitDelta: delta,
      attemptNumber: 1,
    });

    assert.equal(reviewPrompt.includes('\0'), false);
    assert.ok(reviewPrompt.includes('bin/fixture.bin'));
    assert.ok(reviewPrompt.includes(`[Binary file omitted (${fakePyc.length} bytes)]`));
    assert.ok(reviewPrompt.includes('TOP_SECRET_OUTSIDE_WORKSPACE') === false);
    assert.ok(reviewPrompt.includes('Grüße aus Berlin'));

    // Dispatch assembled reviewer prompt through AntigravityHeliumDriver to a fake CLI
    const capturedArgvPath = path.join(fakeCliDir, 'argv.json');
    const fakeAgy = path.join(fakeCliDir, 'fake-agy.js');
    fs.writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(capturedArgvPath)}, JSON.stringify(process.argv), 'utf8');
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'rev-conv-1',
    status: 'SUCCESS',
    structured_output: {
      approved: true,
      max_gravity: 'none',
      final_user_response: 'Verified clean.',
      docs_updated: [],
      optional_low_notes: [],
      rejection_headline: null,
      issues: []
    }
  }
}));
`,
      { encoding: 'utf8', mode: 0o755 }
    );

    const driver = new AntigravityHeliumDriver(fakeAgy);
    const revRes = await driver.runReview<{ approved: boolean }>({
      prompt: reviewPrompt,
      cwd: repoDir,
      model: 'gemini-4-neon-medium',
      allowDocEdits: false,
      jsonSchema: { type: 'object' },
    });
    assert.equal(revRes.parsed.approved, true);
    const capturedArgv = JSON.parse(fs.readFileSync(capturedArgvPath, 'utf8')) as string[];
    assert.equal(capturedArgv[2], '-p');
    assert.equal(capturedArgv[3], reviewPrompt);
    assert.equal(capturedArgv[3].includes('\0'), false);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
    fs.rmSync(fakeCliDir, { recursive: true, force: true });
  }
});
