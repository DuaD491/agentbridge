import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const home = os.homedir();
const report = {
  timestamp: new Date().toISOString(),
  nodeVersion: process.version,
  hasNodeSqlite: false,
  codex: { found: false, paths: [], version: null, initializeResult: null, models: null, schemaHelp: null, error: null },
  antigravity: {
    agentApiExe: null,
    agentApiHelp: null,
    geminiBinContents: [],
    antigravityDirContents: [],
    lsProcesses: [],
    lsProbe: null,
    error: null,
  },
};

// Check built-in node:sqlite availability
try {
  await import('node:sqlite');
  report.hasNodeSqlite = true;
} catch {
  report.hasNodeSqlite = false;
}

// 1. Discover Codex binary in ~/.vscode-server/extensions
try {
  const extRoot = path.join(home, '.vscode-server', 'extensions');
  if (fs.existsSync(extRoot)) {
    const entries = fs.readdirSync(extRoot).filter((e) => e.startsWith('openai.chatgpt-'));
    for (const entry of entries) {
      const candidate = path.join(extRoot, entry, 'bin', 'linux-x86_64', 'codex');
      if (fs.existsSync(candidate)) {
        report.codex.paths.push(candidate);
      }
    }
  }
} catch (err) {
  report.codex.error = String(err);
}

if (report.codex.paths.length > 0) {
  const codexBin = report.codex.paths[report.codex.paths.length - 1];
  report.codex.found = true;
  try {
    report.codex.version = execFileSync(codexBin, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch (err) {
    report.codex.version = `error: ${err.message}`;
  }

  try {
    report.codex.schemaHelp = execFileSync(codexBin, ['app-server', '--help'], { encoding: 'utf8', timeout: 5000 }).trim();
  } catch (err) {
    report.codex.schemaHelp = `error: ${err.message}`;
  }

  // Probe codex app-server JSON-RPC over stdio: initialize + model/list
  await new Promise((resolve) => {
    const child = spawn(codexBin, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let stderrBuf = '';
    const responses = {};
    const timer = setTimeout(() => {
      report.codex.stderr = stderrBuf.slice(0, 2000);
      child.kill('SIGTERM');
      resolve();
    }, 10000);

    const send = (msg) => {
      child.stdin.write(JSON.stringify(msg) + '\n');
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.id === 1) {
            responses.init = parsed;
            send({ jsonrpc: '2.0', method: 'initialized', params: {} });
            send({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} });
          } else if (parsed.id === 2) {
            responses.models = parsed;
            clearTimeout(timer);
            child.kill('SIGTERM');
            resolve();
          }
        } catch {
          // ignore non-json lines
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      report.codex.error = String(err);
      clearTimeout(timer);
      resolve();
    });

    child.on('exit', () => {
      report.codex.initializeResult = responses.init ?? null;
      report.codex.models = responses.models ?? null;
      if (stderrBuf) report.codex.stderr = stderrBuf.slice(0, 2000);
      clearTimeout(timer);
      resolve();
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agentbridge-probe', version: '0.1.0' },
      },
    });
  });
}

// 2. Discover Antigravity CLI / AgentAPI / Language Server discovery mechanisms
try {
  const geminiBin = path.join(home, '.gemini', 'bin');
  if (fs.existsSync(geminiBin)) {
    report.antigravity.geminiBinContents = fs.readdirSync(geminiBin);
  }
  const agyAgentExe = path.join(geminiBin, 'agy');
  if (fs.existsSync(agyAgentExe)) {
    report.antigravity.agentApiExe = agyAgentExe;
    try {
      report.antigravity.modelsOutput = execFileSync(agyAgentExe, ['models'], {
        encoding: 'utf8',
        timeout: 15000,
      }).slice(0, 8000);
    } catch (err) {
      report.antigravity.modelsOutput = `error: ${err.message}\nstdout: ${err.stdout || ''}\nstderr: ${err.stderr || ''}`.slice(0, 4000);
    }
  }

  const agyAppDir = path.join(home, '.gemini', 'antigravity');
  if (fs.existsSync(agyAppDir)) {
    report.antigravity.antigravityDirContents = fs.readdirSync(agyAppDir);
  }

  // Check how Antigravity VS Code extension runs its language server in WSL (redacting any csrf token values)
  const psOut = execFileSync('ps', ['-ef'], { encoding: 'utf8', timeout: 5000 });
  report.antigravity.lsProcesses = psOut
    .split('\n')
    .filter((l) => /antigravity|language_server|gemini/i.test(l) && !l.includes('probe.mjs'))
    .map((l) => l.replace(/csrf[_-]token[=\s]+\S+/gi, 'csrf_token=<REDACTED>'))
    .slice(0, 20);

  // Also check if VS Code extensions folder has google/antigravity extension
  const extRoot = path.join(home, '.vscode-server', 'extensions');
  if (fs.existsSync(extRoot)) {
    report.antigravity.vscodeExtensions = fs
      .readdirSync(extRoot)
      .filter((e) => /antigravity|gemini|google/i.test(e));
  }

  // Probe ConversationService/ListConversations if ANTIGRAVITY_LS_ADDRESS is set
  if (process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
    const res = await fetch(
      `http://${process.env.ANTIGRAVITY_LS_ADDRESS}/product.v1.ConversationService/ListConversations`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': process.env.ANTIGRAVITY_CSRF_TOKEN,
        },
        body: JSON.stringify({ pageSize: 2 }),
      }
    );
    const bodyText = await res.text();
    report.antigravity.lsProbe = {
      status: res.status,
      ok: res.ok,
      sample: bodyText.slice(0, 1000),
    };
  }
} catch (err) {
  report.antigravity.error = String(err);
}

const outPath = path.join('/home/vladlohr/agentbridge/scripts/probe-report.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`Wrote probe report to ${outPath}`);
console.log(
  JSON.stringify(
    {
      codexFound: report.codex.found,
      codexVersion: report.codex.version,
      codexModelCount: report.codex.models?.result?.data?.length ?? null,
      agentApiExe: report.antigravity.agentApiExe,
      vscodeExtensions: report.antigravity.vscodeExtensions,
      lsProbeOk: report.antigravity.lsProbe?.ok ?? null,
    },
    null,
    2
  )
);
