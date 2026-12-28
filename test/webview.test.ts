import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  extractCodeBlocks,
  extractFileLocation,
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

  dispatchEvent(event: { type: string; target?: any; [key: string]: any }): void {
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
  const docListeners = new Map<string, Array<(e: any) => void>>();
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();

  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    querySelector: () => new FakeElement('div'),
    querySelectorAll: () => [],
    addEventListener: (type: string, cb: (e: any) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(cb);
      docListeners.set(type, list);
    },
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
    Uint8Array,
    atob: (b64: string) => Buffer.from(b64, 'base64').toString('binary'),
    FileReader: (globalThis as any).__TestFileReader || class FakeFileReader {
      public result: string | null = null;
      public onload: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      public readAsDataURL(file: any): void {
        const mime = file?.type || 'image/png';
        const b64 = file?.__base64 ?? Buffer.from(file?.__bytes ?? []).toString('base64');
        this.result = `data:${mime};base64,${b64}`;
        if (this.onload) this.onload();
      }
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

  const sendDocKey = (key: string) => {
    const ev = { key, preventDefault: () => {} };
    for (const cb of docListeners.get('keydown') ?? []) {
      cb(ev);
    }
  };

  return { html, byId, paneChat, timeline, postedMessages, sendState, sendMessage, sendDocKey, flushTimers, pendingTimerCount: () => timers.size };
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

test('Webview Astra throttle planner controls sync, stay independent of review pass, handle unavailable models and lower_effort mode, and display shared-quota help', () => {
  const { html, byId, timeline, postedMessages, sendState } = createWebviewHarness();

  const modeMatch = html.match(/<select id="selAstraThrottleMode">([\s\S]*?)<\/select>/);
  assert.ok(modeMatch, 'selAstraThrottleMode dropdown must exist');
  const modeOptions = [...modeMatch[1].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(modeOptions, ['alternate_model', 'lower_effort']);

  const effMatch = html.match(/<select id="selAstraThrottleEffort">([\s\S]*?)<\/select>/);
  assert.ok(effMatch, 'selAstraThrottleEffort dropdown must exist');
  const effOptions = [...effMatch[1].matchAll(/<option value="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(effOptions, ['low', 'medium', 'high']);

  const selMode = byId.get('selAstraThrottleMode')!;
  const selModel = byId.get('selAstraThrottleModel')!;
  const selEffort = byId.get('selAstraThrottleEffort')!;
  const helpEl = byId.get('astraThrottleHelp')!;
  const statusEl = byId.get('astraThrottleStatus')!;

  // 1. Review disabled -> throttle controls MUST stay enabled and independent of reviewer settings
  sendState(
    {
      config: {
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        astraThrottleMode: 'alternate_model',
        astraThrottleModel: 'gpt-6.2-sol',
        astraThrottleEffort: 'high',
        heliumModel: 'gemini-helium-high',
        reviewPassEnabled: false,
        reviewerEffort: 'low',
        reviewerStrategy: 'sol',
        reviewerPriorityOrder: ['sol', 'sonnet', 'neon'],
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
        thresholds: { codexSharedReserve5hPct: 30, codexSharedReserveWeeklyPct: 22 },
      },
      quotaSnapshot: {
        fetchedAtIso: '2026-12-20T20:00:00.000Z',
        codex: { health: 'tight', fiveHour: { remainingPct: 20 }, weekly: { remainingPct: 60 } },
        claude: { health: 'healthy', fiveHour: { remainingPct: 80 }, weekly: { remainingPct: 80 } },
        gemini: { health: 'healthy', fiveHour: { remainingPct: 75 }, weekly: { remainingPct: 85 } },
      },
      previewAstraPlan: {
        modelId: 'gpt-6.2-sol',
        effort: 'high',
        reserveActive: true,
        reason: 'Shared Codex reserve reached — switched Astra planner to gpt-6.2-sol (high).',
      },
      timeline: [
        {
          id: 'plan-throttle-1',
          timestamp: '2026-12-20T20:06:00.000Z',
          role: 'astra',
          kind: 'plan_handoff',
          model: 'gpt-6.2-sol',
          planningEffort: 'high',
          routingReason: 'Shared Codex reserve reached — switched to gpt-6.2-sol (high).',
          reviewSkipped: true,
          reviewSkipSource: 'setting',
          markdown: 'Throttled plan.',
        },
      ],
    },
    {
      models: {
        codexModels: [
          { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'medium', 'high'] },
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', provider: 'codex', efforts: ['low', 'medium', 'high'] },
          { id: 'gpt-6.2-sol-xhigh', displayName: 'GPT-6.2 Sol (xhigh)', provider: 'codex', efforts: ['xhigh'] },
        ],
        heliumModels: [],
      },
    }
  );

  assert.equal(selMode.disabled, false);
  assert.equal(selModel.disabled, false);
  assert.equal(selEffort.disabled, false);
  assert.equal(selMode.value, 'alternate_model');
  assert.equal(selModel.value, 'gpt-6.2-sol');
  assert.equal(selEffort.value, 'high');
  assert.ok(!selModel.innerHTML.includes('gpt-6.2-sol-xhigh'), 'above-high variant excluded from options');
  assert.ok(helpEl.textContent.includes('share the same Codex quota pool'));
  assert.ok(helpEl.textContent.includes('30% (5h)') && helpEl.textContent.includes('22% (weekly)'));
  assert.ok(statusEl.textContent.includes('Reserve active:'));
  assert.ok(timeline.children[0].innerHTML.includes('gpt-6.2-sol [high]'));
  assert.ok(timeline.children[0].innerHTML.includes('Usage routing reason'));

  // Emits updateSetting for mode, model, effort
  postedMessages.length = 0;
  selModel.value = 'gpt-6.3-astra';
  selModel.dispatchEvent({ type: 'change' });
  selEffort.value = 'medium';
  selEffort.dispatchEvent({ type: 'change' });
  selMode.value = 'lower_effort';
  selMode.dispatchEvent({ type: 'change' });
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    { type: 'updateSetting', key: 'astraThrottleModel', value: 'gpt-6.3-astra' },
    { type: 'updateSetting', key: 'astraThrottleEffort', value: 'medium' },
    { type: 'updateSetting', key: 'astraThrottleMode', value: 'lower_effort' },
  ]);

  // 2. lower_effort mode disables model/effort dropdowns while preserving saved selection
  sendState(
    {
      config: {
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        astraThrottleMode: 'lower_effort',
        astraThrottleModel: 'gpt-6.2-sol',
        astraThrottleEffort: 'high',
        heliumModel: 'gemini-helium-high',
        reviewPassEnabled: true,
        reviewerEffort: 'medium',
        reviewerStrategy: 'auto',
        reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
        thresholds: { codexSharedReserve5hPct: 25, codexSharedReserveWeeklyPct: 20 },
      },
    },
    {
      models: {
        codexModels: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex' }],
        heliumModels: [],
      },
    }
  );
  assert.equal(selMode.value, 'lower_effort');
  assert.equal(selModel.disabled, true);
  assert.equal(selEffort.disabled, true);
  assert.equal(selModel.value, 'gpt-6.2-sol', 'saved throttle model preserved');
  assert.equal(selEffort.value, 'high', 'saved throttle effort preserved');
  assert.ok(selModel.innerHTML.includes('[unavailable]'), 'missing model marked clearly as unavailable');
  assert.ok(statusEl.textContent.includes('lower gpt-6.3-astra effort to low'));

  // 3. Unavailable model in alternate_model mode warns clearly about safe primary Low fallback
  sendState(
    {
      config: {
        astraModel: 'gpt-6.3-astra',
        astraEffort: 'medium',
        astraThrottleMode: 'alternate_model',
        astraThrottleModel: 'gpt-missing-model',
        astraThrottleEffort: 'xhigh',
        heliumModel: 'gemini-helium-high',
        reviewPassEnabled: true,
        reviewerEffort: 'medium',
        reviewerStrategy: 'auto',
        reviewerPriorityOrder: ['sonnet', 'neon', 'sol'],
        solModel: 'gpt-6.2-sol',
        heliumSkipPermissions: true,
        thresholds: { codexSharedReserve5hPct: 25, codexSharedReserveWeeklyPct: 20 },
      },
    },
    {
      models: {
        codexModels: [{ id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra', provider: 'codex' }],
        heliumModels: [],
      },
    }
  );
  assert.equal(selEffort.value, 'high', 'above-high clamped to high');
  assert.ok(selModel.innerHTML.includes('gpt-missing-model [unavailable]'));
  assert.ok(statusEl.textContent.includes('safely fall back to gpt-6.3-astra (low)'));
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
    if (id === '../markdown/markdownRenderer.js') {
      return { extractCodeBlocks, extractFileLocation };
    }
    if (id === '../orchestrator/schemas.js') {
      return {
        clampAstraEffort: (v: any) => v,
        DEFAULT_ASTRA_THROTTLE_MODEL: 'gpt-6.2-sol',
        normalizeAstraThrottleEffort: (v: any) => v,
        normalizeAstraThrottleMode: (v: any) => v,
        normalizeReviewerEffort: (v: any) => v,
      };
    }
    if (id === '../usage/usageManager.js') {
      return { normalizeReviewerPriorityOrder: (v: any) => v };
    }
    if (id === '../prompts/promptStore.js') {
      return {
        AGENT_PROMPT_LABELS: {
          astra: 'Astra — planner & main conversation (Codex)',
          helium: 'Helium — implementation agent (Antigravity)',
          reviewer: 'Reviewer — shared verification (Sonnet / Neon / Sol)',
        },
        AGENT_PROMPT_ROLES: ['astra', 'helium', 'reviewer'],
      };
    }
    if (id === './webviewHtml.js') {
      return { buildWebviewHtml: () => '<!DOCTYPE html><html></html>' };
    }
    if (id === '../voice/index.js') {
      return require('../src/voice/index.js');
    }
    if (id === '../sessions/projectMemory.js') {
      return require('../src/sessions/projectMemory.js');
    }
    if (id === '../chat/imageAttachments.js') {
      return require('../src/chat/imageAttachments.js');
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

test('Webview code block actions send ID-only messages, stage multiline paste safely, preserve disclosures, and open file refs', () => {
  const { byId, timeline, postedMessages, sendState, sendMessage, flushTimers } = createWebviewHarness();

  const entries = [
    {
      id: 'plan-code-1',
      timestamp: '2026-12-20T22:00:00.000Z',
      role: 'astra',
      kind: 'plan_handoff',
      markdown: [
        'Run tests for `src/webview/sidebarProvider.ts:173`:',
        '',
        '```bash',
        'npm test',
        '```',
        '',
        '```bash',
        'cd src',
        'npm test',
        '```',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n'),
    },
  ];

  sendState({ sessionId: 'sess-x', phase: 'idle', timeline: entries });

  const planDetails = timeline.querySelector('details[data-entry-id="plan-code-1"][data-disclosure-kind="step"]')!;
  assert.ok(planDetails);
  planDetails.toggleOpen(true);

  const actionBtns = timeline.querySelectorAll('.code-action-btn');
  // Block 0 (bash single): Copy, Paste, Run; Block 1 (bash multiline): Copy, Stage, Run all; Block 2 (ts): Copy only
  assert.equal(actionBtns.length, 7);

  // Clicking single-line Paste sends ID-only payload (no command text!) and does not collapse disclosure
  const paste0 = actionBtns.find(
    (b) => b.getAttribute('data-block-index') === '0' && b.getAttribute('data-action') === 'paste'
  )!;
  postedMessages.length = 0;
  paste0.click();
  assert.equal(planDetails.open, true);
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].type, 'pasteCodeBlock');
  assert.equal(postedMessages[0].sessionId, 'sess-x');
  assert.equal(postedMessages[0].itemId, 'plan-code-1');
  assert.equal(postedMessages[0].blockIndex, 0);
  assert.equal(postedMessages[0].command, undefined);

  sendMessage({
    type: 'codeBlockActionResult',
    action: 'paste',
    requestId: postedMessages[0].requestId,
    sessionId: 'sess-x',
    itemId: 'plan-code-1',
    blockIndex: 0,
    ok: true,
    status: 'pasted',
  });
  assert.equal(paste0.textContent, 'Pasted');
  assert.equal(paste0.classList.contains('ok'), true);
  flushTimers();
  assert.equal(paste0.textContent, 'Paste');

  // Multiline Stage/Paste opens editable staging preview with textarea.value set safely
  const stage1 = actionBtns.find(
    (b) => b.getAttribute('data-block-index') === '1' && b.getAttribute('data-action') === 'paste'
  )!;
  assert.equal(stage1.getAttribute('data-default-label'), 'Stage');
  assert.equal(stage1.getAttribute('data-can-direct-paste'), 'false');
  postedMessages.length = 0;
  stage1.click();
  sendMessage({
    type: 'codeBlockActionResult',
    action: 'paste',
    requestId: postedMessages[0].requestId,
    sessionId: 'sess-x',
    itemId: 'plan-code-1',
    blockIndex: 1,
    ok: true,
    status: 'staged',
    stagedText: 'cd src\nnpm test <script>alert(1)</script>',
  });
  const stageTa = timeline.querySelector('.code-stage-textarea')!;
  assert.ok(stageTa, 'staging preview textarea must render');
  assert.equal(stageTa.value, 'cd src\nnpm test <script>alert(1)</script>');
  assert.equal(stageTa.innerHTML, '', 'staged text must be assigned to .value, not innerHTML');

  // Error feedback renders safely as alert textContent
  const run0 = actionBtns.find(
    (b) => b.getAttribute('data-block-index') === '0' && b.getAttribute('data-action') === 'run'
  )!;
  postedMessages.length = 0;
  run0.click();
  sendMessage({
    type: 'codeBlockActionResult',
    action: 'run',
    requestId: postedMessages[0].requestId,
    sessionId: 'sess-x',
    itemId: 'plan-code-1',
    blockIndex: 0,
    ok: false,
    error: 'Workspace Trust required',
  });
  assert.equal(run0.textContent, 'Retry');
  assert.equal(byId.get('copyLiveRegion')!.textContent, 'Workspace Trust required');

  // File reference button posts openFileRef with line number and session ID
  const fileBtn = timeline.querySelector('.md-file-ref')!;
  assert.ok(fileBtn);
  postedMessages.length = 0;
  fileBtn.click();
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages)), [
    {
      type: 'openFileRef',
      ref: 'src/webview/sidebarProvider.ts:173',
      sessionId: 'sess-x',
      line: 173,
    },
  ]);
});

test('AgentBridgeSidebarProvider validates code block actions, terminal safety, Workspace Trust, and shell compatibility', async () => {
  const clipboardWrites: string[] = [];
  const posted: any[] = [];
  const createdTerminals: Array<{ opts: any; shown: boolean[]; sent: Array<{ text: string; addNewLine: boolean }> }> = [];
  let startExecCb: ((e: any) => void) | undefined;
  let endExecCb: ((e: any) => void) | undefined;
  let closeTermCb: ((t: any) => void) | undefined;
  let modalAnswer: string | undefined = 'Run All Commands';

  const makeFakeTerminal = (opts: any) => {
    const rec = { opts, shown: [] as boolean[], sent: [] as Array<{ text: string; addNewLine: boolean }> };
    createdTerminals.push(rec);
    const term = {
      name: opts.name,
      creationOptions: opts,
      show: (preserveFocus?: boolean) => rec.shown.push(Boolean(preserveFocus)),
      sendText: (text: string, addNewLine?: boolean) => rec.sent.push({ text, addNewLine: addNewLine !== false }),
    };
    return term;
  };

  const liveTerminals: any[] = [];
  const vscodeStub = {
    env: {
      shell: '/bin/bash',
      clipboard: { writeText: async (t: string) => { clipboardWrites.push(t); } },
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ name: 'repo', uri: { fsPath: process.cwd() } }],
    },
    window: {
      terminals: liveTerminals,
      showErrorMessage: () => {},
      showWarningMessage: async (_msg: string, _opts?: any, ...items: string[]) =>
        items.includes(modalAnswer || '') ? modalAnswer : undefined,
      createTerminal: (opts: any) => {
        const t = makeFakeTerminal(opts);
        liveTerminals.push(t);
        return t;
      },
      onDidCloseTerminal: (cb: any) => { closeTermCb = cb; return { dispose: () => {} }; },
      onDidStartTerminalShellExecution: (cb: any) => { startExecCb = cb; return { dispose: () => {} }; },
      onDidEndTerminalShellExecution: (cb: any) => { endExecCb = cb; return { dispose: () => {} }; },
    },
    commands: { executeCommand: async () => {} },
    ConfigurationTarget: { Global: 1 },
  };

  const Provider = loadSidebarProviderClass(vscodeStub);
  const md = [
    '```bash',
    'npm test',
    '```',
    '',
    '```bash',
    'cd src',
    'npm test',
    '```',
    '',
    '```bash',
    'echo \x1b[31mhidden\x1b[0m',
    '```',
    '',
    '```cmd',
    'dir /b',
    '```',
    '',
    '```ts',
    'console.log(1);',
    '```',
  ].join('\n');

  const snapshot = {
    sessionId: 'sess-term',
    sessionWorkspacePath: process.cwd(),
    timeline: [{ id: 'msg-1', role: 'astra', kind: 'message', markdown: md }],
  };

  const handlerRef: { fn?: (msg: any) => Promise<void> } = {};
  const provider = new Provider({
    extensionUri: {},
    orchestrator: { on: () => {}, getStateSnapshot: () => snapshot, listSavedSessions: () => [] },
    telemetry: { getSummary: async () => ({}) },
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
      onDidReceiveMessage: (cb: any) => { handlerRef.fn = cb; },
      postMessage: async (m: any) => { posted.push(m); return true; },
    },
  });
  const send = handlerRef.fn!;

  // Copy exact block without fences (even non-shell TS block)
  await send({ type: 'copyCodeBlock', requestId: 'c1', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 4, command: 'FORGED' });
  assert.equal(clipboardWrites.at(-1), 'console.log(1);\n');
  assert.equal(posted.at(-1).ok, true);

  // Paste single-line command without newline and ignore forged command string
  await send({ type: 'pasteCodeBlock', requestId: 'p1', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 0, command: 'rm -rf /' });
  assert.equal(createdTerminals.length, 1);
  assert.deepEqual(createdTerminals[0].sent, [{ text: 'npm test', addNewLine: false }]);
  assert.equal(posted.at(-1).status, 'pasted');

  // Multiline Paste NEVER calls terminal.sendText; returns staged text instead
  await send({ type: 'pasteCodeBlock', requestId: 'p2', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 1 });
  assert.equal(createdTerminals[0].sent.length, 1);
  assert.equal(posted.at(-1).status, 'staged');
  assert.equal(posted.at(-1).stagedText, 'cd src\nnpm test');

  // Busy managed terminal is NOT reused -> creates a fresh compatible terminal
  startExecCb?.({ terminal: liveTerminals[0] });
  await send({ type: 'runCodeBlock', requestId: 'r1', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 0 });
  assert.equal(createdTerminals.length, 2, 'must not inject into busy terminal');
  assert.deepEqual(createdTerminals[1].sent, [{ text: 'npm test', addNewLine: true }]);
  endExecCb?.({ terminal: liveTerminals[0] });

  // Multiline Run requires modal confirmation; cancel does not execute
  modalAnswer = undefined;
  await send({ type: 'runCodeBlock', requestId: 'r2', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 1 });
  assert.equal(posted.at(-1).status, 'cancelled');
  assert.equal(createdTerminals[0].sent.length, 1);

  // Confirming multiline Run executes in idle managed terminal
  modalAnswer = 'Run All Commands';
  await send({ type: 'runCodeBlock', requestId: 'r3', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 1 });
  assert.equal(posted.at(-1).status, 'ran');
  assert.deepEqual(createdTerminals[0].sent.at(-1), { text: 'cd src\nnpm test', addNewLine: true });

  // Hidden control sequences rejected on both Paste and Run
  await send({ type: 'pasteCodeBlock', requestId: 'p3', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 2 });
  assert.equal(posted.at(-1).ok, false);
  await send({ type: 'runCodeBlock', requestId: 'r4', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 2 });
  assert.equal(posted.at(-1).ok, false);

  // Non-shell block rejected on Run
  await send({ type: 'runCodeBlock', requestId: 'r5', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 4 });
  assert.equal(posted.at(-1).ok, false);

  // Incompatible shell (cmd on POSIX/WSL) rejected without silently running bash
  if (process.platform !== 'win32') {
    const beforeTerms = createdTerminals.length;
    await send({ type: 'runCodeBlock', requestId: 'r6', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 3 });
    assert.equal(posted.at(-1).ok, false);
    assert.equal(createdTerminals.length, beforeTerms);
  }

  // Workspace Trust false refuses Run
  vscodeStub.workspace.isTrusted = false;
  await send({ type: 'runCodeBlock', requestId: 'r7', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 0 });
  assert.equal(posted.at(-1).ok, false);
  assert.ok(posted.at(-1).error.includes('Workspace Trust'));

  // Stale session and out-of-range blockIndex rejected
  vscodeStub.workspace.isTrusted = true;
  await send({ type: 'runCodeBlock', requestId: 'r8', sessionId: 'stale', itemId: 'msg-1', blockIndex: 0 });
  assert.equal(posted.at(-1).ok, false);
  await send({ type: 'runCodeBlock', requestId: 'r9', sessionId: 'sess-term', itemId: 'msg-1', blockIndex: 99 });
  assert.equal(posted.at(-1).ok, false);

  closeTermCb?.(liveTerminals[0]);
  provider.dispose();
});

test('AgentBridgeSidebarProvider validates workspace file references against traversal, encoded attacks, symlink escapes, UNC, schemes, and multi-root ambiguity', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-fileref-'));
  const wsA = path.join(tmpBase, 'ws-a');
  const wsB = path.join(tmpBase, 'ws-b');
  const outside = path.join(tmpBase, 'outside');
  fs.mkdirSync(path.join(wsA, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wsA, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(wsB, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const fileA = path.join(wsA, 'src', 'app.ts');
  const spacedFile = path.join(wsA, 'docs', 'my file.md');
  const sharedA = path.join(wsA, 'src', 'shared.ts');
  const sharedB = path.join(wsB, 'src', 'shared.ts');
  const secretFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(fileA, 'line1\nline2\nline3\nline4\n', 'utf8');
  fs.writeFileSync(spacedFile, '# Spaced\n', 'utf8');
  fs.writeFileSync(sharedA, 'a\n', 'utf8');
  fs.writeFileSync(sharedB, 'b\n', 'utf8');
  fs.writeFileSync(secretFile, 'nope\n', 'utf8');

  const symlinkEscape = path.join(wsA, 'src', 'escape.txt');
  fs.symlinkSync(secretFile, symlinkEscape);

  const opened: Array<{ fsPath: string; line: number; col: number }> = [];
  const warnings: string[] = [];
  let quickPickCalls = 0;

  const vscodeStub = {
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    Position: class { constructor(public line: number, public character: number) {} },
    Range: class { constructor(public start: any, public end: any) {} },
    workspace: {
      isTrusted: true,
      workspaceFolders: [
        { name: 'ws-a', uri: { fsPath: wsA } },
        { name: 'ws-b', uri: { fsPath: wsB } },
      ],
      openTextDocument: async (uri: any) => ({
        uri,
        lineCount: 4,
        lineAt: () => ({ text: 'abcdef' }),
      }),
    },
    window: {
      showTextDocument: async (doc: any, opts: any) => {
        opened.push({
          fsPath: doc.uri.fsPath,
          line: opts.selection.start.line,
          col: opts.selection.start.character,
        });
      },
      showWarningMessage: (msg: string) => { warnings.push(msg); },
      showErrorMessage: (msg: string) => { warnings.push(msg); },
      showQuickPick: async (items: any[]) => {
        quickPickCalls++;
        return items[1];
      },
    },
    commands: { executeCommand: async () => {} },
    ConfigurationTarget: { Global: 1 },
  };

  try {
    const Provider = loadSidebarProviderClass(vscodeStub);
    const snapshot = { sessionId: 's-files', sessionWorkspacePath: '', timeline: [] };
    const handlerRef: { fn?: (msg: any) => Promise<void> } = {};
    const provider = new Provider({
      extensionUri: {},
      orchestrator: { on: () => {}, getStateSnapshot: () => snapshot, listSavedSessions: () => [] },
      telemetry: { getSummary: async () => ({}) },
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
        onDidReceiveMessage: (cb: any) => { handlerRef.fn = cb; },
        postMessage: async () => true,
      },
    });
    const send = handlerRef.fn!;

    // Valid relative path with line & col
    await send({ type: 'openFileRef', ref: 'src/app.ts:2:3', sessionId: 's-files' });
    assert.deepEqual(opened.at(-1), { fsPath: fs.realpathSync(fileA), line: 1, col: 2 });

    // Valid local file:/// with #L anchor and %20 space
    await send({ type: 'openFileRef', ref: `file://${spacedFile.replace(/ /g, '%20')}#L1`, sessionId: 's-files' });
    assert.deepEqual(opened.at(-1), { fsPath: fs.realpathSync(spacedFile), line: 0, col: 0 });

    // Valid escaped space relative path
    await send({ type: 'openFileRef', ref: 'docs/my\\ file.md', sessionId: 's-files' });
    assert.deepEqual(opened.at(-1), { fsPath: fs.realpathSync(spacedFile), line: 0, col: 0 });

    // Line & col clamped to document bounds
    await send({ type: 'openFileRef', ref: 'src/app.ts:999:999', sessionId: 's-files' });
    assert.deepEqual(opened.at(-1), { fsPath: fs.realpathSync(fileA), line: 3, col: 6 });

    // Multi-root ambiguity prompts QuickPick when session workspace isn't set
    await send({ type: 'openFileRef', ref: 'src/shared.ts', sessionId: 's-files' });
    assert.equal(quickPickCalls, 1);
    assert.equal(opened.at(-1)?.fsPath, fs.realpathSync(sharedB));

    // Multi-root prefers active session workspace without QuickPick
    snapshot.sessionWorkspacePath = wsA;
    await send({ type: 'openFileRef', ref: 'src/shared.ts', sessionId: 's-files' });
    assert.equal(quickPickCalls, 1);
    assert.equal(opened.at(-1)?.fsPath, fs.realpathSync(sharedA));

    // Negative security cases MUST NOT open any file
    const countBeforeBlocks = opened.length;
    const blockedRefs = [
      '../outside/secret.txt',
      'src/%252e%252e/%252e%252e/outside/secret.txt',
      'src/escape.txt', // symlink escape outside workspace
      secretFile, // absolute path outside workspace
      '\\\\server\\share\\file.ts', // UNC
      '//server/share/file.ts', // protocol-relative
      'file://evil.com/etc/passwd', // remote file: host
      'command:workbench.action.terminal.new',
      'vscode:file/etc/passwd',
      'javascript:alert(1)',
      'https://example.com/file.ts',
      'src/missing.ts',
      'src', // directory, not file
      'bad%ZZencoding.ts',
    ];
    for (const ref of blockedRefs) {
      await send({ type: 'openFileRef', ref, sessionId: 's-files' });
      assert.equal(opened.length, countBeforeBlocks, `blocked ref must not open: ${ref}`);
    }

    // Stale session rejected
    await send({ type: 'openFileRef', ref: 'src/app.ts', sessionId: 'stale-session' });
    assert.equal(opened.length, countBeforeBlocks);

    provider.dispose();
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('Webview voice UI: mic button beside Send, recording meter/elapsed, Escape cancel, setup consent, and draft-safe insertion', () => {
  const { html, byId, postedMessages, sendState, sendMessage, sendDocKey } = createWebviewHarness();

  // Mic button exists beside Send with accessible attributes
  assert.match(html, /id="voiceMicBtn"[\s\S]*?id="sendBtn"/);
  assert.match(html, /id="selVoiceLanguage"/);
  assert.match(html, /id="selVoiceModel"/);

  const micBtn = byId.get('voiceMicBtn')!;
  const sendBtn = byId.get('sendBtn')!;
  const panel = byId.get('voicePanel')!;
  const input = byId.get('promptInput') as any;
  const meterFill = byId.get('voiceMeterFill')!;
  const elapsedEl = byId.get('voiceElapsed')!;
  const actionsRow = byId.get('voiceActionsRow')!;

  sendState({ sessionId: 'sess-v1' });

  // Setup required discloses download and triggers voiceSetup (never downloads automatically)
  sendMessage({
    type: 'voiceState',
    voice: {
      phase: 'setup_required',
      requestId: null,
      sessionId: null,
      language: 'auto',
      model: 'base',
      maxDurationSeconds: 180,
      elapsedMs: 0,
      level: 0,
      peak: 0,
      sourceName: null,
      backendLabel: 'WSLg PulseAudio (parec)',
      setup: {
        installed: false,
        storageDir: '/home/user/.vscode/globalStorage/voice',
        estimatedDownloadMb: 390,
        stage: null,
        progressMessage: null,
      },
      availability: { available: true, isWsl: true, isRemoteHost: false, remoteName: 'wsl', guidance: null },
      error: null,
      statusMessage: null,
    },
  });
  assert.equal(panel.classList.contains('visible'), true);
  assert.match(byId.get('voiceDetail')!.textContent, /One-time setup/i);
  assert.match(byId.get('voiceDetail')!.textContent, /stays on this device/i);
  const setupBtn = actionsRow.children.find((c) => c.textContent === 'Set Up Voice');
  assert.ok(setupBtn, 'Set Up Voice button must be rendered');
  setupBtn.click();
  assert.equal(postedMessages.at(-1)?.type, 'voiceSetup');
  assert.equal(postedMessages.at(-1)?.confirmed, false);

  // Typing and sending remain usable when voice is unavailable
  sendMessage({
    type: 'voiceState',
    voice: {
      phase: 'unavailable',
      requestId: null,
      sessionId: null,
      language: 'auto',
      model: 'base',
      maxDurationSeconds: 180,
      elapsedMs: 0,
      level: 0,
      peak: 0,
      sourceName: null,
      backendLabel: 'Unavailable',
      setup: { installed: false, storageDir: '/x', estimatedDownloadMb: 390, stage: null, progressMessage: null },
      availability: { available: false, isWsl: false, isRemoteHost: true, remoteName: 'ssh-remote', guidance: 'No bridge.' },
      error: { code: 'REMOTE_NO_BRIDGE', message: 'Remote host has no bridge.', guidance: 'No bridge.', retryable: true },
      statusMessage: null,
    },
  });
  assert.equal(sendBtn.disabled, false);
  input.value = 'typed message still works';
  sendBtn.click();
  assert.equal(postedMessages.at(-1)?.type, 'sendPrompt');
  assert.equal(postedMessages.at(-1)?.text, 'typed message still works');

  // Start recording with existing draft and caret at end
  input.value = 'Initial draft';
  input.selectionStart = 13;
  input.selectionEnd = 13;
  input.focused = false;
  input.focus = () => {
    input.focused = true;
  };
  input.setSelectionRange = (s: number, e: number) => {
    input.selectionStart = s;
    input.selectionEnd = e;
  };

  sendMessage({
    type: 'voiceState',
    voice: {
      phase: 'idle',
      requestId: null,
      sessionId: null,
      language: 'de',
      model: 'base',
      maxDurationSeconds: 180,
      elapsedMs: 0,
      level: 0,
      peak: 0,
      sourceName: 'RDPSource',
      backendLabel: 'WSLg PulseAudio (parec)',
      setup: { installed: true, storageDir: '/x', estimatedDownloadMb: 390, stage: null, progressMessage: null },
      availability: { available: true, isWsl: true, isRemoteHost: false, remoteName: 'wsl', guidance: null },
      error: null,
      statusMessage: null,
    },
  });
  micBtn.click();
  assert.equal(postedMessages.at(-1)?.type, 'voiceStart');
  assert.equal(postedMessages.at(-1)?.sessionId, 'sess-v1');

  // Recording state shows indicator, elapsed time, and real meter updates
  sendMessage({
    type: 'voiceState',
    voice: {
      phase: 'recording',
      requestId: 'voice-1',
      sessionId: 'sess-v1',
      language: 'de',
      model: 'base',
      maxDurationSeconds: 180,
      elapsedMs: 0,
      level: 0,
      peak: 0,
      sourceName: 'RDPSource',
      backendLabel: 'WSLg PulseAudio (parec)',
      setup: { installed: true, storageDir: '/x', estimatedDownloadMb: 390, stage: null, progressMessage: null },
      availability: { available: true, isWsl: true, isRemoteHost: false, remoteName: 'wsl', guidance: null },
      error: null,
      statusMessage: 'Recording locally...',
    },
  });
  assert.equal(panel.classList.contains('recording'), true);
  assert.equal(micBtn.getAttribute('aria-pressed'), 'true');
  sendMessage({
    type: 'voiceMeter',
    meter: { requestId: 'voice-1', sessionId: 'sess-v1', level: 0.72, peak: 0.85, elapsedMs: 4200 },
  });
  assert.equal(meterFill.style.width, '72%');
  assert.equal(elapsedEl.textContent, '0:04');

  // Stale meter event from another session is ignored
  sendMessage({
    type: 'voiceMeter',
    meter: { requestId: 'voice-1', sessionId: 'sess-other', level: 0.99, peak: 0.99, elapsedMs: 99000 },
  });
  assert.equal(meterFill.style.width, '72%');

  // Escape cancels active recording
  sendDocKey('Escape');
  assert.equal(postedMessages.at(-1)?.type, 'voiceCancel');

  // Clicking Stop while recording posts voiceStop
  micBtn.click();
  assert.equal(postedMessages.at(-1)?.type, 'voiceStop');

  // Transcript from stale session is ignored
  const sentBefore = postedMessages.filter((m) => m.type === 'sendPrompt').length;
  sendMessage({
    type: 'voiceTranscript',
    transcript: {
      requestId: 'voice-1',
      sessionId: 'sess-wrong',
      text: 'should be rejected',
      language: 'en',
      languageProbability: 0.99,
      durationSeconds: 2,
      noSpeech: false,
    },
  });
  assert.equal(input.value, 'Initial draft');

  // User edits draft while transcribing -> edits preserved, inserted at current caret, no auto-send!
  input.value = 'Edited draft here';
  input.selectionStart = 12;
  input.selectionEnd = 12;
  sendMessage({
    type: 'voiceTranscript',
    transcript: {
      requestId: 'voice-1',
      sessionId: 'sess-v1',
      text: 'spoken words',
      language: 'en',
      languageProbability: 0.98,
      durationSeconds: 2,
      noSpeech: false,
    },
  });
  assert.equal(input.value, 'Edited draft spoken words here');
  assert.equal(input.focused, true);
  assert.equal(postedMessages.filter((m) => m.type === 'sendPrompt').length, sentBefore);
});

test('Webview styles clickable workspace file references with link blue and no underline while preserving external links and inline code formatting', () => {
  const { html } = createWebviewHarness();
  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  assert.ok(styleMatch, 'inline style block must exist');
  const css = styleMatch[1];

  const getRules = (selector: string): string[] => {
    const matches: string[] = [];
    const ruleRe = /([^{}]+)\{([^}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRe.exec(css)) !== null) {
      const selectors = m[1].split(',').map((s) => s.trim());
      if (selectors.includes(selector)) {
        matches.push(m[2]);
      }
    }
    assert.ok(matches.length > 0, `CSS rule for "${selector}" must exist`);
    return matches;
  };
  const getRule = (selector: string): string => getRules(selector).join('\n');

  // Base clickable file reference rule: theme-aware link blue, no underline, pointer cursor
  const fileRefRule = getRule('.md-file-ref');
  assert.match(fileRefRule, /color:\s*var\(--vscode-textLink-foreground,\s*#3794ff\);/);
  assert.match(fileRefRule, /text-decoration:\s*none;/);
  assert.match(fileRefRule, /cursor:\s*pointer;/);
  assert.doesNotMatch(fileRefRule, /underline/);

  // Hover, focus, and focus-visible use active link blue and no underline
  const interactionRule = css.match(
    /\.md-file-ref:hover,\s*\.md-file-ref:focus,\s*\.md-file-ref:focus-visible\s*\{([^}]*)\}/
  );
  assert.ok(interactionRule, 'combined hover/focus/focus-visible rule must exist');
  assert.match(interactionRule[1], /color:\s*var\(--vscode-textLink-activeForeground,\s*#58a6ff\);/);
  assert.match(interactionRule[1], /text-decoration:\s*none;/);
  assert.doesNotMatch(interactionRule[1], /underline/);

  // Subtle theme-aware hover background and accessible focus-visible outline preserved
  const fileRefHoverRule = getRule('.md-file-ref:hover');
  assert.match(fileRefHoverRule, /background:\s*var\(--vscode-toolbar-hoverBackground/);
  const fileRefFocusVisibleRule = getRule('.md-file-ref:focus-visible');
  assert.match(fileRefFocusVisibleRule, /outline:\s*1px solid var\(--vscode-focusBorder/);

  // Inline code inside file refs (code paths and markdown file links containing <code>)
  const fileRefCodeRule = getRule('.md-file-ref code');
  assert.match(fileRefCodeRule, /color:\s*inherit;/);
  assert.match(fileRefCodeRule, /text-decoration:\s*none;/);
  assert.match(getRule('.md-file-ref-code:hover'), /background:\s*none;/);
  assert.match(
    getRule('.md-file-ref-code:hover > code'),
    /background:\s*var\(--vscode-toolbar-hoverBackground/
  );

  // Inline code formatting preserved
  const inlineCodeRule = getRule('.md-body :not(pre) > code');
  assert.match(inlineCodeRule, /font-family:\s*var\(--vscode-editor-font-family/);
  assert.match(inlineCodeRule, /background:\s*var\(--vscode-textCodeBlock-background/);
  assert.match(inlineCodeRule, /border-radius:\s*3px;/);

  // External links and unrelated .link-btn controls remain unchanged
  const extLinkRule = getRule('.md-body a');
  assert.match(extLinkRule, /color:\s*var\(--vscode-textLink-foreground/);
  assert.match(extLinkRule, /text-decoration:\s*underline;/);
  const extLinkHoverRule = getRule('.md-body a:hover');
  assert.match(extLinkHoverRule, /color:\s*var\(--vscode-textLink-activeForeground/);
  const linkBtnRule = getRule('.link-btn');
  assert.match(linkBtnRule, /color:\s*var\(--vscode-textLink-foreground\);/);
  assert.match(linkBtnRule, /text-decoration:\s*underline;/);

  // All three rendered workspace file reference forms use .md-file-ref, external link stays <a>
  const rendered = renderSafeMarkdown(
    'Plain src/app.ts, code `src/index.ts`, link [guide](docs/guide.md), code-link [`src/lib.ts`](src/lib.ts), ext [docs](https://example.com).',
    { fileLinks: true, sessionId: 'sess-style', entryId: 'entry-style' }
  );
  assert.match(rendered, /class="md-file-ref md-file-ref-plain"[^>]*data-file-ref="src\/app\.ts"/);
  assert.match(rendered, /class="md-file-ref md-file-ref-code"[^>]*data-file-ref="src\/index\.ts"[^>]*><code>src\/index\.ts<\/code><\/button>/);
  assert.match(rendered, /class="md-file-ref md-file-ref-link"[^>]*data-file-ref="docs\/guide\.md"/);
  assert.match(rendered, /class="md-file-ref md-file-ref-link"[^>]*data-file-ref="src\/lib\.ts"[^>]*><code>src\/lib\.ts<\/code><\/button>/);
  assert.match(rendered, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">docs<\/a>/);
});

test('Webview Project Memory UI renders scoped entries, proposals, task history, escaping, and dispatches edit/confirm/clear messages', () => {
  const { byId, postedMessages, sendState, sendMessage } = createWebviewHarness();

  // Unresolved workspace disables add/clear and shows warning
  sendState(
    { memory: { taskHistory: [] } },
    { projectMemory: { resolved: false, workspacePath: null, entries: [], pendingProposals: [] } }
  );
  assert.equal(byId.get('btnAddMemory')!.disabled, true);
  assert.equal(byId.get('btnClearMemory')!.disabled, true);
  assert.match(byId.get('projectMemoryScope')!.innerHTML, /disabled/i);

  // Resolved workspace renders confirmed entries, pending proposals, task history, and escapes HTML
  sendState(
    {
      memory: {
        astraThreadId: 'astra-1234567890',
        taskHistory: [
          {
            taskId: 't1',
            title: 'Fix <cache>',
            status: 'interrupted',
            revisionCount: 1,
            changedFilesCount: 2,
            openFindingsCount: 1,
            updatedAt: new Date().toISOString(),
            interruptedByReload: true,
          },
        ],
      },
    },
    {
      projectMemory: {
        resolved: true,
        workspacePath: '/repo-alpha',
        entries: [
          {
            id: 'mem-1',
            category: 'convention',
            text: 'Use <strict> TypeScript',
            source: 'user',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        pendingProposals: [
          {
            id: 'prop-1',
            workspacePath: '/repo-alpha',
            action: 'add',
            category: 'decision',
            text: 'Keep <one> chat',
            proposedBy: 'astra',
            createdAt: new Date().toISOString(),
          },
        ],
      },
    }
  );
  assert.equal(byId.get('btnAddMemory')!.disabled, false);
  assert.equal(byId.get('btnClearMemory')!.disabled, false);
  assert.match(byId.get('projectMemoryScope')!.innerHTML, /\/repo-alpha/);
  assert.ok(byId.get('projectMemoryList')!.innerHTML.includes('Use &lt;strict&gt; TypeScript'));
  assert.ok(byId.get('memoryProposalsBox')!.innerHTML.includes('Keep &lt;one&gt; chat'));
  assert.ok(byId.get('memoryBox')!.innerHTML.includes('Fix &lt;cache&gt;'));
  assert.ok(byId.get('memoryBox')!.innerHTML.includes('not auto-resumed'));

  // Add entry posts workspace-scoped message
  byId.get('selMemoryCategory')!.value = 'verification_command';
  byId.get('inputMemoryText')!.value = 'npm test';
  byId.get('btnAddMemory')!.dispatchEvent({ type: 'click' });
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages.at(-1))), {
    type: 'addMemoryEntry',
    workspacePath: '/repo-alpha',
    category: 'verification_command',
    text: 'npm test',
  });
  assert.equal(byId.get('inputMemoryText')!.value, '');

  // Clear posts workspace-scoped clearProjectMemory message
  byId.get('btnClearMemory')!.dispatchEvent({ type: 'click' });
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages.at(-1))), {
    type: 'clearProjectMemory',
    workspacePath: '/repo-alpha',
  });

  // Feedback message updates status box
  sendMessage({ type: 'projectMemoryResult', ok: true, message: 'Saved confirmed memory entry.' });
  assert.equal(byId.get('projectMemoryFeedback')!.textContent, 'Saved confirmed memory entry.');
});

test('AgentBridgeSidebarProvider rejects cross-workspace project memory edits in multi-root sessions', async () => {
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-sb-a-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-sb-b-'));
  const addedCalls: Array<{ ws: string; cat: string; text: string }> = [];
  const posted: any[] = [];

  try {
    const vscodeStub = {
      workspace: {
        workspaceFolders: [
          { name: 'repoA', uri: { fsPath: repoA } },
          { name: 'repoB', uri: { fsPath: repoB } },
        ],
      },
      window: {
        showWarningMessage: async () => undefined,
        showErrorMessage: () => {},
      },
    };
    const Provider = loadSidebarProviderClass(vscodeStub);
    let receiveHandler: ((msg: any) => Promise<void>) | undefined;
    const provider = new Provider({
      extensionUri: { toString: () => 'file:///ext' },
      orchestrator: {
        on: () => {},
        getStateSnapshot: () => ({ sessionId: 's1', sessionWorkspacePath: repoA, timeline: [] }),
        listSavedSessions: () => [],
        getProjectMemorySnapshot: (ws: string) => ({
          resolved: Boolean(ws),
          workspacePath: ws,
          entries: [],
          pendingProposals: [],
        }),
        addProjectMemoryEntry: (ws: string, cat: string, text: string) => {
          addedCalls.push({ ws, cat, text });
          return { ok: true, entry: { id: 'e1' } };
        },
        dismissMemoryProposal: () => true,
      },
      telemetry: { getSummary: async () => ({}) },
      usageManager: { on: () => {} },
      promptStore: { isCustomized: () => false, getPath: () => '/p' },
      refreshModels: async () => ({ codexModels: [], heliumModels: [] }),
      getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }),
      startupWarnings: [],
    });
    provider.resolveWebviewView({
      webview: {
        options: {},
        html: '',
        onDidReceiveMessage: (cb: any) => {
          receiveHandler = cb;
          return { dispose: () => {} };
        },
        postMessage: async (msg: any) => {
          posted.push(msg);
        },
      },
    });

    // Attempting to write to repoB while session workspace is repoA must be rejected
    await receiveHandler!({
      type: 'addMemoryEntry',
      workspacePath: repoB,
      category: 'decision',
      text: 'Wrong workspace note',
    });
    assert.equal(addedCalls.length, 0);
    assert.equal(posted.find((m) => m.type === 'projectMemoryResult')?.ok, false);

    // Matching session workspace succeeds
    posted.length = 0;
    await receiveHandler!({
      type: 'addMemoryEntry',
      workspacePath: repoA,
      category: 'decision',
      text: 'Right workspace note',
    });
    assert.equal(addedCalls.length, 1);
    assert.equal(addedCalls[0].ws, fs.realpathSync(repoA));
    assert.equal(posted.find((m) => m.type === 'projectMemoryResult')?.ok, true);
  } finally {
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test('Prompts tab UI & sidebar payload expose only Astra, Helium, and shared Reviewer', () => {
  const posted: any[] = [];
  const Provider = loadSidebarProviderClass({
    workspace: { workspaceFolders: [] },
    window: {
      showWarningMessage: async () => undefined,
      showErrorMessage: () => {},
    },
  });
  const provider = new Provider({
    extensionUri: { toString: () => 'file:///ext' },
    orchestrator: {
      on: () => {},
      getStateSnapshot: () => ({ sessionId: 's1', timeline: [] }),
      listSavedSessions: () => [],
    },
    telemetry: { getSummary: async () => ({}) },
    usageManager: { on: () => {} },
    promptStore: {
      isCustomized: (role: string) => role === 'reviewer',
      getPath: (role: string) => `/storage/prompts/${role}.md`,
    },
    refreshModels: async () => ({ codexModels: [], heliumModels: [] }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }),
    startupWarnings: [],
  });

  provider.resolveWebviewView({
    webview: {
      options: {},
      html: '',
      onDidReceiveMessage: () => ({ dispose: () => {} }),
      postMessage: async (msg: any) => {
        posted.push(msg);
      },
    },
  });

  const stateMsg = posted.find((m) => m.type === 'state');
  assert.ok(stateMsg);
  assert.deepEqual(
    stateMsg.prompts.map((p: any) => p.role),
    ['astra', 'helium', 'reviewer']
  );
  assert.equal(stateMsg.prompts[2].customized, true);
  assert.equal(stateMsg.prompts[2].path, '/storage/prompts/reviewer.md');

  const { html, byId, sendState } = createWebviewHarness();
  assert.match(html, /reviewer\.md/);
  assert.match(html, /shared by Sonnet, Neon, and Sol/i);

  sendState({}, { prompts: stateMsg.prompts });
  const promptListHtml = byId.get('promptList')!.innerHTML;
  assert.match(promptListHtml, /data-role="astra"/);
  assert.match(promptListHtml, /data-role="helium"/);
  assert.match(promptListHtml, /data-role="reviewer"/);
  assert.doesNotMatch(promptListHtml, /data-role="(?:sol|sonnet|neon)"/);
});

test('Logs & Stats renders Estimated Quota per Turn with no-data state, scope disclosure, overlap counts, and separate non-success outcomes', () => {
  const { html, byId, sendMessage } = createWebviewHarness();
  assert.match(html, /Estimated Quota per Turn/);
  assert.match(html, /Shared-pool estimates/);
  assert.match(html, /no inferred backfill/i);
  assert.match(html, /Separate hosts, other VS Code profiles, older builds, and external CLI activity/i);

  const sendTelemetry = (summary: any) => {
    sendMessage({ type: 'telemetry', summary });
  };

  const baseSummary = {
    solCatchRatePct: 0,
    codexReviewsOffloadedCount: 0,
    firstPassApprovalRatePct: 0,
    overrideFalsePositivePct: 0,
    completedWithoutReview: 0,
    skippedBySetting: 0,
    skippedByAstra: 0,
    gravityCounts: { critical: 0, high: 0, medium: 0, low: 0 },
    recentCaughtIssues: [],
    recentSuccessfulPrompts: [],
  };

  // No-data state
  sendTelemetry({
    ...baseSummary,
    modelQuotaUsage: {
      available: true,
      unavailableReason: null,
      totalRecords: 0,
      activeInFlightCount: 0,
      incompleteRecordCount: 0,
      corruptRecordCount: 0,
      excludedOverlapTotal: 0,
      hasUnknownAccountScope: false,
      groups: [],
    },
  });
  const emptyHtml = byId.get('modelQuotaUsageContainer')!.innerHTML;
  assert.match(emptyHtml, /No quota turn measurements recorded yet/);

  // Unavailable coordination warning + populated groups with escaping
  sendTelemetry({
    ...baseSummary,
    modelQuotaUsage: {
      available: false,
      unavailableReason: 'EACCES <dir>',
      totalRecords: 5,
      activeInFlightCount: 1,
      incompleteRecordCount: 1,
      corruptRecordCount: 0,
      excludedOverlapTotal: 2,
      hasUnknownAccountScope: true,
      groups: [
        {
          key: 'k1',
          role: 'helium_fallback',
          roleLabel: 'Helium Fallback',
          poolId: 'antigravity_claude',
          provider: 'antigravity',
          modelId: 'claude-sonnet-5-5-high',
          modelLabel: 'Claude Sonnet 5.5 (High)',
          effort: 'high',
          reviewerFamily: null,
          isThrottlePlanner: false,
          usedFallback: true,
          accountScope: 'conservative_shared',
          totalAttempts: 4,
          successTurns: 2,
          inFlightTurns: 1,
          incompleteTurns: 0,
          providerErrorTurns: 1,
          quotaRejectedTurns: 0,
          cancelledTurns: 0,
          overlapExcludedTurns: 1,
          fiveHour: {
            meanDeltaPct: 3.5,
            sampleCount: 1,
            zeroDeltaCount: 0,
            excludedOverlap: 1,
            excludedUnknown: 0,
            excludedResetOrMismatch: 0,
            excludedIncreasing: 0,
          },
          weekly: {
            meanDeltaPct: 0,
            sampleCount: 1,
            zeroDeltaCount: 1,
            excludedOverlap: 1,
            excludedUnknown: 0,
            excludedResetOrMismatch: 1,
            excludedIncreasing: 0,
          },
        },
        {
          key: 'k2',
          role: 'astra_throttle',
          roleLabel: 'Throttle Planner',
          poolId: 'codex',
          provider: 'codex',
          modelId: 'gpt-6.2-sol<script>',
          modelLabel: null,
          effort: 'high',
          reviewerFamily: null,
          isThrottlePlanner: true,
          usedFallback: false,
          accountScope: 'conservative_shared',
          totalAttempts: 1,
          successTurns: 0,
          inFlightTurns: 0,
          incompleteTurns: 0,
          providerErrorTurns: 0,
          quotaRejectedTurns: 1,
          cancelledTurns: 0,
          overlapExcludedTurns: 0,
          fiveHour: {
            meanDeltaPct: null,
            sampleCount: 0,
            zeroDeltaCount: 0,
            excludedOverlap: 0,
            excludedUnknown: 0,
            excludedResetOrMismatch: 0,
            excludedIncreasing: 0,
          },
          weekly: {
            meanDeltaPct: null,
            sampleCount: 0,
            zeroDeltaCount: 0,
            excludedOverlap: 0,
            excludedUnknown: 0,
            excludedResetOrMismatch: 0,
            excludedIncreasing: 0,
          },
        },
      ],
    },
  });

  const populatedHtml = byId.get('modelQuotaUsageContainer')!.innerHTML;
  assert.match(populatedHtml, /Overlap coordination unavailable/);
  assert.match(populatedHtml, /EACCES &lt;dir&gt;/);
  assert.match(populatedHtml, /Account scope: conservative shared/);
  assert.match(populatedHtml, /claude-sonnet-5-5-high/);
  assert.match(populatedHtml, /Helium Fallback/);
  assert.match(populatedHtml, /3\.50 pp/);
  assert.match(populatedHtml, /0\.00 pp/);
  assert.match(populatedHtml, /1 zero/);
  assert.match(populatedHtml, /Excluded overlaps: 1/);
  assert.match(populatedHtml, /Errors: 1/);
  assert.match(populatedHtml, /Quota rejects: 1/);
  assert.match(populatedHtml, /In flight: 1/);
  assert.match(populatedHtml, /No valid data/);
  assert.match(populatedHtml, /Throttle Planner/);
  assert.match(populatedHtml, /gpt-6\.2-sol&lt;script&gt;/);
  assert.doesNotMatch(populatedHtml, /<script>/);
});

function makeWebviewJpeg(width = 64, height = 48): Buffer {
  const buf = Buffer.alloc(35);
  buf[0] = 0xff; buf[1] = 0xd8;
  buf[2] = 0xff; buf[3] = 0xe0; buf.writeUInt16BE(16, 4);
  buf.write('JFIF\0', 6, 'ascii');
  buf[11] = 1; buf[12] = 1;
  buf[13] = 0; buf.writeUInt16BE(1, 14); buf.writeUInt16BE(1, 16);
  buf[18] = 0; buf[19] = 0;
  buf[20] = 0xff; buf[21] = 0xc0; buf.writeUInt16BE(11, 22);
  buf[24] = 8;
  buf.writeUInt16BE(height, 25);
  buf.writeUInt16BE(width, 27);
  buf[29] = 1; buf[30] = 1; buf[31] = 0x11; buf[32] = 0;
  buf[33] = 0xff; buf[34] = 0xd9;
  return buf;
}

const WEBVIEW_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

test('Webview image attachments: CSP scoped, paste JPEG/PNG/text, picker, validation, removal, decode guard, session isolation, draft lifecycle, and metadata-only timeline chips', () => {
  // Controllable FileReader to verify duplicate-send prevention while decoding
  const pendingReaders: Array<{ finish: () => void }> = [];
  (globalThis as any).__TestFileReader = class DeferredFileReader {
    public result: string | null = null;
    public onload: (() => void) | null = null;
    public onerror: (() => void) | null = null;
    public readAsDataURL(file: any): void {
      const finish = () => {
        const mime = file?.type || 'image/png';
        const b64 = file?.__base64 ?? Buffer.from(file?.__bytes ?? []).toString('base64');
        this.result = `data:${mime};base64,${b64}`;
        if (this.onload) this.onload();
      };
      if (file?.__defer) {
        pendingReaders.push({ finish });
      } else {
        finish();
      }
    }
  };

  try {
    const { html, byId, timeline, postedMessages, sendState, sendMessage } = createWebviewHarness();

    // 1. Tightly scoped CSP: img-src data:; only (no http/https/file/vscode-resource)
    assert.match(
      html,
      /Content-Security-Policy" content="default-src 'none'; img-src data:; style-src vscode-webview: 'unsafe-inline'; script-src 'nonce-[^']+';"/
    );
    // Markdown images remain blocked (data:, https:, and raw HTML <img> never emit <img> tags)
    const mdDataHtml = renderSafeMarkdown('![alt](data:image/png;base64,AAAA)');
    assert.doesNotMatch(mdDataHtml, /<img\b/i);
    const mdHttpsHtml = renderSafeMarkdown('![alt](https://evil.example/x.png)');
    assert.doesNotMatch(mdHttpsHtml, /<img\b/i);
    const mdRawHtml = renderSafeMarkdown('<img src="data:image/png;base64,AAAA">');
    assert.doesNotMatch(mdRawHtml, /<img\b/i);

    sendState({ sessionId: 'sess-img-1', phase: 'idle', timeline: [] });

    const composer = byId.get('mainComposer')!;
    const input = byId.get('promptInput')!;
    const tray = byId.get('composerAttachments')!;
    const errEl = byId.get('composerAttachError')!;
    const sendBtn = byId.get('sendBtn')!;
    const attachBtn = byId.get('attachImageBtn')!;

    // 2. Ordinary text paste is NOT prevented and attaches nothing
    let textPrevented = false;
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
        files: [],
      },
      preventDefault: () => { textPrevented = true; },
    });
    assert.equal(textPrevented, false);
    assert.equal(tray.children.length, 0);

    // 3. Pasting a JPEG prevents default, renders thumbnail, NEVER auto-sends
    const jpegBytes = makeWebviewJpeg(64, 48);
    let jpegPrevented = false;
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/jpeg',
          getAsFile: () => ({ name: 'photo.jpg', type: 'image/jpeg', size: jpegBytes.length, __bytes: jpegBytes }),
        }],
        files: [],
      },
      preventDefault: () => { jpegPrevented = true; },
    });
    assert.equal(jpegPrevented, true);
    assert.equal(tray.children.length, 1);
    assert.equal(postedMessages.filter((m) => m.type === 'sendPrompt').length, 0);
    const thumb = tray.querySelector('img.composer-attach-thumb');
    assert.ok(thumb);
    assert.match(thumb.getAttribute('src') || '', /^data:image\/jpeg;base64,/);

    // 4. Unsupported GIF paste is rejected clearly without losing existing attachment or draft
    input.value = 'Keep this draft';
    input.dispatchEvent({ type: 'input' });
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/gif',
          getAsFile: () => ({ name: 'anim.gif', type: 'image/gif', size: 6, __bytes: Buffer.from('GIF89a') }),
        }],
        files: [],
      },
      preventDefault: () => {},
    });
    assert.equal(tray.children.length, 1);
    assert.equal(input.value, 'Keep this draft');
    assert.match(errEl.querySelector('span')?.textContent || '', /Unsupported image format \(GIF\)/i);

    // 5. Spoofed MIME (GIF bytes claiming image/jpeg) and dimension bomb rejected
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/jpeg',
          getAsFile: () => ({ name: 'fake.jpg', type: 'image/jpeg', size: 6, __bytes: Buffer.from('GIF89a') }),
        }],
        files: [],
      },
      preventDefault: () => {},
    });
    assert.equal(tray.children.length, 1);
    assert.match(errEl.querySelector('span')?.textContent || '', /Unsupported|corrupted/i);

    const bombJpeg = makeWebviewJpeg(5000, 100);
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/jpeg',
          getAsFile: () => ({ name: 'bomb.jpg', type: 'image/jpeg', size: bombJpeg.length, __bytes: bombJpeg }),
        }],
        files: [],
      },
      preventDefault: () => {},
    });
    assert.equal(tray.children.length, 1);
    assert.match(errEl.querySelector('span')?.textContent || '', /dimensions/i);

    // 6. Deferred PNG paste blocks duplicate Send while decoding
    composer.dispatchEvent({
      type: 'paste',
      clipboardData: {
        items: [{
          kind: 'file',
          type: 'image/png',
          getAsFile: () => ({ name: 'screenshot.png', type: 'image/png', size: WEBVIEW_PNG_1X1.length, __bytes: WEBVIEW_PNG_1X1, __defer: true }),
        }],
        files: [],
      },
      preventDefault: () => {},
    });
    assert.equal(sendBtn.disabled, true);
    sendBtn.click();
    assert.equal(postedMessages.filter((m) => m.type === 'sendPrompt').length, 0);
    pendingReaders.pop()!.finish();
    assert.equal(sendBtn.disabled, false);
    assert.equal(tray.children.length, 2);

    // 7. Draft & attachments survive state refresh and stay isolated per session
    sendState({ sessionId: 'sess-img-1', phase: 'idle', timeline: [] });
    assert.equal(input.value, 'Keep this draft');
    assert.equal(tray.children.length, 2);

    sendState({ sessionId: 'sess-img-2', phase: 'idle', timeline: [] });
    assert.equal(input.value, '');
    assert.equal(tray.children.length, 0);

    // Picker posts pickImages with NO paths; stale-session imagesPicked is ignored
    attachBtn.click();
    const pickReq = postedMessages.at(-1);
    assert.equal(pickReq.type, 'pickImages');
    assert.equal(pickReq.sessionId, 'sess-img-2');
    assert.equal('path' in pickReq, false);

    sendMessage({
      type: 'imagesPicked',
      sessionId: 'sess-img-1',
      attachments: [{
        id: 'stale-1',
        name: 'stale.png',
        mimeType: 'image/png',
        byteLength: WEBVIEW_PNG_1X1.length,
        width: 1,
        height: 1,
        base64Data: WEBVIEW_PNG_1X1.toString('base64'),
      }],
      errors: [],
    });
    assert.equal(tray.children.length, 0);

    // Switch back to sess-img-1 -> draft & 2 attachments restored!
    sendState({ sessionId: 'sess-img-1', phase: 'idle', timeline: [] });
    assert.equal(input.value, 'Keep this draft');
    assert.equal(tray.children.length, 2);

    // 8. Remove one thumbnail, keep the other and draft text
    const firstRemove = tray.querySelector('button.composer-attach-remove');
    assert.ok(firstRemove);
    firstRemove.click();
    assert.equal(tray.children.length, 1);
    assert.equal(input.value, 'Keep this draft');

    // 9. Mixed send via Ctrl+Enter preserves draft on validation error, clears on ok: true
    input.dispatchEvent({ type: 'keydown', ctrlKey: true, key: 'Enter', preventDefault: () => {} });
    const send1 = postedMessages.filter((m) => m.type === 'sendPrompt').at(-1);
    assert.ok(send1);
    assert.equal(send1.text, 'Keep this draft');
    assert.equal(send1.attachments?.length, 1);
    assert.equal(sendBtn.disabled, true);

    // Duplicate click while send is pending does NOT post a second message
    const countBeforeDup = postedMessages.filter((m) => m.type === 'sendPrompt').length;
    sendBtn.click();
    assert.equal(postedMessages.filter((m) => m.type === 'sendPrompt').length, countBeforeDup);

    // Host rejects -> draft & attachment retained!
    sendMessage({ type: 'sendPromptResult', requestId: send1.requestId, sessionId: 'sess-img-1', ok: false, error: 'Model rejects images.' });
    assert.equal(input.value, 'Keep this draft');
    assert.equal(tray.children.length, 1);
    assert.equal(sendBtn.disabled, false);
    assert.match(errEl.querySelector('span')?.textContent || '', /Model rejects images/i);

    // Voice transcript inserts cleanly alongside attached image without auto-send
    sendMessage({
      type: 'voiceTranscript',
      transcript: { requestId: 'v1', sessionId: 'sess-img-1', text: 'please inspect', language: 'en' },
    });
    assert.equal(tray.children.length, 1);
    assert.match(input.value, /please inspect/);

    // Clear text -> image-only send works and clears on acceptance!
    input.value = '';
    input.dispatchEvent({ type: 'input' });
    sendBtn.click();
    const send2 = postedMessages.filter((m) => m.type === 'sendPrompt').at(-1);
    assert.equal(send2.text, '');
    assert.equal(send2.attachments?.length, 1);
    sendMessage({ type: 'sendPromptResult', requestId: send2.requestId, sessionId: 'sess-img-1', ok: true });
    assert.equal(tray.children.length, 0);
    assert.equal(sendBtn.disabled, false);

    // 10. Timeline displays sent attachment chips with NO <img> tag and NO raw base64
    sendState({
      sessionId: 'sess-img-1',
      phase: 'idle',
      timeline: [{
        id: 'u-img-1',
        timestamp: '2026-12-28T12:00:00.000Z',
        role: 'user',
        kind: 'message',
        markdown: '',
        attachments: [{
          id: 'a-1',
          name: 'screenshot.png',
          mimeType: 'image/png',
          byteLength: WEBVIEW_PNG_1X1.length,
          width: 1,
          height: 1,
        }],
      }],
    });
    const renderedChip = timeline.querySelector('.msg-attachment-chip');
    assert.ok(renderedChip);
    assert.equal(timeline.querySelectorAll('img').length, 0);
  } finally {
    delete (globalThis as any).__TestFileReader;
  }
});

test('AgentBridgeSidebarProvider validates sendPrompt attachments and pickImages safely without trusting webview paths', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbridge-provider-img-'));
  const validPngPath = path.join(tmpDir, 'valid.png');
  const spoofJpgPath = path.join(tmpDir, 'spoof.jpg');
  const oversizedPngPath = path.join(tmpDir, 'huge.png');
  fs.writeFileSync(validPngPath, WEBVIEW_PNG_1X1);
  fs.writeFileSync(spoofJpgPath, Buffer.from('GIF89a'));
  fs.writeFileSync(oversizedPngPath, Buffer.alloc(6 * 1024 * 1024));

  const posted: any[] = [];
  const orchestratorCalls: Array<{ text: string; images?: any[] }> = [];
  let dialogUris: any[] = [];
  let readFileCalls = 0;

  const vscodeStub = {
    env: { clipboard: { writeText: async () => {} } },
    window: {
      showErrorMessage: () => {},
      showWarningMessage: () => {},
      showOpenDialog: async () => dialogUris,
    },
    workspace: {
      workspaceFolders: [{ name: 'repo', uri: { fsPath: tmpDir } }],
      fs: {
        stat: async (uri: any) => fs.statSync(uri.fsPath),
        readFile: async (uri: any) => {
          readFileCalls += 1;
          return fs.readFileSync(uri.fsPath);
        },
      },
      getConfiguration: () => ({ update: async () => {} }),
    },
    commands: { executeCommand: async () => {} },
    ConfigurationTarget: { Global: 1 },
    Uri: { file: (p: string) => ({ scheme: 'file', fsPath: p, path: p }) },
  };

  const SidebarProvider = loadSidebarProviderClass(vscodeStub);
  let activeSessionId = 'sess-host-1';
  const orchestrator = {
    on: () => {},
    getStateSnapshot: () => ({ sessionId: activeSessionId, sessionWorkspacePath: tmpDir, timeline: [] }),
    listSavedSessions: () => [],
    listExternalCodexThreads: async () => [],
    handleUserPrompt: async (text: string, _ws: string, opts?: any) => {
      orchestratorCalls.push({ text, images: opts?.images });
      opts?.onAccepted?.();
    },
  };

  const provider = new SidebarProvider({
    extensionUri: { toString: () => 'vscode-webview://ext' },
    orchestrator,
    telemetry: { getSummary: async () => ({}) },
    usageManager: { on: () => {} },
    promptStore: { isCustomized: () => false, getPath: () => '/tmp/p.md' },
    refreshModels: async () => ({ codexModels: [], heliumModels: [] }),
    getDiscoveredModels: () => ({ codexModels: [], heliumModels: [] }),
    startupWarnings: [],
  });

  let receiveHandler: ((msg: any) => Promise<void>) | null = null;
  provider.resolveWebviewView({
    webview: {
      options: {},
      html: '',
      postMessage: async (m: any) => { posted.push(m); return true; },
      onDidReceiveMessage: (cb: any) => {
        receiveHandler = cb;
        return { dispose: () => {} };
      },
    },
    visible: true,
    onDidChangeVisibility: () => ({ dispose: () => {} }),
    onDidDispose: () => ({ dispose: () => {} }),
  });

  try {
    // 1. pickImages validates magic bytes and rejects oversized BEFORE reading bytes
    dialogUris = [
      { scheme: 'file', fsPath: oversizedPngPath, path: oversizedPngPath },
      { scheme: 'file', fsPath: spoofJpgPath, path: spoofJpgPath },
      { scheme: 'file', fsPath: validPngPath, path: validPngPath },
    ];
    await receiveHandler!({ type: 'pickImages', sessionId: activeSessionId, existingCount: 0, existingBytes: 0 });
    assert.equal(readFileCalls, 2, 'oversized file must be rejected via stat before reading bytes');
    const picked = [...posted].reverse().find((m) => m.type === 'imagesPicked');
    assert.ok(picked);
    assert.equal(picked.attachments.length, 1);
    assert.equal(picked.attachments[0].mimeType, 'image/png');
    assert.equal('path' in picked.attachments[0], false);
    assert.equal(picked.errors.length, 2);

    // 2. Crafted sendPrompt with a local path and no valid base64 is rejected without reading any file
    const readsBefore = readFileCalls;
    await receiveHandler!({
      type: 'sendPrompt',
      requestId: 'r-evil',
      sessionId: activeSessionId,
      text: 'read /etc/passwd',
      attachments: [{
        id: 'x',
        name: 'passwd',
        mimeType: 'image/png',
        path: '/etc/passwd',
        filePath: '/etc/passwd',
        base64Data: '',
      }],
    });
    assert.equal(readFileCalls, readsBefore);
    assert.equal(orchestratorCalls.length, 0);
    const evilRes = [...posted].reverse().find((m) => m.type === 'sendPromptResult' && m.requestId === 'r-evil');
    assert.equal(evilRes.ok, false);

    // 3. Valid sendPrompt forwards verified transient image and accepts cleanly
    await receiveHandler!({
      type: 'sendPrompt',
      requestId: 'r-ok',
      sessionId: activeSessionId,
      text: '',
      attachments: [{
        id: 'ok-1',
        name: 'valid.png',
        mimeType: 'image/png',
        base64Data: WEBVIEW_PNG_1X1.toString('base64'),
      }],
    });
    assert.equal(orchestratorCalls.length, 1);
    assert.equal(orchestratorCalls[0].images?.length, 1);
    assert.equal(orchestratorCalls[0].images?.[0].mimeType, 'image/png');
    const okRes = [...posted].reverse().find((m) => m.type === 'sendPromptResult' && m.requestId === 'r-ok');
    assert.equal(okRes.ok, true);
  } finally {
    provider.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
