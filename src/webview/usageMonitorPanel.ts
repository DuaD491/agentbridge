import crypto from 'node:crypto';
import * as vscode from 'vscode';
import type { AgentBridgeOrchestrator } from '../orchestrator/stateMachine.js';
import type { TelemetryStore } from '../telemetry/store.js';
import type { ActiveUsageManager } from '../usage/usageManager.js';

export class UsageMonitorPanel {
  private static currentPanel: UsageMonitorPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly orchestrator: AgentBridgeOrchestrator;
  private readonly telemetry: TelemetryStore;
  private readonly usageManager: ActiveUsageManager;
  private disposables: vscode.Disposable[] = [];

  public static createOrShow(params: {
    extensionUri: vscode.Uri;
    orchestrator: AgentBridgeOrchestrator;
    telemetry: TelemetryStore;
    usageManager: ActiveUsageManager;
  }): UsageMonitorPanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (UsageMonitorPanel.currentPanel) {
      UsageMonitorPanel.currentPanel.panel.reveal(column);
      void UsageMonitorPanel.currentPanel.refreshAll(true);
      return UsageMonitorPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      'agentbridgeUsageMonitor',
      'AgentBridge: Active Usage & Bottleneck Monitor',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [params.extensionUri],
      }
    );

    UsageMonitorPanel.currentPanel = new UsageMonitorPanel(
      panel,
      params.orchestrator,
      params.telemetry,
      params.usageManager
    );
    return UsageMonitorPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    orchestrator: AgentBridgeOrchestrator,
    telemetry: TelemetryStore,
    usageManager: ActiveUsageManager
  ) {
    this.panel = panel;
    this.orchestrator = orchestrator;
    this.telemetry = telemetry;
    this.usageManager = usageManager;

    this.panel.webview.html = this.buildHtml();

    const onState = () => void this.pushData();
    const onQuota = () => void this.pushData();
    const onTelemetry = () => void this.pushData();

    this.orchestrator.on('stateChanged', onState);
    this.orchestrator.on('telemetryUpdated', onTelemetry);
    this.usageManager.on('quotaUpdated', onQuota);

    this.disposables.push({
      dispose: () => {
        this.orchestrator.off('stateChanged', onState);
        this.orchestrator.off('telemetryUpdated', onTelemetry);
        this.usageManager.off('quotaUpdated', onQuota);
      },
    });

    this.panel.webview.onDidReceiveMessage(
      async (msg) => {
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'ready') {
          await this.refreshAll(true);
        } else if (msg.type === 'refreshNow') {
          await this.refreshAll(true);
        } else if (msg.type === 'exportLogs') {
          await vscode.commands.executeCommand('agentbridge.exportTelemetry');
        } else if (msg.type === 'updatePolicy') {
          const cfg = vscode.workspace.getConfiguration('agentbridge');
          const allowed = new Set([
            'reviewerStrategy',
            'codexSharedReserve5hPct',
            'codexSharedReserveWeeklyPct',
            'sonnetMin5hPct',
            'sonnetMinWeeklyPct',
            'neonMin5hForHeliumReservePct',
            'neonMinWeeklyPct',
          ]);
          if (allowed.has(String(msg.key))) {
            await cfg.update(String(msg.key), msg.value, vscode.ConfigurationTarget.Global);
            await this.pushData();
          }
        }
      },
      null,
      this.disposables
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  public async refreshAll(forceLiveFetch: boolean): Promise<void> {
    try {
      const snap = await this.usageManager.getQuotaSnapshot(forceLiveFetch);
      if (forceLiveFetch) {
        await this.telemetry.recordQuotaSnapshot(snap, this.orchestrator.getSessionId());
      }
    } catch {
      // ignore fetch error
    }
    await this.pushData();
  }

  private async pushData(): Promise<void> {
    const state = this.orchestrator.getStateSnapshot();
    const summary = await this.telemetry.getSummary();
    void this.panel.webview.postMessage({
      type: 'dashboardData',
      state,
      summary,
    });
  }

  public dispose(): void {
    UsageMonitorPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const d = this.disposables.pop();
      d?.dispose();
    }
  }

  private buildHtml(): string {
    const nonce = crypto.randomBytes(16).toString('base64');
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AgentBridge Usage & Bottleneck Monitor</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --card: var(--vscode-editorWidget-background, rgba(128,128,128,0.08));
      --border: var(--vscode-panel-border, rgba(128,128,128,0.25));
      --muted: var(--vscode-descriptionForeground);
      --accent: var(--vscode-button-background);
      --accent-fg: var(--vscode-button-foreground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, rgba(128,128,128,0.35));
      --green: #2ea043;
      --amber: #d29922;
      --red: #f85149;
      --purple: #a371f7;
      --blue: #58a6ff;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 20px 24px 36px;
      font-family: var(--vscode-font-family);
      font-size: 13px;
      background: var(--bg);
      color: var(--fg);
    }
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 16px;
      gap: 12px;
      flex-wrap: wrap;
    }
    h1 {
      font-size: 18px;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn {
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: 5px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-sec {
      background: rgba(128,128,128,0.2);
      color: var(--fg);
    }
    .hero-banner {
      border: 1px solid var(--border);
      border-left: 4px solid var(--amber);
      border-radius: 8px;
      padding: 12px 16px;
      background: var(--card);
      margin-bottom: 18px;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px;
    }
    @media (max-width: 780px) {
      .hero-banner { grid-template-columns: 1fr; }
    }
    .hero-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .hero-val {
      font-size: 13.5px;
      font-weight: 600;
      line-height: 1.4;
    }
    .pools-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(265px, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .pool-card {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      background: var(--card);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .pool-card.shared-priority {
      border-color: rgba(163, 113, 247, 0.55);
    }
    .pool-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 8px;
    }
    .badge {
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      white-space: nowrap;
    }
    .badge-healthy { background: rgba(46,160,67,0.22); color: #3fb950; }
    .badge-conserving { background: rgba(210,153,34,0.22); color: #e3b341; }
    .badge-tight, .badge-depleted { background: rgba(248,81,73,0.25); color: #ff7b72; }
    .badge-priority { background: rgba(163,113,247,0.22); color: #d2a8ff; }

    .gauge-block { display: flex; flex-direction: column; gap: 4px; }
    .gauge-meta {
      display: flex;
      justify-content: space-between;
      font-size: 11.5px;
    }
    .gauge-track {
      height: 10px;
      background: rgba(128,128,128,0.2);
      border-radius: 5px;
      overflow: hidden;
      position: relative;
    }
    .gauge-fill {
      height: 100%;
      border-radius: 5px;
      transition: width 0.25s ease;
    }
    .sub-note {
      font-size: 11px;
      color: var(--muted);
    }
    .grid-2col {
      display: grid;
      grid-template-columns: 1.1fr 0.9fr;
      gap: 16px;
      margin-bottom: 20px;
    }
    @media (max-width: 820px) {
      .grid-2col { grid-template-columns: 1fr; }
    }
    .panel-box {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 14px 16px;
      background: var(--card);
    }
    .panel-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin: 0 0 12px;
    }
    .policy-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .field label {
      font-size: 11.5px;
      font-weight: 600;
    }
    select, input[type="number"] {
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 5px 8px;
      font-size: 12px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    th, td {
      text-align: left;
      padding: 7px 8px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      font-size: 10.5px;
      text-transform: uppercase;
      color: var(--muted);
      font-weight: 700;
    }
    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }
    .mini-kpi {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      background: rgba(128,128,128,0.06);
    }
    .mini-kpi .v { font-size: 17px; font-weight: 700; margin-top: 2px; }
    .mini-kpi .l { font-size: 10.5px; color: var(--muted); }
  </style>
</head>
<body>
  <div class="topbar">
    <div>
      <h1>Active AI Usage & Bottleneck Manager</h1>
      <div class="sub-note" id="lastSyncNote">Polling live 5-hour and weekly limits from Codex & Antigravity...</div>
    </div>
    <div style="display:flex; gap:8px;">
      <button class="btn btn-sec" id="exportBtn">Export Usage & Audit JSON</button>
      <button class="btn" id="refreshBtn">Refresh Quotas Now</button>
    </div>
  </div>

  <div class="hero-banner">
    <div>
      <div class="hero-label">Detected Active Bottleneck</div>
      <div class="hero-val" id="bnSummary">Analyzing quota windows...</div>
    </div>
    <div>
      <div class="hero-label">Next Review Active Routing Preview</div>
      <div class="hero-val" id="nextRouteSummary">Calculating optimal reviewer...</div>
    </div>
  </div>

  <div class="pools-grid" id="poolsGrid"></div>

  <div class="grid-2col">
    <div class="panel-box">
      <div class="panel-title">Dynamic Routing Policy (Shared Codex Protection)</div>
      <div class="field" style="margin-bottom:10px;">
        <label>Reviewer Selection Strategy</label>
        <select id="selStrategy">
          <option value="auto">Auto Cascade: Sonnet (5h/wk) -> Gemini Neon -> Codex Sol (Prioritize Saving Shared Codex)</option>
          <option value="sonnet">Pin Claude Sonnet 5.5 (Antigravity 3P Pool)</option>
          <option value="neon">Pin Gemini Neon (Antigravity Gemini Pool)</option>
          <option value="sol">Pin GPT-6.2-Sol (Shared Codex Pool)</option>
        </select>
      </div>
      <div class="policy-grid">
        <div class="field">
          <label>Shared Codex 5h Reserve Floor (%)</label>
          <input type="number" id="numCodex5h" min="5" max="80" />
        </div>
        <div class="field">
          <label>Shared Codex Weekly Reserve (%)</label>
          <input type="number" id="numCodexWk" min="5" max="80" />
        </div>
        <div class="field">
          <label>Sonnet Min 5h Remaining (%)</label>
          <input type="number" id="numSonnet5h" min="2" max="70" />
        </div>
        <div class="field">
          <label>Sonnet Min Weekly Remaining (%)</label>
          <input type="number" id="numSonnetWk" min="5" max="80" />
        </div>
        <div class="field">
          <label>Gemini 5h Reserve for Helium (%)</label>
          <input type="number" id="numNeon5h" min="5" max="75" />
        </div>
        <div class="field">
          <label>Gemini Weekly Reserve (%)</label>
          <input type="number" id="numNeonWk" min="5" max="80" />
        </div>
      </div>
    </div>

    <div class="panel-box">
      <div class="panel-title">Offload & Bottleneck History</div>
      <div class="kpi-strip">
        <div class="mini-kpi">
          <div class="l">Codex Offloaded</div>
          <div class="v" id="kpiOffloaded">0</div>
        </div>
        <div class="mini-kpi">
          <div class="l">Total Reviews</div>
          <div class="v" id="kpiReviews">0</div>
        </div>
        <div class="mini-kpi">
          <div class="l">Catch Rate</div>
          <div class="v" id="kpiCatch">0%</div>
        </div>
        <div class="mini-kpi">
          <div class="l">Sessions</div>
          <div class="v" id="kpiSessions">0</div>
        </div>
      </div>
      <div class="sub-note" style="font-weight:700;margin-bottom:6px;">Historical Bottleneck Frequency</div>
      <div id="bnBreakdownBox"></div>
      <div class="sub-note" style="font-weight:700;margin:10px 0 6px;">Reviews & Issues Caught by Model Family</div>
      <div id="familyBreakdownBox"></div>
    </div>
  </div>

  <div class="panel-box" style="margin-bottom:18px;">
    <div class="panel-title">Tracked Coding Sessions & Quota Impact</div>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Session Start</th>
            <th>Workspace</th>
            <th>Prompts / Tasks</th>
            <th>Astra Turns</th>
            <th>Helium Runs</th>
            <th>Reviewer Split (Sonnet / Neon / Sol)</th>
            <th>Codex 5h (Start -> Latest)</th>
            <th>Bottleneck</th>
          </tr>
        </thead>
        <tbody id="sessionsTbody"></tbody>
      </table>
    </div>
  </div>

  <div class="panel-box">
    <div class="panel-title">Dynamic Model Routing Audit Log</div>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>Chosen Reviewer</th>
            <th>Effort</th>
            <th>Quotas at Decision (Codex / Sonnet / Gemini 5h)</th>
            <th>Why Selected</th>
          </tr>
        </thead>
        <tbody id="routingTbody"></tbody>
      </table>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function formatCountdown(iso) {
      if (!iso) return 'Reset timer idle';
      const ms = Date.parse(iso) - Date.now();
      if (!Number.isFinite(ms) || ms <= 0) return 'Resetting soon';
      const mins = Math.round(ms / 60000);
      if (mins < 60) return 'Resets in ' + mins + 'm';
      const hrs = Math.floor(mins / 60);
      if (hrs < 48) return 'Resets in ' + hrs + 'h ' + (mins % 60) + 'm';
      const days = Math.floor(hrs / 24);
      return 'Resets in ' + days + 'd ' + (hrs % 24) + 'h';
    }

    function barColor(pct, isShared) {
      if (pct <= (isShared ? 25 : 15)) return '#f85149';
      if (pct <= (isShared ? 50 : 35)) return '#d29922';
      return '#2ea043';
    }

    function renderPoolCard(pool, extraTag) {
      const f5 = pool.fiveHour;
      const fw = pool.weekly;
      const burn5 = f5.burnRatio ? ' • ' + f5.burnRatio.toFixed(1) + 'x pace' : '';
      const burnW = fw.burnRatio ? ' • ' + fw.burnRatio.toFixed(1) + 'x pace' : '';

      return '<div class="pool-card ' + (pool.sharedAccountPriority ? 'shared-priority' : '') + '">' +
        '<div class="pool-head">' +
          '<div><strong>' + esc(pool.label) + '</strong><div class="sub-note">' + esc(pool.modelsCovered) + '</div></div>' +
          '<div style="display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end;">' +
            (extraTag ? '<span class="badge badge-priority">' + esc(extraTag) + '</span>' : '') +
            '<span class="badge badge-' + esc(pool.health) + '">' + esc(pool.health) + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="gauge-block">' +
          '<div class="gauge-meta"><span><strong>5-Hour Remaining</strong></span><span><strong>' + f5.remainingPct + '%</strong></span></div>' +
          '<div class="gauge-track"><div class="gauge-fill" style="width:' + f5.remainingPct + '%;background:' + barColor(f5.remainingPct, pool.sharedAccountPriority) + ';"></div></div>' +
          '<div class="sub-note">' + esc(formatCountdown(f5.resetsAtIso) + burn5) + '</div>' +
        '</div>' +
        '<div class="gauge-block">' +
          '<div class="gauge-meta"><span><strong>Weekly Remaining</strong></span><span><strong>' + fw.remainingPct + '%</strong></span></div>' +
          '<div class="gauge-track"><div class="gauge-fill" style="width:' + fw.remainingPct + '%;background:' + barColor(fw.remainingPct, pool.sharedAccountPriority) + ';"></div></div>' +
          '<div class="sub-note">' + esc(formatCountdown(fw.resetsAtIso) + burnW) + '</div>' +
        '</div>' +
      '</div>';
    }

    function bindPolicyControl(id, key, isNumber) {
      document.getElementById(id).addEventListener('change', (e) => {
        const val = isNumber ? Number(e.target.value) : e.target.value;
        vscode.postMessage({ type: 'updatePolicy', key, value: val });
      });
    }

    bindPolicyControl('selStrategy', 'reviewerStrategy', false);
    bindPolicyControl('numCodex5h', 'codexSharedReserve5hPct', true);
    bindPolicyControl('numCodexWk', 'codexSharedReserveWeeklyPct', true);
    bindPolicyControl('numSonnet5h', 'sonnetMin5hPct', true);
    bindPolicyControl('numSonnetWk', 'sonnetMinWeeklyPct', true);
    bindPolicyControl('numNeon5h', 'neonMin5hForHeliumReservePct', true);
    bindPolicyControl('numNeonWk', 'neonMinWeeklyPct', true);

    document.getElementById('refreshBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'refreshNow' });
    });

    document.getElementById('exportBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'exportLogs' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'dashboardData') return;
      const { state, summary } = msg;
      const snap = state.quotaSnapshot;
      const cfg = state.config;

      document.getElementById('selStrategy').value = cfg.reviewerStrategy || 'auto';
      document.getElementById('numCodex5h').value = cfg.thresholds.codexSharedReserve5hPct;
      document.getElementById('numCodexWk').value = cfg.thresholds.codexSharedReserveWeeklyPct;
      document.getElementById('numSonnet5h').value = cfg.thresholds.sonnetMin5hPct;
      document.getElementById('numSonnetWk').value = cfg.thresholds.sonnetMinWeeklyPct;
      document.getElementById('numNeon5h').value = cfg.thresholds.neonMin5hForHeliumReservePct;
      document.getElementById('numNeonWk').value = cfg.thresholds.neonMinWeeklyPct;

      if (snap) {
        document.getElementById('lastSyncNote').textContent =
          'Last synced: ' + new Date(snap.fetchedAtIso).toLocaleTimeString() + ' • Active Session: ' + state.sessionId.slice(0, 8);
        document.getElementById('bnSummary').textContent = snap.bottleneckSummary;
        document.getElementById('poolsGrid').innerHTML =
          renderPoolCard(snap.codex, 'Shared Account') +
          renderPoolCard(snap.claude, 'Tier 1 Reviewer') +
          renderPoolCard(snap.gemini, 'Helium + Tier 2 Neon');
      }

      if (state.previewRouting) {
        document.getElementById('nextRouteSummary').innerHTML =
          '<strong>' + esc(state.previewRouting.displayLabel) + '</strong><div class="sub-note" style="margin-top:2px;">' +
          esc(state.previewRouting.reason) + '</div>';
      }

      document.getElementById('kpiOffloaded').textContent = String(summary.codexReviewsOffloadedCount);
      document.getElementById('kpiReviews').textContent = String(summary.totalSolReviews);
      document.getElementById('kpiCatch').textContent = summary.solCatchRatePct + '%';
      document.getElementById('kpiSessions').textContent = String(summary.recentSessions.length);

      const poolNames = {
        codex: 'Codex (Shared)',
        antigravity_gemini: 'Antigravity Gemini (Helium/Neon)',
        antigravity_claude: 'Antigravity Claude (Sonnet)',
      };

      document.getElementById('bnBreakdownBox').innerHTML =
        summary.bottleneckBreakdown.length === 0
          ? '<div class="sub-note">No snapshots logged yet.</div>'
          : summary.bottleneckBreakdown.map((b) =>
              '<div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">' +
              '<span>' + esc(poolNames[b.pool] || b.pool) + '</span>' +
              '<strong>' + b.sharePct + '% (' + b.occurrences + 'x)</strong></div>'
            ).join('');

      document.getElementById('familyBreakdownBox').innerHTML =
        summary.reviewerFamilyBreakdown.length === 0
          ? '<div class="sub-note">No reviews executed yet.</div>'
          : summary.reviewerFamilyBreakdown.map((f) =>
              '<div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">' +
              '<span style="text-transform:uppercase;font-weight:600;">' + esc(f.family) + '</span>' +
              '<span>' + f.reviews + ' review(s) • ' + f.caught + ' issue pass(es) caught</span></div>'
            ).join('');

      const sBody = document.getElementById('sessionsTbody');
      if (!summary.recentSessions.length) {
        sBody.innerHTML = '<tr><td colspan="8" class="sub-note">No active sessions recorded yet.</td></tr>';
      } else {
        sBody.innerHTML = summary.recentSessions.map((s) => {
          const wsShort = s.workspacePath.split(/[\\\\/]/).pop() || s.workspacePath;
          const codexDelta = (s.startCodex5hPct !== null && s.latestCodex5hPct !== null)
            ? s.startCodex5hPct + '% -> ' + s.latestCodex5hPct + '%'
            : 'n/a';
          return '<tr>' +
            '<td>' + esc(new Date(s.startedAt).toLocaleString()) + '</td>' +
            '<td><code>' + esc(wsShort) + '</code></td>' +
            '<td>' + s.promptCount + ' / ' + s.delegatedTasksCount + '</td>' +
            '<td>' + s.codexAstraTurns + '</td>' +
            '<td>' + s.heliumRuns + '</td>' +
            '<td>Sonnet: <strong>' + s.sonnetReviews + '</strong> • Neon: <strong>' + s.neonReviews + '</strong> • Sol: ' + s.solReviews + '</td>' +
            '<td>' + esc(codexDelta) + '</td>' +
            '<td>' + esc(poolNames[s.dominantBottleneck] || s.dominantBottleneck) + '</td>' +
          '</tr>';
        }).join('');
      }

      const rBody = document.getElementById('routingTbody');
      if (!summary.recentRoutingDecisions.length) {
        rBody.innerHTML = '<tr><td colspan="5" class="sub-note">No automatic routing decisions logged yet.</td></tr>';
      } else {
        rBody.innerHTML = summary.recentRoutingDecisions.map((r) =>
          '<tr>' +
            '<td>' + esc(new Date(r.createdAt).toLocaleTimeString()) + '</td>' +
            '<td><strong>' + esc(r.chosenModel) + '</strong></td>' +
            '<td><code>' + esc(r.effort) + '</code></td>' +
            '<td>Codex ' + r.codex5hPct + '% • Sonnet ' + r.claude5hPct + '% • Gemini ' + r.gemini5hPct + '%</td>' +
            '<td>' + esc(r.reason) + '</td>' +
          '</tr>'
        ).join('');
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
