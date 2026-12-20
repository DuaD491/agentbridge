import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  renderSafeInlineMarkdown,
  renderSafeMarkdown,
} from '../src/markdown/markdownRenderer.js';

function loadBuildWebviewHtml(): (webview: any, extensionUri?: any) => string {
  const srcPath = path.resolve(process.cwd(), 'src/webview/webviewHtml.ts');
  const source = fs.readFileSync(srcPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const mod = { exports: {} as any };
  const fakeRequire = (id: string) => {
    if (id === 'vscode') {
      return {
        Uri: {
          joinPath: (base: any, ...segs: string[]) => ({
            toString: () => `${base.toString()}/${segs.join('/')}`,
          }),
        },
      };
    }
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(fakeRequire, mod, mod.exports);
  return mod.exports.buildWebviewHtml;
}

class FakeClassList {
  private set = new Set<string>();
  constructor(initial = '') {
    this.setFromString(initial);
  }
  setFromString(str: string): void {
    this.set = new Set(str.split(/\s+/).filter(Boolean));
  }
  add(...names: string[]): void {
    names.forEach((n) => this.set.add(n));
  }
  remove(...names: string[]): void {
    names.forEach((n) => this.set.delete(n));
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean): boolean {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name);
    else this.set.delete(name);
    return next;
  }
  toString(): string {
    return [...this.set].join(' ');
  }
}

class FakeElement {
  public tagName: string;
  public id = '';
  public attrs = new Map<string, string>();
  public classList = new FakeClassList();
  public children: FakeElement[] = [];
  public parentNode: FakeElement | null = null;
  public textContent = '';
  public value = '';
  public checked = false;
  public disabled = false;
  public title = '';
  public style: Record<string, string> = {};
  public scrollTop = 0;
  public scrollHeight = 400;
  public clientHeight = 200;
  private listeners = new Map<string, Array<(e?: any) => void>>();
  private _innerHTML = '';
  private _open = false;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get open(): boolean {
    return this._open;
  }
  set open(val: boolean) {
    const bool = Boolean(val);
    this._open = bool;
    if (bool) this.attrs.set('open', '');
    else this.attrs.delete('open');
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  set className(val: string) {
    this.classList.setFromString(val);
    this.attrs.set('class', val);
  }
  get className(): string {
    return this.classList.toString();
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.classList.toString() || null;
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  setAttribute(name: string, value: string): void {
    const str = String(value);
    this.attrs.set(name, str);
    if (name === 'id') this.id = str;
    if (name === 'class') this.classList.setFromString(str);
    if (name === 'open') this._open = true;
  }

  addEventListener(type: string, cb: (e?: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  dispatchEvent(event: { type: string; target?: any }): void {
    const list = this.listeners.get(event.type) ?? [];
    for (const cb of list) {
      cb({ target: event.target ?? this, ...event });
    }
  }

  toggleOpen(next: boolean): void {
    this.open = next;
    this.dispatchEvent({ type: 'toggle' });
  }

  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(newNode: FakeElement, refNode: FakeElement | null): FakeElement {
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    newNode.parentNode = this;
    if (!refNode) {
      this.children.push(newNode);
      return newNode;
    }
    const idx = this.children.indexOf(refNode);
    if (idx === -1) this.children.push(newNode);
    else this.children.splice(idx, 0, newNode);
    return newNode;
  }

  replaceChild(newNode: FakeElement, oldNode: FakeElement): FakeElement {
    const idx = this.children.indexOf(oldNode);
    if (idx === -1) throw new Error('oldNode not found');
    if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
    oldNode.parentNode = null;
    newNode.parentNode = this;
    this.children[idx] = newNode;
    return oldNode;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  public setRawInnerHTML(html: string): void {
    this._innerHTML = html;
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  set innerHTML(html: string) {
    this._innerHTML = html;
    this.children = [];
    parseHtmlInto(html, this);
  }

  matches(selector: string): boolean {
    return matchesSimpleSelector(this, selector);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const ch of node.children) {
        if (matchesSimpleSelector(ch, selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  let rest = selector.trim();
  const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[1].length);
  }
  const classMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  for (const m of classMatches) {
    if (!el.classList.contains(m[1])) return false;
  }
  const attrMatches = [...rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)];
  for (const m of attrMatches) {
    const key = m[1];
    const val = m[2];
    if (!el.attrs.has(key)) return false;
    if (val !== undefined && el.attrs.get(key) !== val) return false;
  }
  return true;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);

function parseHtmlInto(html: string, root: FakeElement): void {
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)\s*(\/?)>/g;
  const stack: Array<{ el: FakeElement; contentStart: number }> = [{ el: root, contentStart: 0 }];
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    const full = m[0];
    const tag = m[1].toLowerCase();
    const attrStr = m[2] || '';
    const selfClosing = m[3] === '/' || VOID_TAGS.has(tag);

    if (full.startsWith('</')) {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].el.tagName === tag.toUpperCase()) {
          for (let j = stack.length - 1; j >= i; j--) {
            stack[j].el.setRawInnerHTML(html.slice(stack[j].contentStart, m.index));
          }
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const el = new FakeElement(tag);
    const attrRe = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrStr)) !== null) {
      el.setAttribute(am[1], am[2] ?? '');
    }
    stack[stack.length - 1].el.appendChild(el);
    if (!selfClosing) {
      stack.push({ el, contentStart: m.index + full.length });
    }
  }
}

function createWebviewHarness() {
  const buildWebviewHtml = loadBuildWebviewHtml();
  const html = buildWebviewHtml(
    {
      cspSource: 'vscode-webview:',
      asWebviewUri: (u: any) => u,
    },
    { toString: () => 'vscode-webview://ext' }
  );

  // Extract inline script (the second script tag, without src)
  const scriptMatches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const inlineScript = scriptMatches.find((m) => !/\bsrc=/.test(m[1]))?.[2];
  assert.ok(inlineScript, 'inline webview script must exist');

  // Register all elements with id attributes from HTML
  const byId = new Map<string, FakeElement>();
  const idMatches = [...html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bid="([^"]+)"[^>]*>/g)];
  for (const m of idMatches) {
    const el = new FakeElement(m[1]);
    el.setAttribute('id', m[2]);
    if (m[2] === 'pane-chat') el.classList.add('view-pane', 'active');
    byId.set(m[2], el);
  }

  const paneChat = byId.get('pane-chat')!;
  const timeline = byId.get('timeline')!;
  paneChat.scrollHeight = 1000;
  paneChat.clientHeight = 300;
  paneChat.scrollTop = 0;

  const postedMessages: any[] = [];
  const windowListeners = new Map<string, Array<(e: any) => void>>();
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();

  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    querySelector: () => new FakeElement('div'),
    querySelectorAll: () => [],
  };

  const sandbox = {
    acquireVsCodeApi: () => ({
      postMessage: (msg: any) => postedMessages.push(msg),
    }),
    document,
    window: {
      addEventListener: (type: string, cb: (e: any) => void) => {
        const list = windowListeners.get(type) ?? [];
        list.push(cb);
        windowListeners.set(type, list);
      },
    },
    AgentBridgeMarkdown: {
      renderSafeMarkdown,
      renderSafeInlineMarkdown,
    },
    setTimeout: (cb: () => void) => {
      const id = nextTimerId++;
      timers.set(id, cb);
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    Date,
    JSON,
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    Math,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(inlineScript, sandbox);

  const sendMessage = (msg: any) => {
    for (const cb of windowListeners.get('message') ?? []) {
      cb({ data: msg });
    }
  };

  const flushTimers = () => {
    const pending = [...timers.entries()];
    timers.clear();
    for (const [, cb] of pending) {
      cb();
    }
  };

  const sendState = (orchestrator: any, extra: any = {}) => {
    const msg = {
      type: 'state',
      workspacePath: '/repo',
      startupWarnings: [],
      models: { codexModels: [], heliumModels: [] },
      savedSessions: [],
      codexThreads: [],
      prompts: [],
      orchestrator: {
        sessionId: 'sess-a',
        sessionTitle: 'Session A',
        sessionWorkspacePath: '/repo',
        phase: 'idle',
        liveActivity: '',
        timeline: [],
        quotaSnapshot: null,
        quotaWait: null,
        blockedPools: [],
        previewRouting: null,
        memory: {},
        activeTask: null,
        config: {
          astraModel: 'gpt-6.3-astra',
          astraEffort: 'medium',
          heliumModel: 'gemini-helium-high',
          reviewerStrategy: 'auto',
          solModel: 'gpt-6.2-sol',
          heliumSkipPermissions: true,
        },
        ...orchestrator,
      },
      ...extra,
    };
    sendMessage(msg);
  };

  return { html, byId, paneChat, timeline, postedMessages, sendState, sendMessage, flushTimers, pendingTimerCount: () => timers.size };
}

test('Webview HTML preserves CSP, nonce, and restricts Astra effort dropdown to low/medium/high', () => {
  const { html, byId, sendState } = createWebviewHarness();

  assert.match(html, /Content-Security-Policy" content="default-src 'none';/);
  assert.match(html, /<script nonce="[^"]+"/);

  const selectMatch = html.match(/<select id="selAstraEffort">([\s\S]*?)<\/select>/);
  assert.ok(selectMatch, 'selAstraEffort dropdown must exist');
  const options = [...selectMatch[1].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(options, ['low', 'medium', 'high']);

  // Legacy xhigh/max config values normalize to 'high' in the UI dropdown
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'xhigh',
      heliumModel: 'gemini-helium-high',
      reviewerStrategy: 'auto',
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
  });
  assert.equal(byId.get('selAstraEffort')!.value, 'high');
});

test('Webview timeline preserves independent disclosure state, DOM nodes, scroll position, and doc links across refreshes', () => {
  const { paneChat, timeline, postedMessages, sendState } = createWebviewHarness();

  const baseEntries = [
    {
      id: 'entry-plan-1',
      timestamp: '2026-12-20T20:00:00.000Z',
      role: 'astra',
      kind: 'plan_handoff',
      model: 'gpt-6.3-astra',
      effort: 'high',
      markdown: 'Objective: **Fix** <script>alert(1)</script>',
    },
    {
      id: 'entry-helium-1',
      timestamp: '2026-12-20T20:01:00.000Z',
      role: 'helium',
      kind: 'helium_report',
      title: 'Helium Pass #1',
      model: 'gemini-helium-high',
      markdown: 'Done with pass 1.',
    },
    {
      id: 'entry-sol-1',
      timestamp: '2026-12-20T20:02:00.000Z',
      role: 'sol',
      kind: 'sol_approved',
      reviewerLabel: 'Claude Sonnet 5.5 (High)',
      effort: 'high',
      routingReason: 'Auto -> Sonnet: healthy quota',
      optionalNotes: ['Minor optional note'],
      docsUpdated: [{ file: 'README.md', summary: 'Updated notes', location_source: 'inferred' }],
      markdown: 'All checks passed.',
    },
  ];

  // Initial render (auto-scrolls to bottom)
  paneChat.scrollHeight = 1000;
  paneChat.clientHeight = 300;
  paneChat.scrollTop = 0;
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: baseEntries });
  assert.equal(paneChat.scrollTop, 1000);

  const planNode = timeline.querySelector('details[data-entry-id="entry-plan-1"][data-disclosure-kind="step"]')!;
  const heliumNode = timeline.querySelector('details[data-entry-id="entry-helium-1"][data-disclosure-kind="step"]')!;
  const routingNode = timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="routing"]')!;
  const notesNode = timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="notes"]')!;

  assert.ok(planNode && heliumNode && routingNode && notesNode);
  assert.equal(planNode.open, false);
  assert.equal(heliumNode.open, false);
  assert.equal(routingNode.open, false);
  assert.equal(notesNode.open, false);

  // Markdown safety preserved: raw <script> tag must be escaped
  assert.ok(!planNode.innerHTML.includes('<script>'));
  assert.ok(planNode.innerHTML.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // User scrolls up to inspect earlier pass, opens plan + routing, leaves helium + notes closed
  paneChat.scrollTop = 120;
  planNode.toggleOpen(true);
  routingNode.toggleOpen(true);

  // Repeated quota, status, and progress updates with unchanged timeline
  sendState({
    sessionId: 'sess-a',
    phase: 'helium_coding',
    liveActivity: 'Running tests...',
    timeline: baseEntries,
  });
  sendState({
    sessionId: 'sess-a',
    phase: 'sol_reviewing',
    liveActivity: 'Reviewing diff...',
    quotaSnapshot: {
      fetchedAtIso: '2026-12-20T20:03:00.000Z',
      codex: { fiveHour: { remainingPct: 60 }, weekly: { remainingPct: 70 } },
      claude: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
      gemini: { fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 85 } },
    },
    timeline: baseEntries,
  });

  // Exact DOM nodes preserved (not recreated!) and scroll reading position intact
  assert.strictEqual(
    timeline.querySelector('details[data-entry-id="entry-plan-1"][data-disclosure-kind="step"]'),
    planNode
  );
  assert.strictEqual(
    timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="routing"]'),
    routingNode
  );
  assert.equal(planNode.open, true);
  assert.equal(routingNode.open, true);
  assert.equal(heliumNode.open, false);
  assert.equal(notesNode.open, false);
  assert.equal(paneChat.scrollTop, 120);

  // New message arrives while user is scrolled up -> existing disclosures stay open, scroll stays put!
  const withNewMsg = [
    ...baseEntries,
    {
      id: 'entry-user-2',
      timestamp: '2026-12-20T20:04:00.000Z',
      role: 'user',
      kind: 'message',
      markdown: 'Follow-up question',
    },
  ];
  sendState({ sessionId: 'sess-a', phase: 'astra_planning', timeline: withNewMsg });
  assert.equal(planNode.open, true);
  assert.equal(routingNode.open, true);
  assert.equal(heliumNode.open, false);
  assert.equal(notesNode.open, false);
  assert.equal(paneChat.scrollTop, 120, 'must preserve reading position when scrolled up');

  // Manually closing a previously opened disclosure stays closed across refreshes
  planNode.toggleOpen(false);
  notesNode.toggleOpen(true);
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: withNewMsg });
  assert.equal(planNode.open, false);
  assert.equal(notesNode.open, true);
  assert.equal(routingNode.open, true);

  // Doc jump handler fires exactly once (no duplicate listeners added across refreshes)
  postedMessages.length = 0;
  const docBtn = timeline.querySelector('.doc-jump-btn')!;
  docBtn.click();
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: 'openFileLine', file: 'README.md', line: 1 },
  ]);

  // Auto-follow works when user IS at the bottom
  paneChat.scrollHeight = 1200;
  paneChat.clientHeight = 300;
  paneChat.scrollTop = paneChat.scrollHeight - paneChat.clientHeight;
  sendState({
    sessionId: 'sess-a',
    phase: 'idle',
    timeline: [
      ...withNewMsg,
      {
        id: 'entry-astra-3',
        timestamp: '2026-12-20T20:05:00.000Z',
        role: 'astra',
        kind: 'message',
        markdown: 'Answer!',
      },
    ],
  });
  assert.equal(paneChat.scrollTop, paneChat.scrollHeight, 'must auto-follow when at bottom');

  // Switching to unrelated session must NOT carry over expansion state (even with matching entry IDs!)
  sendState({ sessionId: 'sess-b', phase: 'idle', timeline: baseEntries });
  assert.equal(
    timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="routing"]')!.open,
    false
  );
  assert.equal(
    timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="notes"]')!.open,
    false
  );

  // Switching back to sess-a restores sess-a's own independent expansion state
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: baseEntries });
  assert.equal(
    timeline.querySelector('details[data-entry-id="entry-plan-1"][data-disclosure-kind="step"]')!.open,
    false
  );
  assert.equal(
    timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="routing"]')!.open,
    true
  );
  assert.equal(
    timeline.querySelector('details[data-entry-id="entry-sol-1"][data-disclosure-kind="notes"]')!.open,
    true
  );
});

test('Webview sidebar review pass checkbox, accessible priority controls, inactive state, and helium_final rendering', () => {
  const { html, byId, timeline, postedMessages, sendState } = createWebviewHarness();

  // Checkbox label and explanation exist
  assert.match(html, /<label for="chkEnableReviewPass"[^>]*>Enable review pass<\/label>/);
  assert.match(html, /Disabling this always skips independent review/);
  assert.match(html, /small, low-risk changes or one small, isolated feature/);
  assert.match(html, /Pinned choices stay first preference/);

  // Render enabled state with default order
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: true,
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
    quotaSnapshot: {
      fetchedAtIso: '2026-12-20T20:00:00.000Z',
      codex: { fiveHour: { remainingPct: 60 }, weekly: { remainingPct: 70 } },
      claude: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
      gemini: { fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 85 } },
    },
    previewRouting: { family: 'sonnet', reason: 'Auto (sonnet -> neon -> sol) -> Sonnet' },
  });

  const chk = byId.get('chkEnableReviewPass')!;
  const revSection = byId.get('reviewerSettingsSection')!;
  const listEl = byId.get('reviewerPriorityList')!;
  assert.equal(chk.checked, true);
  assert.equal(revSection.classList.contains('inactive-section'), false);
  assert.equal(revSection.getAttribute('aria-disabled'), 'false');
  assert.equal(byId.get('selReviewerStrategy')!.disabled, false);
  assert.equal(byId.get('selSolModel')!.disabled, false);

  const buttons = listEl.querySelectorAll('.priority-move-btn');
  assert.equal(buttons.length, 6);
  // First item's Up and last item's Down are disabled
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[0].getAttribute('aria-label'), 'Move Claude Sonnet 5.5 up');
  assert.equal(buttons[1].disabled, false);
  assert.equal(buttons[4].disabled, false);
  assert.equal(buttons[5].disabled, true);

  // Move Neon (index 1) up -> emits ['neon', 'sonnet', 'sol']
  postedMessages.length = 0;
  buttons[2].click();
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: 'updateSetting', key: 'reviewerPriorityOrder', value: ['neon', 'sonnet', 'sol'] },
  ]);

  // Toggle review checkbox off -> emits reviewPassEnabled: false
  postedMessages.length = 0;
  chk.checked = false;
  chk.dispatchEvent({ type: 'change' });
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: 'updateSetting', key: 'reviewPassEnabled', value: false },
  ]);

  // When disabled, reviewer settings are visibly inactive without losing preferences
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: false,
      reviewerStrategy: 'neon',
      reviewerPriorityOrder: ['neon', 'sol', 'sonnet'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
    quotaSnapshot: {
      fetchedAtIso: '2026-12-20T20:00:00.000Z',
      codex: { fiveHour: { remainingPct: 60 }, weekly: { remainingPct: 70 } },
      claude: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
      gemini: { fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 85 } },
    },
    previewRouting: null,
    timeline: [
      {
        id: 'hf-1',
        timestamp: '2026-12-20T20:05:00.000Z',
        role: 'helium',
        kind: 'helium_final',
        model: 'gemini-helium-high',
        reviewSkipped: true,
        reviewSkipSource: 'setting',
        reviewSkipReason: 'Disabled <script>x</script>',
        markdown: 'Final summary with **safe** <img src=x onerror=alert(1)>',
      },
    ],
  });

  assert.equal(chk.checked, false);
  assert.equal(revSection.classList.contains('inactive-section'), true);
  assert.equal(revSection.getAttribute('aria-disabled'), 'true');
  assert.equal(byId.get('selReviewerStrategy')!.disabled, true);
  assert.equal(byId.get('selReviewerStrategy')!.value, 'neon', 'pinned preference preserved while disabled');
  assert.equal(byId.get('selSolModel')!.disabled, true);
  assert.equal(byId.get('reviewDisabledNotice')!.style.display, 'block');
  assert.ok(byId.get('quotaPills')!.innerHTML.includes('Rev: OFF'));
  listEl.querySelectorAll('.priority-move-btn').forEach((b) => {
    assert.equal(b.disabled, true, 'all move buttons disabled when review pass is off');
  });

  // helium_final card shows skipped reason safely and never claims "Verified by"
  const finalHtml = timeline.firstElementChild!.innerHTML;
  assert.ok(finalHtml.includes('Review skipped (setting)'));
  assert.ok(!finalHtml.includes('Verified by'));
  assert.ok(finalHtml.includes('No independent review'));
  assert.ok(!finalHtml.includes('<script>'));
  assert.ok(finalHtml.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(!finalHtml.includes('<img '));
});

test('Webview Reviewer Thinking Effort dropdown syncs, normalizes, disables when review is off, and shows honest effective effort labels', () => {
  const { html, byId, timeline, postedMessages, sendState } = createWebviewHarness();

  const selectMatch = html.match(/<select id="selReviewerEffort">([\s\S]*?)<\/select>/);
  assert.ok(selectMatch, 'selReviewerEffort dropdown must exist');
  const options = [...selectMatch[1].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(options, ['low', 'medium', 'high']);

  const selRevEffort = byId.get('selReviewerEffort')!;

  // Missing/invalid setting normalizes to 'medium'; fixed preview displays 'fixed'
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'high',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: true,
      reviewerEffort: 'bogus',
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
    quotaSnapshot: {
      fetchedAtIso: '2026-12-20T20:00:00.000Z',
      codex: { fiveHour: { remainingPct: 60 }, weekly: { remainingPct: 70 } },
      claude: { fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
      gemini: { fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 85 } },
    },
    previewRouting: {
      family: 'neon',
      effort: 'medium',
      effortMode: 'fixed',
      reason: 'Auto -> Neon (Gemini Neon has fixed/unspecified effort (requested medium).)',
    },
  });

  assert.equal(selRevEffort.value, 'medium');
  assert.equal(selRevEffort.disabled, false);
  assert.equal(byId.get('selAstraEffort')!.value, 'high', 'Astra effort remains independent');
  assert.ok(byId.get('quotaPills')!.innerHTML.includes('Rev: NEON (fixed)'));
  assert.ok(byId.get('activeRouteReason')!.textContent.includes('fixed/unspecified effort'));

  // Changing dropdown emits updateSetting message
  postedMessages.length = 0;
  selRevEffort.value = 'low';
  selRevEffort.dispatchEvent({ type: 'change' });
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: 'updateSetting', key: 'reviewerEffort', value: 'low' },
  ]);

  // When review is off, dropdown is disabled while preserving user selection & plan_handoff shows 'review off'
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'high',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: false,
      reviewerEffort: 'low',
      reviewerStrategy: 'neon',
      reviewerPriorityOrder: ['neon', 'sol', 'sonnet'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
    timeline: [
      {
        id: 'plan-skip-1',
        timestamp: '2026-12-20T20:05:00.000Z',
        role: 'astra',
        kind: 'plan_handoff',
        model: 'gpt-6.3-astra',
        reviewSkipped: true,
        reviewSkipSource: 'setting',
        markdown: 'Skipped review plan.',
      },
      {
        id: 'plan-run-1',
        timestamp: '2026-12-20T20:06:00.000Z',
        role: 'astra',
        kind: 'plan_handoff',
        model: 'gpt-6.3-astra',
        effort: 'low',
        reviewSkipped: false,
        markdown: 'Reviewed plan.',
      },
    ],
  });

  assert.equal(selRevEffort.disabled, true);
  assert.equal(selRevEffort.value, 'low', 'preference preserved while disabled');
  assert.ok(timeline.children[0].innerHTML.includes('review off'));
  assert.ok(timeline.children[1].innerHTML.includes('review effort: low'));

  // Legacy above-high clamps to 'high'
  sendState({
    config: {
      astraModel: 'gpt-6.3-astra',
      astraEffort: 'medium',
      heliumModel: 'gemini-helium-high',
      reviewPassEnabled: true,
      reviewerEffort: 'xhigh',
      reviewerStrategy: 'auto',
      reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
      solModel: 'gpt-6.2-sol',
      heliumSkipPermissions: true,
    },
  });
  assert.equal(selRevEffort.value, 'high');
});

function loadSidebarProviderClass(vscodeStub: any): any {
  const srcPath = path.resolve(process.cwd(), 'src/webview/sidebarProvider.ts');
  const source = fs.readFileSync(srcPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const mod = { exports: {} as any };
  const fakeRequire = (id: string) => {
    if (id === 'vscode') return vscodeStub;
    if (id === '../orchestrator/schemas.js') {
      return {
        clampAstraEffort: (v: any) => v,
        normalizeReviewerEffort: (v: any) => v,
      };
    }
    if (id === '../usage/usageManager.js') {
      return { normalizeReviewerPriorityOrder: (v: any) => v };
    }
    if (id === '../prompts/promptStore.js') {
      return { AGENT_PROMPT_LABELS: {}, AGENT_PROMPT_ROLES: [] };
    }
    if (id === './webviewHtml.js') {
      return { buildWebviewHtml: () => '<!DOCTYPE html><html></html>' };
    }
    return require(id);
  };
  const fn = new Function('require', 'module', 'exports', transpiled);
  fn(fakeRequire, mod, mod.exports);
  return mod.exports.AgentBridgeSidebarProvider;
}

test('Webview Copy button renders on nonempty entries, keeps disclosures isolated, handles feedback/retry/stale responses, and avoids duplicate listeners', () => {
  const { byId, timeline, postedMessages, sendState, sendMessage, flushTimers, pendingTimerCount } = createWebviewHarness();

  const entries = [
    {
      id: 'u-1',
      timestamp: '2026-12-20T21:00:00.000Z',
      role: 'user',
      kind: 'message',
      markdown: 'Please fix `foo`\n```ts\nconst x = 1;\n```',
    },
    {
      id: 'plan-1',
      timestamp: '2026-12-20T21:01:00.000Z',
      role: 'astra',
      kind: 'plan_handoff',
      model: 'gpt-6.3-astra',
      effort: 'high',
      markdown: '  Plan step 1\n- Item A',
    },
    {
      id: 'h-1',
      timestamp: '2026-12-20T21:02:00.000Z',
      role: 'helium',
      kind: 'helium_report',
      title: 'Helium Pass #1',
      markdown: 'Pass 1 notes.',
    },
    {
      id: 'sol-1',
      timestamp: '2026-12-20T21:03:00.000Z',
      role: 'sol',
      kind: 'sol_approved',
      reviewerLabel: 'Claude Sonnet 5.5',
      markdown: 'Approved with [link](https://example.com).',
    },
    {
      id: 'empty-1',
      timestamp: '2026-12-20T21:04:00.000Z',
      role: 'system',
      kind: 'status',
      markdown: '   \n\t  ',
    },
    {
      id: '',
      timestamp: '2026-12-20T21:05:00.000Z',
      role: 'astra',
      kind: 'message',
      markdown: 'Entry without ID',
    },
  ];

  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: entries });

  const copyButtons = timeline.querySelectorAll('.copy-msg-btn');
  assert.equal(copyButtons.length, 4, 'only nonempty entries with IDs get Copy buttons');

  const userBtn = copyButtons.find((b) => b.getAttribute('data-entry-id') === 'u-1')!;
  const planBtn = copyButtons.find((b) => b.getAttribute('data-entry-id') === 'plan-1')!;
  const heliumBtn = copyButtons.find((b) => b.getAttribute('data-entry-id') === 'h-1')!;
  const solBtn = copyButtons.find((b) => b.getAttribute('data-entry-id') === 'sol-1')!;
  assert.ok(userBtn && planBtn && heliumBtn && solBtn);

  // Accessible attributes & button type
  for (const btn of copyButtons) {
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.getAttribute('type'), 'button');
    assert.ok((btn.getAttribute('aria-label') || '').includes('Copy'));
    assert.ok((btn.getAttribute('title') || '').includes('Copy'));
    assert.equal(btn.getAttribute('data-copy-state'), 'idle');
    assert.equal(btn.listenerCount('click'), 1);
  }

  // Expandable pass Copy button must be outside <details> / <summary> so clicking never toggles disclosure
  const planDetails = timeline.querySelector('details[data-entry-id="plan-1"][data-disclosure-kind="step"]')!;
  assert.equal(planDetails.querySelector('.copy-msg-btn'), null, 'Copy button must not sit inside <details>');
  assert.equal(planDetails.open, false);

  postedMessages.length = 0;
  planBtn.click();
  assert.equal(planDetails.open, false, 'clicking Copy must not open collapsed step');
  assert.equal(postedMessages.length, 1);
  const req1 = postedMessages[0];
  assert.equal(req1.type, 'copyTimelineMessage');
  assert.equal(req1.sessionId, 'sess-a');
  assert.equal(req1.itemId, 'plan-1');
  assert.equal(typeof req1.requestId, 'string');
  assert.equal(planBtn.getAttribute('data-copy-state'), 'pending');
  assert.equal(planBtn.disabled, true);
  assert.notEqual(planBtn.textContent, 'Copied', 'must not show Copied before success response');

  // Duplicate click while pending is ignored
  planBtn.click();
  assert.equal(postedMessages.length, 1);

  // Stale/mismatched response is ignored
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: 'stale-req',
    sessionId: 'sess-a',
    itemId: 'plan-1',
    ok: true,
  });
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: req1.requestId,
    sessionId: 'sess-other',
    itemId: 'plan-1',
    ok: true,
  });
  assert.equal(planBtn.getAttribute('data-copy-state'), 'pending');

  // Valid success response -> shows Copied, announces, then restores after timeout
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: req1.requestId,
    sessionId: 'sess-a',
    itemId: 'plan-1',
    ok: true,
  });
  assert.equal(planBtn.getAttribute('data-copy-state'), 'copied');
  assert.equal(planBtn.textContent, 'Copied');
  assert.equal(planBtn.classList.contains('copied'), true);
  assert.equal(planBtn.disabled, false);
  assert.ok(byId.get('copyLiveRegion')!.textContent.includes('Copied'));
  assert.equal(pendingTimerCount(), 1);

  flushTimers();
  assert.equal(planBtn.getAttribute('data-copy-state'), 'idle');
  assert.equal(planBtn.textContent, 'Copy');
  assert.equal(planBtn.classList.contains('copied'), false);
  assert.equal(planBtn.getAttribute('aria-label'), planBtn.getAttribute('data-default-aria-label'));

  // Failure response -> clear retryable error feedback (HTML safely rendered as textContent), retry succeeds
  postedMessages.length = 0;
  solBtn.click();
  const reqFail = postedMessages[0];
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: reqFail.requestId,
    sessionId: 'sess-a',
    itemId: 'sol-1',
    ok: false,
    error: 'Clipboard busy <script>alert(1)</script>',
  });
  assert.equal(solBtn.getAttribute('data-copy-state'), 'error');
  assert.equal(solBtn.textContent, 'Retry');
  assert.equal(solBtn.classList.contains('copy-error'), true);
  assert.equal(solBtn.disabled, false);
  const solCard = timeline.querySelector('.msg-card[data-timeline-key="sol-1"]')!;
  const errNote = solCard.querySelector('.copy-error-note')!;
  assert.ok(errNote);
  assert.equal(errNote.getAttribute('role'), 'alert');
  assert.equal(errNote.textContent, 'Copy failed: Clipboard busy <script>alert(1)</script>');
  assert.equal(errNote.innerHTML, '', 'error note must use textContent, never raw innerHTML');

  // Retry sends a new requestId and clears error feedback on success
  postedMessages.length = 0;
  solBtn.click();
  const reqRetry = postedMessages[0];
  assert.notEqual(reqRetry.requestId, reqFail.requestId);
  assert.equal(solCard.querySelector('.copy-error-note'), null);
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: reqRetry.requestId,
    sessionId: 'sess-a',
    itemId: 'sol-1',
    ok: true,
  });
  assert.equal(solBtn.getAttribute('data-copy-state'), 'copied');
  assert.equal(solBtn.classList.contains('copy-error'), false);

  // State refresh preserves DOM node and listener count (no duplicates)
  sendState({ sessionId: 'sess-a', phase: 'helium_coding', timeline: entries });
  const userBtnAfterRefresh = timeline.querySelectorAll('.copy-msg-btn').find((b) => b.getAttribute('data-entry-id') === 'u-1')!;
  assert.strictEqual(userBtnAfterRefresh, userBtn);
  assert.equal(userBtnAfterRefresh.listenerCount('click'), 1);

  // Updating an entry while copy is pending ignores the stale response for the replaced button
  postedMessages.length = 0;
  userBtn.click();
  const reqReplaced = postedMessages[0];
  const updatedEntries = entries.map((e) =>
    e.id === 'u-1' ? { ...e, markdown: 'Updated prompt text' } : e
  );
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: updatedEntries });
  const userBtnUpdated = timeline.querySelectorAll('.copy-msg-btn').find((b) => b.getAttribute('data-entry-id') === 'u-1')!;
  assert.notStrictEqual(userBtnUpdated, userBtn);
  assert.equal(userBtnUpdated.listenerCount('click'), 1);
  assert.equal(userBtnUpdated.getAttribute('data-copy-state'), 'idle');
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: reqReplaced.requestId,
    sessionId: 'sess-a',
    itemId: 'u-1',
    ok: true,
  });
  assert.equal(userBtnUpdated.getAttribute('data-copy-state'), 'idle', 'stale result must not flip replaced entry button');

  // New message gets a working Copy button
  const withNew = [
    ...updatedEntries,
    {
      id: 'new-1',
      timestamp: '2026-12-20T21:06:00.000Z',
      role: 'helium',
      kind: 'helium_final',
      markdown: 'Final summary',
    },
  ];
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: withNew });
  const newBtn = timeline.querySelectorAll('.copy-msg-btn').find((b) => b.getAttribute('data-entry-id') === 'new-1')!;
  assert.ok(newBtn);
  assert.equal(newBtn.listenerCount('click'), 1);

  // Switching sessions while a copy is pending ignores late response; switching back restores working Copy button
  postedMessages.length = 0;
  newBtn.click();
  const reqOldSession = postedMessages[0];
  sendState({ sessionId: 'sess-b', phase: 'idle', timeline: entries });
  sendMessage({
    type: 'copyTimelineMessageResult',
    requestId: reqOldSession.requestId,
    sessionId: 'sess-a',
    itemId: 'new-1',
    ok: true,
  });
  const sessBBtns = timeline.querySelectorAll('.copy-msg-btn');
  assert.equal(sessBBtns.length, 4);
  sessBBtns.forEach((b) => {
    assert.equal(b.getAttribute('data-copy-state'), 'idle');
    assert.equal(b.listenerCount('click'), 1);
  });

  // Restore sess-a -> Copy buttons wired cleanly once
  sendState({ sessionId: 'sess-a', phase: 'idle', timeline: withNew });
  const restoredBtn = timeline.querySelectorAll('.copy-msg-btn').find((b) => b.getAttribute('data-entry-id') === 'new-1')!;
  assert.ok(restoredBtn);
  assert.equal(restoredBtn.getAttribute('data-copy-state'), 'idle');
  assert.equal(restoredBtn.listenerCount('click'), 1);
  postedMessages.length = 0;
  restoredBtn.click();
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].sessionId, 'sess-a');
  assert.equal(postedMessages[0].itemId, 'new-1');
});

test('AgentBridgeSidebarProvider resolves copyTimelineMessage verbatim by session and item ID, rejects stale requests, and reports clipboard errors safely', async () => {
  const clipboardWrites: string[] = [];
  const errorPopups: string[] = [];
  const posted: any[] = [];
  let clipboardError: Error | null = null;

  const vscodeStub = {
    env: {
      clipboard: {
        writeText: async (text: string) => {
          if (clipboardError) throw clipboardError;
          clipboardWrites.push(text);
        },
      },
    },
    window: {
      showErrorMessage: (msg: string) => {
        errorPopups.push(msg);
      },
    },
    workspace: { workspaceFolders: [] },
    commands: { executeCommand: async () => {} },
    ConfigurationTarget: { Global: 1 },
  };

  const Provider = loadSidebarProviderClass(vscodeStub);
  const verbatimMarkdown = '  Leading spaces\r\n```ts\n  const url = "[docs](https://example.com/a?b=1&c=2)";\n```\n<tag>raw</tag>  ';
  const snapshot = {
    sessionId: 'sess-live',
    timeline: [
      { id: 'item-1', role: 'user', kind: 'message', markdown: verbatimMarkdown },
      { id: 'item-empty', role: 'system', kind: 'status', markdown: '   \n  ' },
    ],
  };

  let telemetryCalls = 0;
  const handlerRef: { fn?: (msg: any) => Promise<void> } = {};
  const provider = new Provider({
    extensionUri: {},
    orchestrator: {
      on: () => {},
      getStateSnapshot: () => snapshot,
      listSavedSessions: () => [],
    },
    telemetry: {
      getSummary: async () => {
        telemetryCalls++;
        return {};
      },
    },
    usageManager: { on: () => {} },
    promptStore: { isCustomized: () => false, getPath: () => '' },
    refreshModels: async () => ({ codexModels: [], heliumModels: [] }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }),
    startupWarnings: [],
  });

  provider.resolveWebviewView({
    webview: {
      options: {},
      html: '',
      onDidReceiveMessage: (cb: (msg: any) => Promise<void>) => {
        handlerRef.fn = cb;
      },
      postMessage: async (msg: any) => {
        posted.push(msg);
        return true;
      },
    },
  });
  assert.ok(handlerRef.fn);
  const sendToProvider = handlerRef.fn;
  posted.length = 0;
  const telemetryBefore = telemetryCalls;

  // Happy path copies exact verbatim Markdown without mutating timeline
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-1',
    sessionId: 'sess-live',
    itemId: 'item-1',
  });
  assert.deepEqual(clipboardWrites, [verbatimMarkdown]);
  assert.equal(snapshot.timeline[0].markdown, verbatimMarkdown);
  assert.deepEqual(posted.at(-1), {
    type: 'copyTimelineMessageResult',
    requestId: 'r-1',
    sessionId: 'sess-live',
    itemId: 'item-1',
    ok: true,
  });

  // Stale session rejected without clipboard write
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-2',
    sessionId: 'sess-stale',
    itemId: 'item-1',
  });
  assert.equal(clipboardWrites.length, 1);
  assert.equal(posted.at(-1).ok, false);
  assert.equal(posted.at(-1).requestId, 'r-2');
  assert.equal(posted.at(-1).sessionId, 'sess-stale');

  // Missing item rejected without clipboard write
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-3',
    sessionId: 'sess-live',
    itemId: 'missing-id',
  });
  assert.equal(clipboardWrites.length, 1);
  assert.equal(posted.at(-1).ok, false);
  assert.equal(posted.at(-1).requestId, 'r-3');

  // Empty/whitespace markdown rejected without clipboard write
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-4',
    sessionId: 'sess-live',
    itemId: 'item-empty',
  });
  assert.equal(clipboardWrites.length, 1);
  assert.equal(posted.at(-1).ok, false);
  assert.equal(posted.at(-1).requestId, 'r-4');

  // Invalid request rejected
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-5',
    sessionId: '',
    itemId: 'item-1',
  });
  assert.equal(posted.at(-1).ok, false);

  // Clipboard failure sends scoped error response without popup
  clipboardError = new Error('Permission denied');
  await sendToProvider({
    type: 'copyTimelineMessage',
    requestId: 'r-6',
    sessionId: 'sess-live',
    itemId: 'item-1',
  });
  assert.deepEqual(posted.at(-1), {
    type: 'copyTimelineMessageResult',
    requestId: 'r-6',
    sessionId: 'sess-live',
    itemId: 'item-1',
    ok: false,
    error: 'Clipboard write failed: Permission denied',
  });
  assert.deepEqual(errorPopups, []);
  assert.equal(telemetryCalls, telemetryBefore, 'copy must not touch telemetry');
});
