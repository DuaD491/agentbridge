import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AntigravityHeliumDriver, sanitizePromptForArgv } from '../src/drivers/antigravityHelium.js';
import { CodexAppServerClient } from '../src/drivers/codexAppServer.js';
import { isQuotaExhaustedError } from '../src/usage/quotaError.js';

function writeExecutableScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, source, { encoding: 'utf8', mode: 0o755 });
  return filePath;
}

test('AntigravityHeliumDriver normalizes error.status RESOURCE_EXHAUSTED + result-level retry_after_seconds and ignores SUCCESS response text on nonzero exit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-agy-driver-'));
  try {
    // 1. Failed result with error.status RESOURCE_EXHAUSTED and result-level retry_after_seconds
    const quotaScript = writeExecutableScript(
      tmpDir,
      'agy-quota.js',
      `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-q1',
    status: 'FAILED',
    retry_after_seconds: 95,
    error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota hit' },
    response: 'partial work'
  }
}));
process.exit(1);
`
    );

    const quotaDriver = new AntigravityHeliumDriver(quotaScript);
    const heliumQuotaRes = await quotaDriver.runHelium({
      prompt: 'test',
      cwd: tmpDir,
      model: 'gemini-helium-high',
    });
    assert.equal(heliumQuotaRes.status, 'FAILED');
    assert.ok(heliumQuotaRes.quotaExhausted, 'quotaExhausted metadata must be populated');
    assert.equal(heliumQuotaRes.quotaExhausted.poolId, 'antigravity_gemini');
    assert.equal(heliumQuotaRes.quotaExhausted.retryAfterMs, 95_000);

    await assert.rejects(
      () =>
        quotaDriver.runReview({
          prompt: 'review',
          cwd: tmpDir,
          model: 'claude-sonnet-5-5-medium',
        }),
      (err: unknown) => {
        assert.ok(isQuotaExhaustedError(err));
        assert.equal(err.details.poolId, 'antigravity_claude');
        assert.equal(err.details.retryAfterMs, 95_000);
        return true;
      }
    );

    // 2. Explicit SUCCESS result containing quota wording followed by unrelated nonzero exit
    const successNonzeroScript = writeExecutableScript(
      tmpDir,
      'agy-success-exit1.js',
      `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-s1',
    status: 'SUCCESS',
    response: 'Implemented RESOURCE_EXHAUSTED and HTTP 429 rate limit exceeded handling.'
  }
}));
process.stderr.write('cleanup telemetry flush failed');
process.exit(1);
`
    );

    const successExitDriver = new AntigravityHeliumDriver(successNonzeroScript);
    const heliumSuccessExitRes = await successExitDriver.runHelium({
      prompt: 'test',
      cwd: tmpDir,
      model: 'gemini-helium-high',
    });
    assert.equal(heliumSuccessExitRes.status, 'FAILED');
    assert.equal(
      heliumSuccessExitRes.quotaExhausted,
      undefined,
      'Quota wording in explicit SUCCESS response must NOT trigger quota exhaustion on unrelated nonzero exit'
    );

    await assert.rejects(
      () =>
        successExitDriver.runReview({
          prompt: 'review',
          cwd: tmpDir,
          model: 'gemini-4-neon-medium',
        }),
      (err: unknown) => {
        assert.equal(isQuotaExhaustedError(err), false);
        return true;
      }
    );

    // 3. Ordinary failure stays non-quota
    const ordinaryScript = writeExecutableScript(
      tmpDir,
      'agy-ordinary.js',
      `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-o1',
    status: 'FAILED',
    error: { status: 'INTERNAL', message: 'NullPointerException at line 429' }
  }
}));
process.exit(1);
`
    );
    const ordinaryDriver = new AntigravityHeliumDriver(ordinaryScript);
    const ordRes = await ordinaryDriver.runHelium({
      prompt: 'test',
      cwd: tmpDir,
      model: 'gemini-helium-high',
    });
    assert.equal(ordRes.status, 'FAILED');
    assert.equal(ordRes.quotaExhausted, undefined);

    // 4. Cancellation stays non-quota
    const ac = new AbortController();
    ac.abort();
    const cancelRes = await ordinaryDriver.runHelium({
      prompt: 'test',
      cwd: tmpDir,
      model: 'gemini-helium-high',
      signal: ac.signal,
    });
    assert.equal(cancelRes.status, 'INTERRUPTED');
    assert.equal(cancelRes.quotaExhausted, undefined);

    // 5. Exit code 0 + omitted top-level status + structured error.status RESOURCE_EXHAUSTED MUST fail (#5)
    const zeroExitErrorScript = writeExecutableScript(
      tmpDir,
      'agy-zero-exit-structured-err.js',
      `#!/usr/bin/env node
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-z1',
    retry_after_seconds: 45,
    error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota hit silently' },
    response: 'partial output that must not be treated as completed'
  }
}));
process.exit(0);
`
    );
    const zeroExitDriver = new AntigravityHeliumDriver(zeroExitErrorScript);
    const zeroHeliumRes = await zeroExitDriver.runHelium({
      prompt: 'test',
      cwd: tmpDir,
      model: 'gemini-helium-high',
    });
    assert.equal(zeroHeliumRes.status, 'FAILED', 'Structured error with exit 0 must NOT report SUCCESS');
    assert.ok(zeroHeliumRes.quotaExhausted);
    assert.equal(zeroHeliumRes.quotaExhausted.poolId, 'antigravity_gemini');
    assert.equal(zeroHeliumRes.quotaExhausted.retryAfterMs, 45_000);

    await assert.rejects(
      () =>
        zeroExitDriver.runReview({
          prompt: 'review',
          cwd: tmpDir,
          model: 'claude-sonnet-5-5-medium',
        }),
      (err: unknown) => {
        assert.ok(isQuotaExhaustedError(err));
        assert.equal(err.details.poolId, 'antigravity_claude');
        assert.equal(err.details.retryAfterMs, 45_000);
        return true;
      }
    );

    // 6. listModels returns [] when CLI fails initially, and retains last verified catalog on refresh failure (#6)
    const failModelsScript = writeExecutableScript(
      tmpDir,
      'agy-models-fail.js',
      `#!/usr/bin/env node
process.exit(1);
`
    );
    const stateFile = path.join(tmpDir, 'models-ok.flag');
    const toggleModelsScript = writeExecutableScript(
      tmpDir,
      'agy-models-toggle.js',
      `#!/usr/bin/env node
const fs = require('node:fs');
if (!fs.existsSync(${JSON.stringify(stateFile)})) process.exit(1);
console.log('claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)');
console.log('gemini-helium-high\\tGemini Helium (High)');
`
    );

    const failDriver = new AntigravityHeliumDriver(failModelsScript);
    assert.deepEqual(await failDriver.listModels(), []);
    assert.equal(failDriver.hasVerifiedModelCatalog(), false);

    const toggleDriver = new AntigravityHeliumDriver(toggleModelsScript);
    assert.deepEqual(await toggleDriver.listModels(), []);
    fs.writeFileSync(stateFile, 'ok');
    const verified = await toggleDriver.listModels();
    assert.equal(verified.length, 2);
    assert.equal(toggleDriver.hasVerifiedModelCatalog(), true);

    // Simulate subsequent refresh failure -> MUST retain last verified catalog
    fs.unlinkSync(stateFile);
    const retained = await toggleDriver.listModels();
    assert.deepEqual(retained, verified);
    assert.equal(toggleDriver.hasVerifiedModelCatalog(), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CodexAppServerClient classifies nested HTTP 429 in codexErrorInfo and leaves ordinary errors & cancellations non-quota', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-codex-driver-'));
  try {
    const fakeCodex = writeExecutableScript(
      tmpDir,
      'fake-codex.js',
      `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let turnSeq = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
  } else if (msg.method === 'thread/start') {
    send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } });
  } else if (msg.method === 'turn/start') {
    turnSeq += 1;
    const text = msg.params.input[0].text;
    const turnId = 'turn-' + turnSeq;
    send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: turnId } } });
    if (text === 'nested-429') {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'thr-1',
          turn: {
            id: turnId,
            status: 'failed',
            error: {
              message: 'upstream request failed',
              codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } },
              retryAfterSeconds: 120
            }
          }
        }
      });
    } else if (text === 'ordinary-fail') {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'thr-1',
          turn: {
            id: turnId,
            status: 'failed',
            error: {
              message: 'bad request',
              codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 500 } }
            }
          }
        }
      });
    } else if (text === 'interrupted-turn') {
      send({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'thr-1',
          turn: { id: turnId, status: 'interrupted' }
        }
      });
    }
  }
});
`
    );

    const client = new CodexAppServerClient(fakeCodex);
    try {
      const threadId = await client.startThread({ model: 'gpt-6.3-astra', cwd: tmpDir });

      // Nested HTTP 429 inside codexErrorInfo -> QuotaExhaustedError
      await assert.rejects(
        () => client.runTurn({ threadId, text: 'nested-429' }),
        (err: unknown) => {
          assert.ok(isQuotaExhaustedError(err));
          assert.equal(err.details.poolId, 'codex');
          assert.equal(err.details.retryAfterMs, 120_000);
          return true;
        }
      );

      // Ordinary HTTP 500 failure -> plain Error
      await assert.rejects(
        () => client.runTurn({ threadId, text: 'ordinary-fail' }),
        (err: unknown) => {
          assert.equal(isQuotaExhaustedError(err), false);
          return true;
        }
      );

      // Interrupted turn -> plain Error (not quota)
      await assert.rejects(
        () => client.runTurn({ threadId, text: 'interrupted-turn' }),
        (err: unknown) => {
          assert.equal(isQuotaExhaustedError(err), false);
          return true;
        }
      );
    } finally {
      client.dispose();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AntigravityHeliumDriver escapes embedded NUL bytes across coding/planning/review/follow-up argv without altering literal backslashes or other args, and surfaces sync spawn errors', async () => {
  assert.equal(sanitizePromptForArgv('plain text'), 'plain text');
  assert.equal(sanitizePromptForArgv('literal \\0 stays \\0'), 'literal \\0 stays \\0');
  assert.equal(sanitizePromptForArgv('path C:\\new\\test'), 'path C:\\new\\test');
  assert.equal(sanitizePromptForArgv('a\0b\\0c\0d'), 'a\\0b\\0c\\0d');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-agy-nul-'));
  try {
    const argvLogPath = path.join(tmpDir, 'argv-log.jsonl');
    const fakeAgy = writeExecutableScript(
      tmpDir,
      'agy-capture-argv.js',
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)) + '\\n', 'utf8');
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-nul',
    status: 'SUCCESS',
    response: 'ok',
    structured_output: { ok: true }
  }
}));
`
    );

    const driver = new AntigravityHeliumDriver(fakeAgy);
    const rawPromptWithNul = 'prefix\0middle literal=\\0 path=C:\\foo\\bar\0suffix';
    const expectedPromptArg = 'prefix\\0middle literal=\\0 path=C:\\foo\\bar\\0suffix';

    // 1. Coding path (runHelium)
    const hRes = await driver.runHelium({
      prompt: rawPromptWithNul,
      cwd: tmpDir,
      model: 'gemini-helium-high',
      resumeConversationId: 'resume-123',
    });
    assert.equal(hRes.status, 'SUCCESS');

    // 2. Planning / Review / Follow-up paths (runReview)
    const planRes = await driver.runReview<{ ok: boolean }>({
      prompt: rawPromptWithNul,
      cwd: tmpDir,
      model: 'gemini-4-neon-medium',
      allowDocEdits: false,
      jsonSchema: { type: 'object', description: 'literal \\0 and actual \0 in schema' },
    });
    assert.equal(planRes.parsed.ok, true);

    const reviewRes = await driver.runReview<{ ok: boolean }>({
      prompt: rawPromptWithNul,
      cwd: tmpDir,
      model: 'claude-sonnet-5-5-medium',
      allowDocEdits: true,
      jsonSchema: { type: 'object' },
    });
    assert.equal(reviewRes.parsed.ok, true);

    const followUpRes = await driver.runReview<string>({
      prompt: rawPromptWithNul,
      cwd: tmpDir,
      model: 'claude-sonnet-5-5-medium',
      allowDocEdits: false,
      resumeConversationId: 'rev-thread-1',
    });
    assert.equal(followUpRes.rawText, 'ok');

    // Caller's source string must not be mutated (strings are immutable; verify rawPromptWithNul still has 2 NULs)
    assert.equal(rawPromptWithNul.split('\0').length - 1, 2);

    const calls = fs
      .readFileSync(argvLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.length, 4);

    for (const argv of calls) {
      assert.equal(argv[0], '-p');
      assert.equal(argv[1], expectedPromptArg);
      for (const item of argv) {
        assert.equal(item.includes('\0'), false, 'No argv element may contain a raw NUL byte');
      }
    }
    // Verify other args are preserved verbatim
    assert.ok(calls[0].includes('resume-123'));
    assert.ok(calls[1].includes('--sandbox'));
    assert.ok(calls[2].includes('--dangerously-skip-permissions'));
    assert.ok(calls[3].includes('rev-thread-1'));

    // 3. Synchronous spawn error (ERR_INVALID_ARG_VALUE) surfaces usefully for both runHelium and runReview
    const badBinaryDriver = new AntigravityHeliumDriver('/bin/agy\0bad');
    await assert.rejects(
      () =>
        badBinaryDriver.runHelium({
          prompt: 'hello',
          cwd: tmpDir,
          model: 'gemini-helium-high',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to start Antigravity CLI \(agy\)/);
        assert.match(err.message, /ERR_INVALID_ARG_VALUE|null bytes/i);
        return true;
      }
    );

    await assert.rejects(
      () =>
        badBinaryDriver.runReview({
          prompt: 'hello',
          cwd: tmpDir,
          model: 'gemini-4-neon-medium',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Failed to start Antigravity reviewer \(agy\)/);
        assert.match(err.message, /ERR_INVALID_ARG_VALUE|null bytes/i);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
