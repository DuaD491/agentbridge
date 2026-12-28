import crypto from 'node:crypto';
import * as vscode from 'vscode';

export function buildWebviewHtml(webview: vscode.Webview, extensionUri?: vscode.Uri): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const markdownScriptTag = extensionUri
    ? `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'markdown.js')).toString()}"></script>`
    : '';

  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AgentBridge</title>
  <style>
    :root {
      --bg: var(--vscode-sideBar-background);
      --fg: var(--vscode-sideBar-foreground, var(--vscode-foreground));
      --card-bg: var(--vscode-editorWidget-background, rgba(128,128,128,0.08));
      --border: var(--vscode-panel-border, rgba(128,128,128,0.25));
      --muted: var(--vscode-descriptionForeground);
      --accent: var(--vscode-button-background);
      --accent-fg: var(--vscode-button-foreground);
      --accent-hover: var(--vscode-button-hoverBackground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, rgba(128,128,128,0.35));
      --ok: #2ea043;
      --warn: #d29922;
      --high: #f85149;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 0;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      color: var(--fg);
      background: var(--bg);
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }

    .tabs {
      display: flex;
      border-bottom: 1px solid var(--border);
      background: var(--card-bg);
      flex-shrink: 0;
    }

    .tab-btn {
      flex: 1;
      background: transparent;
      color: var(--muted);
      border: none;
      border-bottom: 2px solid transparent;
      padding: 8px 6px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
    }

    .tab-btn.active {
      color: var(--fg);
      border-bottom-color: var(--accent);
    }

    .quota-strip {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 5px 9px;
      font-size: 10.5px;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      flex-shrink: 0;
      background: rgba(128,128,128,0.05);
    }

    .pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 6px;
      border-radius: 999px;
      background: rgba(128,128,128,0.14);
      font-size: 10.5px;
      white-space: nowrap;
    }

    .monitor-btn {
      background: rgba(163, 113, 247, 0.2);
      color: var(--fg);
      border: 1px solid rgba(163, 113, 247, 0.45);
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 10.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .monitor-btn:hover { background: rgba(163, 113, 247, 0.32); }

    .view-pane {
      display: none;
      flex: 1;
      overflow-y: auto;
      padding: 10px;
    }

    .view-pane.active {
      display: flex;
      flex-direction: column;
    }

    #timeline {
      display: flex;
      flex-direction: column;
      gap: 10px;
      flex: 1;
    }

    .empty-state {
      margin: auto 0;
      text-align: center;
      color: var(--muted);
      padding: 20px 12px;
      line-height: 1.5;
    }

    .msg-card {
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 9px 11px;
      background: var(--card-bg);
      line-height: 1.45;
      word-break: break-word;
    }

    .msg-user {
      background: rgba(56, 139, 253, 0.12);
      border-color: rgba(56, 139, 253, 0.35);
    }

    .msg-sol-approved {
      border-left: 3px solid var(--ok);
    }

    .msg-sol-rejected {
      border-left: 3px solid var(--high);
      background: rgba(248, 81, 73, 0.07);
    }

    .msg-helium-final {
      border-left: 3px solid #3fb950;
    }

    .inactive-section {
      opacity: 0.52;
    }

    .priority-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .priority-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--card-bg);
      font-size: 12px;
    }

    .priority-rank {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      border-radius: 999px;
      background: rgba(128,128,128,0.2);
      font-size: 10.5px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .priority-actions {
      display: flex;
      gap: 4px;
      flex-shrink: 0;
    }

    .priority-move-btn {
      padding: 2px 7px;
      font-size: 11px;
      min-width: 26px;
    }

    .msg-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 5px;
      gap: 6px;
    }

    .msg-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .copy-msg-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1px 6px;
      font-family: inherit;
      font-size: 10px;
      font-weight: 600;
      line-height: 1.4;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .copy-msg-btn:hover {
      color: var(--fg);
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.16));
    }

    .copy-msg-btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
      color: var(--fg);
    }

    .copy-msg-btn:disabled {
      opacity: 0.65;
      cursor: default;
    }

    .copy-msg-btn.copied {
      color: var(--ok);
      border-color: var(--ok);
      background: rgba(46, 160, 67, 0.12);
    }

    .copy-msg-btn.copy-error {
      color: var(--high);
      border-color: var(--high);
      background: rgba(248, 81, 73, 0.12);
    }

    .copy-error-note {
      margin: 0 0 5px;
      padding: 3px 6px;
      border-radius: 4px;
      border: 1px solid rgba(248, 81, 73, 0.45);
      background: rgba(248, 81, 73, 0.1);
      color: var(--high);
      font-size: 10.5px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }

    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    .role-badge {
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      font-size: 10px;
    }

    .role-user { color: #58a6ff; }
    .role-astra { color: #a371f7; }
    .role-helium { color: #3fb950; }
    .role-sol { color: #d29922; }

    .compact-step-wrap {
      position: relative;
    }

    .compact-step-wrap details.compact-step > summary.has-copy-btn {
      padding-right: 72px;
    }

    .compact-step-copy-btn {
      position: absolute;
      top: 5px;
      right: 8px;
    }

    .compact-step-wrap .copy-error-note {
      margin: 4px 0 0;
    }

    details.compact-step {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 9px;
      background: rgba(128,128,128,0.05);
      font-size: 12px;
    }

    details.compact-step summary {
      cursor: pointer;
      font-weight: 600;
      font-size: 11.5px;
      color: var(--muted);
      outline: none;
    }

    .md-body {
      font-size: 12.5px;
      line-height: 1.5;
      overflow-wrap: anywhere;
      word-break: break-word;
      min-width: 0;
    }

    .md-body > :first-child { margin-top: 0; }
    .md-body > :last-child { margin-bottom: 0; }

    .md-body p {
      margin: 0 0 0.6em;
    }

    .md-body h1, .md-body h2, .md-body h3, .md-body h4, .md-body h5, .md-body h6 {
      margin: 0.75em 0 0.35em;
      line-height: 1.3;
      font-weight: 700;
      color: var(--fg);
    }
    .md-body h1 { font-size: 1.25em; border-bottom: 1px solid var(--border); padding-bottom: 0.18em; }
    .md-body h2 { font-size: 1.14em; border-bottom: 1px solid var(--border); padding-bottom: 0.12em; }
    .md-body h3 { font-size: 1.06em; }
    .md-body h4, .md-body h5, .md-body h6 { font-size: 1em; }

    .md-body ul, .md-body ol {
      margin: 0 0 0.6em;
      padding-left: 1.4em;
    }
    .md-body li {
      margin: 0.18em 0;
    }
    .md-body li > ul, .md-body li > ol {
      margin: 0.2em 0 0.1em;
    }

    .md-body blockquote {
      margin: 0.5em 0;
      padding: 0.3em 0.75em;
      border-left: 3px solid var(--vscode-textBlockQuote-border, var(--border));
      background: var(--vscode-textBlockQuote-background, rgba(128,128,128,0.08));
      color: var(--muted);
    }
    .md-body blockquote > :first-child { margin-top: 0; }
    .md-body blockquote > :last-child { margin-bottom: 0; }

    .md-body hr {
      border: none;
      border-top: 1px solid var(--border);
      margin: 0.75em 0;
    }

    .md-body a {
      color: var(--vscode-textLink-foreground, #3794ff);
      text-decoration: underline;
      word-break: break-all;
    }
    .md-body a:hover {
      color: var(--vscode-textLink-activeForeground, #58a6ff);
    }

    .md-body :not(pre) > code {
      font-family: var(--vscode-editor-font-family, monospace);
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.18));
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 0.92em;
    }

    .md-body pre.md-code-block {
      margin: 0.55em 0;
      padding: 8px 10px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.14));
      overflow-x: auto;
      max-width: 100%;
      font-size: 11.5px;
      line-height: 1.45;
      white-space: pre;
    }
    .md-body pre.md-code-block code {
      font-family: var(--vscode-editor-font-family, monospace);
      background: transparent;
      padding: 0;
      border-radius: 0;
      font-size: inherit;
    }

    .md-code-wrap {
      margin: 0.55em 0;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.14));
      overflow: hidden;
      max-width: 100%;
    }

    .md-code-wrap pre.md-code-block {
      margin: 0;
      border: none;
      border-radius: 0;
      background: transparent;
    }

    .md-code-toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 4px 8px;
      border-bottom: 1px solid var(--border);
      background: rgba(128,128,128,0.09);
      font-size: 10px;
      line-height: 1.3;
      flex-wrap: wrap;
    }

    .md-code-label-group {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      flex-wrap: wrap;
    }

    .md-code-lang {
      font-weight: 700;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    .md-code-meta {
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(128,128,128,0.18);
      color: var(--muted);
      font-size: 9.5px;
      font-weight: 600;
    }

    .md-code-warn {
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(210, 153, 34, 0.22);
      color: #e3b341;
      font-size: 9.5px;
      font-weight: 600;
    }

    .md-code-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }

    .code-action-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1px 6px;
      font-family: inherit;
      font-size: 10px;
      font-weight: 600;
      line-height: 1.35;
      cursor: pointer;
      white-space: nowrap;
    }

    .code-action-btn:hover:not(:disabled) {
      color: var(--fg);
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18));
    }

    .code-action-btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
      color: var(--fg);
    }

    .code-action-btn:disabled {
      opacity: 0.6;
      cursor: default;
    }

    .code-action-btn.ok {
      color: var(--ok);
      border-color: var(--ok);
      background: rgba(46, 160, 67, 0.12);
    }

    .code-action-btn.error {
      color: var(--high);
      border-color: var(--high);
      background: rgba(248, 81, 73, 0.12);
    }

    .code-action-note {
      padding: 4px 8px;
      border-top: 1px solid rgba(248, 81, 73, 0.35);
      background: rgba(248, 81, 73, 0.08);
      color: var(--high);
      font-size: 10.5px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }

    .code-stage-box {
      padding: 6px 8px;
      border-top: 1px solid var(--border);
      background: rgba(210, 153, 34, 0.07);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .code-stage-notice {
      font-size: 10.5px;
      color: var(--muted);
      line-height: 1.35;
    }

    .code-stage-textarea {
      width: 100%;
      min-height: 60px;
      max-height: 180px;
      resize: vertical;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 5px 7px;
    }

    .code-stage-actions {
      display: flex;
      justify-content: flex-end;
      gap: 5px;
    }

    .md-file-ref {
      display: inline;
      background: none;
      border: none;
      padding: 0;
      margin: 0;
      border-radius: 2px;
      color: var(--vscode-textLink-foreground, #3794ff);
      font-family: inherit;
      font-size: inherit;
      line-height: inherit;
      text-decoration: none;
      cursor: pointer;
      word-break: break-word;
      text-align: left;
    }

    .md-file-ref:hover,
    .md-file-ref:focus,
    .md-file-ref:focus-visible {
      color: var(--vscode-textLink-activeForeground, #58a6ff);
      text-decoration: none;
    }

    .md-file-ref:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.16));
    }

    .md-file-ref:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
      border-radius: 2px;
    }

    .md-file-ref code {
      color: inherit;
      text-decoration: none;
    }

    .md-file-ref-code:hover {
      background: none;
    }

    .md-file-ref-code:hover > code {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.16));
    }

    .md-table-wrap {
      margin: 0.55em 0;
      overflow-x: auto;
      max-width: 100%;
      border: 1px solid var(--border);
      border-radius: 4px;
    }
    .md-table {
      border-collapse: collapse;
      width: max-content;
      min-width: 100%;
      font-size: 11.5px;
    }
    .md-table th, .md-table td {
      padding: 5px 8px;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
      white-space: normal;
      overflow-wrap: break-word;
    }
    .md-table th:last-child, .md-table td:last-child {
      border-right: none;
    }
    .md-table tr:last-child td {
      border-bottom: none;
    }
    .md-table th {
      font-weight: 700;
      background: rgba(128,128,128,0.14);
    }

    .md-blocked-img {
      font-size: 11px;
      color: var(--muted);
      font-style: italic;
    }

    .quota-wait-banner {
      display: none;
      flex-direction: column;
      gap: 6px;
      padding: 9px 10px;
      border-top: 2px solid var(--warn);
      background: rgba(210, 153, 34, 0.12);
      font-size: 11.5px;
      flex-shrink: 0;
    }
    .quota-wait-banner.visible { display: flex; }
    .quota-wait-meta {
      color: var(--muted);
      font-size: 11px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }

    .status-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border-top: 1px solid var(--border);
      background: rgba(56, 139, 253, 0.1);
      font-size: 11.5px;
      flex-shrink: 0;
    }

    .status-banner.visible { display: flex; }

    .intervention-drawer {
      display: none;
      flex-direction: column;
      gap: 8px;
      padding: 10px;
      border-top: 2px solid var(--high);
      background: var(--card-bg);
      max-height: 54vh;
      overflow-y: auto;
      flex-shrink: 0;
    }

    .intervention-drawer.visible { display: flex; }

    .issue-item {
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 7px 8px;
      font-size: 11.5px;
      background: rgba(128,128,128,0.06);
    }

    .grav-badge {
      display: inline-block;
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .grav-low { background: rgba(128,128,128,0.25); }
    .grav-medium { background: rgba(210,153,34,0.25); color: #e3b341; }
    .grav-high { background: rgba(248,81,73,0.25); color: #ff7b72; }
    .grav-critical { background: rgba(255,59,48,0.35); color: #ffa198; }

    .link-btn {
      background: none;
      border: none;
      color: var(--vscode-textLink-foreground);
      cursor: pointer;
      padding: 0;
      font-size: 11.5px;
      text-decoration: underline;
      font-family: var(--vscode-editor-font-family, monospace);
    }

    .target-selector {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
    }

    .target-pill {
      flex: 1;
      padding: 5px 7px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: transparent;
      color: var(--fg);
      cursor: pointer;
    }

    .target-pill.selected {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: var(--accent);
    }

    .composer {
      border-top: 1px solid var(--border);
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      background: var(--bg);
      flex-shrink: 0;
    }

    textarea {
      width: 100%;
      min-height: 58px;
      max-height: 150px;
      resize: vertical;
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 5px;
      padding: 7px 8px;
      font-family: inherit;
      font-size: 12.5px;
    }

    .btn-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }

    .composer-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .attach-img-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 26px;
      min-width: 28px;
      padding: 0 7px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--card-bg);
      color: var(--fg);
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .attach-img-btn:hover:not(:disabled) { background: rgba(128,128,128,0.22); }
    .attach-img-btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
    }
    .attach-img-btn:disabled { opacity: 0.48; cursor: not-allowed; }
    .attach-img-btn svg {
      width: 14px;
      height: 14px;
      display: block;
      fill: currentColor;
      flex-shrink: 0;
    }

    .composer-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .composer-attach-card {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 4px 6px;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--card-bg);
      font-size: 11px;
    }

    .composer-attach-thumb {
      width: 38px;
      height: 38px;
      object-fit: cover;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: rgba(128,128,128,0.12);
      flex-shrink: 0;
    }

    .composer-attach-info {
      display: flex;
      flex-direction: column;
      min-width: 0;
      max-width: 155px;
      line-height: 1.3;
    }

    .composer-attach-name {
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .composer-attach-meta {
      font-size: 10px;
      color: var(--muted);
      white-space: nowrap;
    }

    .composer-attach-remove {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--muted);
      font-size: 14px;
      line-height: 1;
      cursor: pointer;
      flex-shrink: 0;
    }
    .composer-attach-remove:hover {
      color: var(--high);
      border-color: rgba(248, 81, 73, 0.4);
      background: rgba(248, 81, 73, 0.1);
    }
    .composer-attach-remove:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
    }

    .composer-attach-error {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 8px;
      border-radius: 5px;
      border: 1px solid rgba(248, 81, 73, 0.45);
      background: rgba(248, 81, 73, 0.1);
      color: var(--high);
      font-size: 11px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }

    .composer-attach-error-dismiss {
      background: transparent;
      border: none;
      color: inherit;
      cursor: pointer;
      padding: 0 2px;
      font-size: 13px;
      line-height: 1;
      flex-shrink: 0;
    }

    .composer-attach-status {
      font-size: 10.5px;
      color: var(--muted);
    }

    .msg-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 6px;
    }

    .msg-attachment-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: rgba(128,128,128,0.12);
      font-size: 10.5px;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }

    .msg-attachment-meta {
      color: var(--muted);
      font-size: 10px;
    }

    .voice-mic-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 26px;
      min-width: 28px;
      padding: 0 7px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--card-bg);
      color: var(--fg);
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .voice-mic-btn:hover { background: rgba(128,128,128,0.22); }
    .voice-mic-btn:focus-visible {
      outline: 1px solid var(--vscode-focusBorder, var(--accent));
      outline-offset: 1px;
    }
    .voice-mic-btn:disabled { opacity: 0.48; cursor: not-allowed; }
    .voice-mic-btn.recording {
      background: rgba(248,81,73,0.18);
      border-color: var(--high);
      color: var(--high);
    }
    .voice-mic-btn.busy {
      border-color: var(--accent);
      color: var(--accent);
    }
    .voice-mic-btn.unavailable {
      opacity: 0.7;
    }
    .voice-mic-btn svg {
      width: 14px;
      height: 14px;
      display: block;
      fill: currentColor;
      flex-shrink: 0;
    }

    .voice-panel {
      display: none;
      flex-direction: column;
      gap: 5px;
      padding: 6px 8px;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--card-bg);
      font-size: 11.5px;
      line-height: 1.35;
    }
    .voice-panel.visible { display: flex; }
    .voice-panel.recording {
      border-color: var(--high);
      background: rgba(248,81,73,0.08);
    }
    .voice-panel.error,
    .voice-panel.unavailable {
      border-color: var(--warn);
      background: rgba(210,153,34,0.09);
    }
    .voice-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .voice-status-left {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }
    .voice-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--high);
      flex-shrink: 0;
      animation: voicePulse 1.1s ease-in-out infinite;
    }
    @keyframes voicePulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.82); }
    }
    .voice-meter {
      flex: 1;
      min-width: 50px;
      height: 6px;
      border-radius: 3px;
      background: rgba(128,128,128,0.22);
      overflow: hidden;
    }
    .voice-meter-fill {
      height: 100%;
      width: 0%;
      border-radius: 3px;
      background: var(--ok);
      transition: width 60ms linear;
    }
    .voice-time {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      color: var(--fg);
      flex-shrink: 0;
    }
    .voice-lang-tag {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      padding: 1px 4px;
      border-radius: 3px;
      border: 1px solid var(--border);
      color: var(--muted);
      flex-shrink: 0;
    }
    .voice-detail {
      font-size: 11px;
      color: var(--muted);
      word-break: break-word;
    }
    .voice-actions {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .voice-mini-btn {
      padding: 2px 7px;
      font-size: 11px;
      border-radius: 4px;
    }
    .voice-notice {
      font-size: 10.5px;
      color: var(--muted);
      display: none;
    }
    .voice-notice.visible { display: block; }

    .btn {
      background: var(--accent);
      color: var(--accent-fg);
      border: none;
      border-radius: 4px;
      padding: 5px 11px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn:hover { background: var(--accent-hover); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }

    .btn-secondary {
      background: rgba(128,128,128,0.2);
      color: var(--fg);
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-bottom: 12px;
    }

    .kpi-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      background: var(--card-bg);
    }

    .kpi-val {
      font-size: 18px;
      font-weight: 700;
      margin-top: 2px;
    }

    .kpi-lbl {
      font-size: 10.5px;
      color: var(--muted);
    }

    .section-title {
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin: 12px 0 6px;
    }

    .bar-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      margin-bottom: 5px;
    }

    .bar-track {
      flex: 1;
      height: 7px;
      background: rgba(128,128,128,0.18);
      border-radius: 4px;
      overflow: hidden;
    }

    .bar-fill {
      height: 100%;
      border-radius: 4px;
    }

    .form-group {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-bottom: 11px;
    }

    .form-group label {
      font-size: 11.5px;
      font-weight: 600;
    }

    select, input[type="text"] {
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 4px;
      padding: 5px 7px;
      font-size: 12px;
    }

    .prompt-vault-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 8px;
      background: var(--card-bg);
    }

    .quota-usage-note {
      font-size: 10.5px;
      color: var(--muted);
      line-height: 1.4;
      margin-bottom: 8px;
    }

    .quota-usage-warning {
      font-size: 11px;
      color: #e3b341;
      border: 1px solid rgba(210, 153, 34, 0.45);
      background: rgba(210, 153, 34, 0.1);
      border-radius: 5px;
      padding: 6px 8px;
      margin-bottom: 8px;
    }

    .quota-usage-card {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 8px;
      background: var(--card-bg);
      font-size: 11.5px;
    }

    .quota-usage-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 6px;
      margin-bottom: 4px;
      flex-wrap: wrap;
    }

    .quota-usage-model {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      font-weight: 700;
      word-break: break-all;
    }

    .quota-usage-meta {
      display: flex;
      gap: 5px;
      flex-wrap: wrap;
      font-size: 10.5px;
      color: var(--muted);
      margin-bottom: 5px;
    }

    .quota-usage-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      margin-bottom: 5px;
    }

    .quota-usage-win {
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 4px 6px;
      background: rgba(128,128,128,0.06);
    }

    .quota-usage-win-lbl {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      color: var(--muted);
    }

    .quota-usage-win-val {
      font-size: 12px;
      font-weight: 700;
      margin-top: 1px;
    }

    .quota-usage-win-sub {
      font-size: 10px;
      color: var(--muted);
    }

    .quota-usage-foot {
      font-size: 10.5px;
      color: var(--muted);
      line-height: 1.35;
    }

    .session-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 5px 8px;
      margin-bottom: 8px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--card-bg);
      font-size: 11.5px;
    }

    .session-list-drawer {
      display: none;
      flex-direction: column;
      gap: 5px;
      margin-bottom: 10px;
      padding: 7px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: rgba(128,128,128,0.06);
      max-height: 220px;
      overflow-y: auto;
    }

    .session-list-drawer.open { display: flex; }

    .session-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      border: 1px solid var(--border);
      border-radius: 5px;
      background: var(--card-bg);
      cursor: pointer;
    }

    .session-row.active-session {
      border-color: var(--accent);
      background: rgba(56, 139, 253, 0.12);
    }

    .repo-badge-current {
      background: rgba(46, 160, 67, 0.22);
      color: #3fb950;
      font-weight: 700;
    }

    .repo-badge-other {
      background: rgba(210, 153, 34, 0.2);
      color: #e3b341;
    }
  </style>
</head>
<body>
  <div class="tabs">
    <button class="tab-btn active" data-tab="chat">Conversation</button>
    <button class="tab-btn" data-tab="analytics">Logs & Stats</button>
    <button class="tab-btn" data-tab="models">Routing</button>
    <button class="tab-btn" data-tab="prompts">Prompts &amp; Memory</button>
  </div>

  <div class="quota-strip">
    <div style="display:flex; gap:4px; flex-wrap:wrap;" id="quotaPills">
      <span class="pill" id="pillNextReviewer">Reviewer: Auto</span>
    </div>
    <button class="monitor-btn" id="openMonitorBtn" title="Pop open full Usage & Bottleneck Monitor">Usage Monitor</button>
  </div>

  <!-- TAB 1: CONVERSATION -->
  <div class="view-pane active" id="pane-chat">
    <div class="session-bar">
      <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1;">
        <button class="btn btn-secondary" id="toggleSessionsBtn" style="padding:2px 7px;font-size:11px;white-space:nowrap;">Chats (0)</button>
        <span id="activeSessionTitle" style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">New Chat</span>
        <span class="pill" id="activeSessionRepoBadge" style="display:none;"></span>
      </div>
      <button class="btn btn-secondary" id="newChatBtn" style="padding:2px 7px;font-size:11px;white-space:nowrap;" title="Start a fresh Astra chat for this repo">+ New</button>
    </div>
    <div class="session-list-drawer" id="sessionListDrawer"></div>
    <div id="warningsBox"></div>
    <div id="copyLiveRegion" class="sr-only" aria-live="polite" aria-atomic="true"></div>
    <div id="timeline">
      <div class="empty-state">
        <strong>AgentBridge Ready</strong><br/>
        Talk to <strong>Astra</strong> normally. Coding runs in <strong>Helium</strong>, and verification dynamically routes across <strong>Sonnet -> Neon -> Sol</strong> to preserve your shared Codex quota.
      </div>
    </div>
  </div>

  <!-- WAITING FOR QUOTA BANNER -->
  <div class="quota-wait-banner" id="quotaWaitBanner">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
      <strong id="quotaWaitTitle" style="color:var(--fg);">Waiting for Quota</strong>
      <span class="pill" id="quotaWaitBadge">paused</span>
    </div>
    <div class="quota-wait-meta" id="quotaWaitReason"></div>
    <div class="quota-wait-meta" id="quotaWaitTimes"></div>
    <div class="btn-row" style="justify-content:flex-end;">
      <button class="btn btn-secondary" id="quotaWaitCancelBtn">Cancel</button>
      <button class="btn" id="quotaWaitRetryBtn">Retry Now</button>
    </div>
  </div>

  <!-- LIVE PROGRESS BANNER -->
  <div class="status-banner" id="statusBanner">
    <span id="statusText">Working...</span>
    <button class="btn btn-secondary" id="cancelBtn">Stop</button>
  </div>

  <!-- INTERVENTION DRAWER (ON REJECTION) -->
  <div class="intervention-drawer" id="interventionDrawer">
    <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
      <strong style="font-size:12px; color:#ff7b72;" id="intHeadline">Reviewer Caught Issues</strong>
      <button class="btn btn-secondary" id="openFullDiffBtn" style="padding:3px 7px; font-size:11px;">View Git Diff</button>
    </div>
    <div id="intIssuesList" style="display:flex; flex-direction:column; gap:6px;"></div>

    <div style="font-size:11px; color:var(--muted); margin-top:2px;">Choose which agent handles this:</div>
    <div class="target-selector">
      <button class="target-pill selected" data-target="helium">-> Helium (Fix)</button>
      <button class="target-pill" data-target="astra">-> Astra (Replan)</button>
      <button class="target-pill" data-target="sol" id="pillAskReviewer">-> Reviewer (Ask)</button>
    </div>
    <textarea id="intInput" placeholder="Optional instructions for selected agent (leave blank for automatic fix request to Helium)..."></textarea>
    <div class="btn-row">
      <button class="btn btn-secondary" id="overrideBtn">Override & Accept</button>
      <button class="btn" id="sendInterventionBtn">Send to Helium</button>
    </div>
  </div>

  <!-- MAIN CHAT COMPOSER -->
  <div class="composer" id="mainComposer">
    <div class="voice-panel" id="voicePanel" role="status" aria-live="polite">
      <div class="voice-row" id="voiceHeaderRow">
        <div class="voice-status-left">
          <span class="voice-dot" id="voiceRecDot" style="display:none;"></span>
          <strong id="voiceStateLabel">Local dictation</strong>
          <span class="voice-lang-tag" id="voiceLangTag">AUTO</span>
        </div>
        <span class="voice-time" id="voiceElapsed" style="display:none;">0:00</span>
      </div>
      <div class="voice-row" id="voiceMeterRow" style="display:none;">
        <div class="voice-meter" role="meter" aria-label="Microphone level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="voiceMeterBar">
          <div class="voice-meter-fill" id="voiceMeterFill"></div>
        </div>
      </div>
      <div class="voice-detail" id="voiceDetail" style="display:none;"></div>
      <div class="voice-actions" id="voiceActionsRow"></div>
    </div>
    <div class="voice-notice" id="voiceNotice" aria-live="polite"></div>
    <div class="composer-attach-error" id="composerAttachError" role="alert" style="display:none;"></div>
    <div class="composer-attach-status" id="composerAttachStatus" aria-live="polite" style="display:none;"></div>
    <div class="composer-attachments" id="composerAttachments" aria-label="Attached images" style="display:none;"></div>
    <textarea id="promptInput" placeholder="Ask Astra or request a feature / bugfix... (Ctrl+Enter to send, Ctrl+V to paste JPEG/PNG)"></textarea>
    <div class="btn-row">
      <span style="font-size:10.5px; color:var(--muted);" id="wsLabel"></span>
      <div class="composer-actions">
        <button type="button" class="attach-img-btn" id="attachImageBtn" aria-label="Attach JPEG or PNG images" title="Attach JPEG or PNG images (or paste with Ctrl+V / Cmd+V)">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3A1.5 1.5 0 0 0 1 4.5v7A1.5 1.5 0 0 0 2.5 13h11a1.5 1.5 0 0 0 1.5-1.5v-7A1.5 1.5 0 0 0 13.5 3h-11zM2 4.5a.5.5 0 0 1 .5-.5h11a.5.5 0 0 1 .5.5v5.09l-2.15-2.15a1.5 1.5 0 0 0-2.12 0L7.5 9.67l-.79-.79a1.5 1.5 0 0 0-2.12 0L2 11.47V4.5zm3 1a1 1 0 1 0 0 2 1 1 0 0 0 0-2z"/></svg>
        </button>
        <button type="button" class="voice-mic-btn" id="voiceMicBtn" aria-label="Start local voice dictation" aria-pressed="false" title="Dictate locally with Whisper (Escape cancels)">
          <svg id="voiceMicIcon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 10.5a2.5 2.5 0 0 0 2.5-2.5V3.5a2.5 2.5 0 1 0-5 0V8A2.5 2.5 0 0 0 8 10.5zM6.5 3.5a1.5 1.5 0 0 1 3 0V8a1.5 1.5 0 0 1-3 0V3.5zm5 4.5a.5.5 0 0 0-1 0 2.5 2.5 0 0 1-5 0 .5.5 0 0 0-1 0 3.5 3.5 0 0 0 3 3.46V13.5H5.5a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1H8.5v-2.04A3.5 3.5 0 0 0 11.5 8z"/></svg>
          <span id="voiceMicBtnLabel" style="display:none;">Stop</span>
        </button>
        <button class="btn" id="sendBtn">Send</button>
      </div>
    </div>
  </div>

  <!-- TAB 2: ANALYTICS & SUCCESSFUL PROMPTS -->
  <div class="view-pane" id="pane-analytics">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
      <strong>Verification & Quota Telemetry</strong>
      <div style="display:flex; gap:5px;">
        <button class="btn btn-secondary" id="openMonitorBtn2" style="padding:3px 8px; font-size:11px;">Popup Monitor</button>
        <button class="btn btn-secondary" id="exportStatsBtn" style="padding:3px 8px; font-size:11px;">Export</button>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-lbl">Error Catch Rate</div>
        <div class="kpi-val" id="kpiCatchRate">0%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">Codex Offloaded</div>
        <div class="kpi-val" id="kpiOffloaded">0</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">1st-Pass Approval</div>
        <div class="kpi-val" id="kpiFirstPass">0%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-lbl">User Override Rate</div>
        <div class="kpi-val" id="kpiOverrideRate">0%</div>
      </div>
    </div>
    <div style="font-size:11px; color:var(--muted); margin:-4px 0 10px;" id="kpiSkippedReviews">
      Completed without review: 0 (not counted as approvals)
    </div>

    <div class="section-title">Caught Issues by Gravity</div>
    <div id="gravityBars"></div>

    <div class="section-title">Estimated Quota per Turn</div>
    <div class="quota-usage-note">
      Shared-pool estimates in percentage points (pp) per successful turn, not exact per-model billing. Provider rounding, precision limits, and delayed reporting affect readings (valid 0 pp deltas are retained). Begins at rollout with no inferred backfill. Same-pool turns overlapping across VS Code windows sharing this extension storage are excluded for both attempts. Separate hosts, other VS Code profiles, older builds, and external CLI activity are not coordinated.
    </div>
    <div id="modelQuotaUsageContainer">
      <div style="color:var(--muted);font-size:11.5px;">No quota turn measurements recorded yet.</div>
    </div>

    <div class="section-title">Recent Issues Caught</div>
    <div id="caughtIssuesContainer"></div>

    <div class="section-title">Successful Prompts Vault</div>
    <input type="text" id="promptSearch" placeholder="Filter successful prompts..." style="margin-bottom:8px;" />
    <div id="successfulPromptsContainer"></div>
  </div>

  <!-- TAB 3: ROLE MODELS & STRATEGY -->
  <div class="view-pane" id="pane-models">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <strong>Role & Usage Routing</strong>
      <button class="btn btn-secondary" id="refreshModelsBtn" style="padding:3px 8px; font-size:11px;">Sync Quotas</button>
    </div>

    <div class="form-group">
      <div style="display:flex; align-items:center; gap:8px;">
        <input type="checkbox" id="chkEnableReviewPass" />
        <label for="chkEnableReviewPass" style="margin:0; font-weight:600;">Enable review pass</label>
      </div>
      <span style="font-size:11px; color:var(--muted); line-height:1.4;">
        Disabling this always skips independent review, and Helium writes the final user-facing summary. Enabling it lets Astra skip review only for small, low-risk changes or one small, isolated feature.
      </span>
    </div>

    <div id="reviewerSettingsSection" aria-disabled="false">
      <div id="reviewDisabledNotice" style="display:none; font-size:11px; color:var(--muted); margin-bottom:8px; padding:6px 8px; border:1px dashed var(--border); border-radius:5px;">
        Review pass is disabled. Your reviewer preferences below are preserved and inactive until re-enabled.
      </div>

      <div class="form-group">
        <label for="selReviewerStrategy">3. Reviewer Strategy (Active Usage Management)</label>
        <select id="selReviewerStrategy">
          <option value="auto" id="optStrategyAuto">Auto: Sonnet -> Neon -> Sol (by priority order)</option>
          <option value="sonnet">Pin Claude Sonnet 5.5 (Antigravity)</option>
          <option value="neon">Pin Gemini Neon (Antigravity)</option>
          <option value="sol">Pin GPT-6.2-Sol (Codex)</option>
        </select>
        <span style="font-size:11px; color:var(--muted);">
          Pinned choices stay first preference; unavailable or exhausted pins fall back using the priority order below.
        </span>
        <span style="font-size:11px; color:var(--muted);" id="activeRouteReason"></span>
      </div>

      <div class="form-group">
        <label for="selReviewerEffort">Reviewer Thinking Effort</label>
        <select id="selReviewerEffort">
          <option value="low">low</option>
          <option value="medium">medium</option>
          <option value="high">high</option>
        </select>
        <span style="font-size:11px; color:var(--muted);">
          Applies to all reviewer families (Sonnet, Neon, Sol) and overrides Astra&apos;s suggested review effort. Quota reductions and model capabilities still apply.
        </span>
      </div>

      <div class="form-group">
        <label>Reviewer Priority Order (Auto &amp; Fallback)</label>
        <div class="priority-list" id="reviewerPriorityList" role="list" aria-label="Reviewer priority order"></div>
      </div>

      <div class="form-group">
        <label for="selSolModel">Codex Fallback Reviewer Model (Sol)</label>
        <select id="selSolModel"></select>
      </div>
    </div>

    <div class="form-group">
      <label for="selAstraModel">1. Astra — Main Conversation & Planner (Codex)</label>
      <select id="selAstraModel"></select>
    </div>

    <div class="form-group">
      <label for="selAstraEffort">Astra Planning Effort</label>
      <select id="selAstraEffort">
        <option value="low">low</option>
        <option value="medium">medium</option>
        <option value="high">high</option>
      </select>
    </div>

    <div class="form-group">
      <label for="selAstraThrottleMode">Astra Shared-Reserve Behavior</label>
      <select id="selAstraThrottleMode">
        <option value="alternate_model">Switch to alternate Codex planner (default: GPT-6.2-Sol High)</option>
        <option value="lower_effort">Lower primary Astra effort to low</option>
      </select>
    </div>

    <div class="form-group">
      <label for="selAstraThrottleModel">Throttle Planner Model (Codex)</label>
      <select id="selAstraThrottleModel"></select>
    </div>

    <div class="form-group">
      <label for="selAstraThrottleEffort">Throttle Planner Effort</label>
      <select id="selAstraThrottleEffort">
        <option value="low">low</option>
        <option value="medium">medium</option>
        <option value="high">high</option>
      </select>
      <span style="font-size:11px; color:var(--muted); line-height:1.4;" id="astraThrottleHelp">
        Astra, the throttle planner, and Sol reviewer share the same Codex quota pool. Triggers at or below your configured 5h/weekly reserve thresholds while Codex is usable, and restores primary Astra once both windows recover.
      </span>
      <span style="font-size:11px; color:var(--muted); line-height:1.4;" id="astraThrottleStatus"></span>
    </div>

    <div class="form-group">
      <label for="selHeliumModel">2. Helium — Native Developer Harness (Antigravity)</label>
      <select id="selHeliumModel"></select>
    </div>

    <div class="form-group" style="flex-direction:row; align-items:center; gap:8px;">
      <input type="checkbox" id="chkSkipPerms" />
      <label for="chkSkipPerms" style="margin:0; font-weight:normal;">Auto-approve Helium workspace edits & tests</label>
    </div>

    <div class="section-title">Local Voice Dictation (Whisper)</div>
    <div class="form-group">
      <label for="selVoiceLanguage">Dictation Language</label>
      <select id="selVoiceLanguage">
        <option value="auto">Auto-detect (multilingual)</option>
        <option value="en">English (en)</option>
        <option value="de">German (de)</option>
      </select>
    </div>
    <div class="form-group">
      <label for="selVoiceModel">Local Whisper Model (CPU int8)</label>
      <select id="selVoiceModel">
        <option value="tiny">tiny (fastest, ~530 MB on disk)</option>
        <option value="base">base (recommended, ~600 MB on disk)</option>
        <option value="small">small (higher accuracy, ~940 MB on disk)</option>
      </select>
      <span style="font-size:11px; color:var(--muted);">
        Runs fully offline inside an isolated environment in extension storage. No API key or cloud upload.
      </span>
    </div>

    <button class="btn" id="openMonitorBtn3" style="margin-top:4px;">Open Full Usage & Bottleneck Monitor</button>
  </div>

  <!-- TAB 4: AGENT PROMPTS & MEMORY -->
  <div class="view-pane" id="pane-prompts">
    <strong style="margin-bottom:6px;">Agent System Prompts</strong>
    <div style="font-size:11px;color:var(--muted);margin-bottom:10px;line-height:1.45;">
      <strong>Astra</strong> and <strong>Helium</strong> each have their own prompt file, and <strong>Reviewer</strong> (<code>reviewer.md</code>) is shared by Sonnet, Neon, and Sol across reviews, revisions, fallback, and read-only follow-ups.
      Edit a file and save (Ctrl+S); it applies from the next run.
      <strong>Astra</strong> only picks up changes when a new session starts.
      The JSON output format (plan / verdict fields) is enforced separately, so editing the text can't break the handoff.
    </div>
    <div id="promptList" style="display:flex;flex-direction:column;gap:6px;"></div>

    <div class="section-title" style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
      <span>Shared Project Memory</span>
      <button class="btn btn-secondary" id="btnClearMemory" style="padding:2px 8px;font-size:10.5px;">Clear</button>
    </div>
    <div id="projectMemoryScope" style="font-size:11px;color:var(--muted);margin-bottom:6px;line-height:1.4;">
      Confirmed durable requirements, decisions, conventions, and verification commands for the current workspace root. Preserved across New Chat.
    </div>
    <div id="projectMemoryFeedback" style="font-size:11px;margin-bottom:6px;display:none;"></div>
    <div id="memoryProposalsBox" style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px;"></div>
    <div id="projectMemoryList" style="display:flex;flex-direction:column;gap:6px;margin-bottom:8px;"></div>
    <div style="display:flex;gap:4px;align-items:stretch;margin-bottom:10px;">
      <select id="selMemoryCategory" aria-label="Memory category" style="width:112px;flex:0 0 auto;font-size:11px;">
        <option value="requirement">Requirement</option>
        <option value="decision">Decision</option>
        <option value="convention">Convention</option>
        <option value="verification_command">Verification</option>
      </select>
      <input type="text" id="inputMemoryText" aria-label="New project memory entry" placeholder="Add durable note for this workspace..." style="flex:1 1 auto;font-size:11px;" />
      <button class="btn" id="btnAddMemory" style="padding:3px 9px;font-size:11px;flex:0 0 auto;">Add</button>
    </div>

    <div class="section-title">Current Memory &amp; Task State</div>
    <div id="memoryBox" style="font-size:11.5px;line-height:1.55;"></div>
  </div>

  ${markdownScriptTag}
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    let latestState = null;
    let latestTelemetry = null;
    let selectedTarget = 'helium';
    let latestVoiceState = null;
    let voiceDraftAnchor = null;
    let voiceSetupPanelDismissed = false;
    let voiceUnavailablePanelOpen = false;
    let voiceNoticeTimer = null;

    // Image attachment limits (mirrored & independently re-validated in the extension host)
    const MAX_IMAGES_PER_MESSAGE = 4;
    const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
    const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
    const MAX_IMAGE_DIMENSION = 4096;
    const MAX_IMAGE_PIXELS = 4096 * 4096;
    const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
    const IMAGE_EXT_RE = /\\.(jpe?g|png|gif|webp|bmp|svg|heic|heif|avif|tiff?)$/i;
    const draftsBySession = new Map();
    const pendingSendBySession = new Map();
    let activeDraftSessionId = null;
    let sendRequestSeq = 0;
    let attachIdSeq = 0;

    // Per-session disclosure state keyed by sessionId -> Map<entryKey+kind, boolean>
    const disclosureStateBySession = new Map();
    let lastRenderedSessionId = null;
    let lastRenderedEntrySignatures = new Map();
    let isHydratingDisclosures = false;
    const BOTTOM_FOLLOW_THRESHOLD_PX = 24;

    const COPY_FEEDBACK_RESET_MS = 1800;
    const pendingCopyRequests = new Map();
    const copyResetTimers = new Map();
    const pendingCodeActionRequests = new Map();
    const codeActionResetTimers = new Map();
    let copyRequestSeq = 0;
    let codeActionSeq = 0;

    function makeCopyKey(sessionId, itemId) {
      return JSON.stringify([String(sessionId || ''), String(itemId || '')]);
    }

    function makeCodeActionKey(sessionId, itemId, blockIndex, action) {
      return JSON.stringify([String(sessionId || ''), String(itemId || ''), Number(blockIndex), String(action || '')]);
    }

    function clearCopyTimer(sessionId, itemId) {
      const key = makeCopyKey(sessionId, itemId);
      const timer = copyResetTimers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        copyResetTimers.delete(key);
      }
    }

    function clearCodeActionTimer(sessionId, itemId, blockIndex, action) {
      const key = makeCodeActionKey(sessionId, itemId, blockIndex, action);
      const timer = codeActionResetTimers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        codeActionResetTimers.delete(key);
      }
    }

    function clearAllCopyTracking() {
      copyResetTimers.forEach((timer) => clearTimeout(timer));
      copyResetTimers.clear();
      pendingCopyRequests.clear();
      codeActionResetTimers.forEach((timer) => clearTimeout(timer));
      codeActionResetTimers.clear();
      pendingCodeActionRequests.clear();
    }

    function announceCopyStatus(text) {
      const live = document.getElementById('copyLiveRegion');
      if (live) live.textContent = text;
    }

    function canCopyTimelineEntry(item, entryId) {
      return Boolean(
        entryId &&
        item &&
        typeof item.markdown === 'string' &&
        item.markdown.trim().length > 0
      );
    }

    function buildCopyButtonHtml(sessionId, entryId, accessibleLabel, extraClass) {
      const defaultTitle = 'Copy original Markdown';
      const defaultAria = 'Copy ' + accessibleLabel + ' Markdown';
      const cls = 'copy-msg-btn' + (extraClass ? ' ' + extraClass : '');
      return '<button type="button" class="' + cls + '"' +
        ' data-session-id="' + escapeHtml(sessionId) + '"' +
        ' data-entry-id="' + escapeHtml(entryId) + '"' +
        ' data-copy-state="idle"' +
        ' data-default-title="' + escapeHtml(defaultTitle) + '"' +
        ' data-default-aria-label="' + escapeHtml(defaultAria) + '"' +
        ' title="' + escapeHtml(defaultTitle) + '"' +
        ' aria-label="' + escapeHtml(defaultAria) + '">Copy</button>';
    }

    function findLiveCopyButton(sessionId, itemId) {
      const tl = document.getElementById('timeline');
      if (!tl || !tl.querySelectorAll) return null;
      const buttons = tl.querySelectorAll('.copy-msg-btn');
      for (let i = 0; i < buttons.length; i++) {
        const b = buttons[i];
        if (
          b.getAttribute('data-session-id') === sessionId &&
          b.getAttribute('data-entry-id') === itemId
        ) {
          return b;
        }
      }
      return null;
    }

    function setCopyButtonIdle(btn) {
      btn.textContent = 'Copy';
      btn.disabled = false;
      btn.setAttribute('data-copy-state', 'idle');
      btn.classList.remove('copied');
      btn.classList.remove('copy-error');
      const defaultTitle = btn.getAttribute('data-default-title') || 'Copy original Markdown';
      const defaultAria = btn.getAttribute('data-default-aria-label') || 'Copy message Markdown';
      btn.title = defaultTitle;
      btn.setAttribute('title', defaultTitle);
      btn.setAttribute('aria-label', defaultAria);
    }

    function clearCopyErrorNote(entryEl) {
      if (!entryEl || !entryEl.querySelector) return;
      const existing = entryEl.querySelector('.copy-error-note');
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }

    function showCopyErrorNote(entryEl, message) {
      if (!entryEl) return;
      let note = entryEl.querySelector ? entryEl.querySelector('.copy-error-note') : null;
      if (!note) {
        note = document.createElement('div');
        note.setAttribute('class', 'copy-error-note');
        note.setAttribute('role', 'alert');
        const mdBody = entryEl.querySelector ? entryEl.querySelector('.md-body') : null;
        if (mdBody && mdBody.parentNode === entryEl) {
          entryEl.insertBefore(note, mdBody);
        } else {
          entryEl.appendChild(note);
        }
      }
      note.textContent = 'Copy failed: ' + message;
    }

    function handleCopyTimelineMessageResult(msg) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const itemId = typeof msg.itemId === 'string' ? msg.itemId : '';
      if (!requestId) return;

      const pending = pendingCopyRequests.get(requestId);
      if (!pending) return;

      if (pending.sessionId !== sessionId || pending.itemId !== itemId) return;
      pendingCopyRequests.delete(requestId);
      if (lastRenderedSessionId !== sessionId) return;

      const liveBtn = findLiveCopyButton(sessionId, itemId);
      if (!liveBtn || liveBtn !== pending.buttonEl) return;

      clearCopyTimer(sessionId, itemId);

      if (msg.ok === true) {
        clearCopyErrorNote(pending.entryEl);
        liveBtn.textContent = 'Copied';
        liveBtn.disabled = false;
        liveBtn.setAttribute('data-copy-state', 'copied');
        liveBtn.classList.remove('copy-error');
        liveBtn.classList.add('copied');
        const copiedTitle = 'Copied original Markdown';
        const copiedAria = 'Copied message Markdown';
        liveBtn.title = copiedTitle;
        liveBtn.setAttribute('title', copiedTitle);
        liveBtn.setAttribute('aria-label', copiedAria);
        announceCopyStatus('Copied message Markdown.');

        const timer = setTimeout(() => {
          copyResetTimers.delete(makeCopyKey(sessionId, itemId));
          if (lastRenderedSessionId !== sessionId) return;
          const currentBtn = findLiveCopyButton(sessionId, itemId);
          if (
            currentBtn &&
            currentBtn === liveBtn &&
            currentBtn.getAttribute('data-copy-state') === 'copied'
          ) {
            setCopyButtonIdle(currentBtn);
          }
        }, COPY_FEEDBACK_RESET_MS);
        copyResetTimers.set(makeCopyKey(sessionId, itemId), timer);
        return;
      }

      const errText =
        typeof msg.error === 'string' && msg.error.trim().length > 0
          ? msg.error.trim()
          : 'Unable to access clipboard.';
      liveBtn.textContent = 'Retry';
      liveBtn.disabled = false;
      liveBtn.setAttribute('data-copy-state', 'error');
      liveBtn.classList.remove('copied');
      liveBtn.classList.add('copy-error');
      const errTitle = errText + ' — click to retry';
      const errAria = 'Copy failed: ' + errText + '. Click to retry.';
      liveBtn.title = errTitle;
      liveBtn.setAttribute('title', errTitle);
      liveBtn.setAttribute('aria-label', errAria);
      showCopyErrorNote(pending.entryEl, errText);
      announceCopyStatus('Copy failed: ' + errText + ' Click Retry to try again.');
    }

    function findLiveCodeActionButton(sessionId, itemId, blockIndex, action) {
      const tl = document.getElementById('timeline');
      if (!tl || !tl.querySelectorAll) return null;
      const buttons = tl.querySelectorAll('.code-action-btn');
      const idxStr = String(blockIndex);
      for (let i = 0; i < buttons.length; i++) {
        const b = buttons[i];
        if (
          b.getAttribute('data-session-id') === sessionId &&
          b.getAttribute('data-entry-id') === itemId &&
          b.getAttribute('data-block-index') === idxStr &&
          b.getAttribute('data-action') === action
        ) {
          return b;
        }
      }
      return null;
    }

    function setCodeActionButtonIdle(btn) {
      const defaultLabel = btn.getAttribute('data-default-label') || 'Copy';
      const defaultTitle = btn.getAttribute('data-default-title') || defaultLabel;
      const defaultAria = btn.getAttribute('data-default-aria-label') || defaultTitle;
      btn.textContent = defaultLabel;
      btn.disabled = false;
      btn.setAttribute('data-action-state', 'idle');
      btn.classList.remove('ok');
      btn.classList.remove('error');
      btn.title = defaultTitle;
      btn.setAttribute('title', defaultTitle);
      btn.setAttribute('aria-label', defaultAria);
    }

    function clearCodeActionNote(wrapEl) {
      if (!wrapEl || !wrapEl.querySelector) return;
      const existing = wrapEl.querySelector('.code-action-note');
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
    }

    function showCodeActionNote(wrapEl, message) {
      if (!wrapEl) return;
      let note = wrapEl.querySelector ? wrapEl.querySelector('.code-action-note') : null;
      if (!note) {
        note = document.createElement('div');
        note.setAttribute('class', 'code-action-note');
        note.setAttribute('role', 'alert');
        wrapEl.appendChild(note);
      }
      note.textContent = message;
    }

    function openCodeStagingPreview(wrapEl, stagedText, sessionId, itemId, blockIndex) {
      if (!wrapEl) return;
      const existing = wrapEl.querySelector ? wrapEl.querySelector('.code-stage-box') : null;
      if (existing && existing.parentNode) {
        existing.parentNode.removeChild(existing);
      }
      const box = document.createElement('div');
      box.setAttribute('class', 'code-stage-box');

      const notice = document.createElement('div');
      notice.setAttribute('class', 'code-stage-notice');
      notice.textContent = 'Multiline snippet staged locally so embedded newlines cannot auto-submit in a terminal. Edit or copy it manually (Ctrl+C / Cmd+C).';

      const ta = document.createElement('textarea');
      ta.setAttribute('class', 'code-stage-textarea');
      ta.setAttribute('aria-label', 'Staged multiline command preview');
      ta.value = String(stagedText || '');

      const actions = document.createElement('div');
      actions.setAttribute('class', 'code-stage-actions');

      const copyOrigBtn = document.createElement('button');
      copyOrigBtn.setAttribute('type', 'button');
      copyOrigBtn.setAttribute('class', 'code-action-btn');
      copyOrigBtn.textContent = 'Copy original';
      copyOrigBtn.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        const copyBtn = findLiveCodeActionButton(sessionId, itemId, blockIndex, 'copy');
        if (copyBtn) copyBtn.click();
      });

      const closeBtn = document.createElement('button');
      closeBtn.setAttribute('type', 'button');
      closeBtn.setAttribute('class', 'code-action-btn');
      closeBtn.textContent = 'Close';
      closeBtn.addEventListener('click', (e) => {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        if (box.parentNode) box.parentNode.removeChild(box);
      });

      actions.appendChild(copyOrigBtn);
      actions.appendChild(closeBtn);
      box.appendChild(notice);
      box.appendChild(ta);
      box.appendChild(actions);
      wrapEl.appendChild(box);
      announceCopyStatus('Multiline snippet staged in editable preview.');
    }

    function handleCodeBlockActionResult(msg) {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
      const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const itemId = typeof msg.itemId === 'string' ? msg.itemId : '';
      const action = typeof msg.action === 'string' ? msg.action : '';
      const blockIndex = typeof msg.blockIndex === 'number' ? msg.blockIndex : -1;
      if (!requestId) return;

      const pending = pendingCodeActionRequests.get(requestId);
      if (!pending) return;
      if (
        pending.sessionId !== sessionId ||
        pending.itemId !== itemId ||
        pending.blockIndex !== blockIndex ||
        pending.action !== action
      ) {
        return;
      }
      pendingCodeActionRequests.delete(requestId);
      if (lastRenderedSessionId !== sessionId) return;

      const liveBtn = findLiveCodeActionButton(sessionId, itemId, blockIndex, action);
      if (!liveBtn || liveBtn !== pending.buttonEl) return;

      clearCodeActionTimer(sessionId, itemId, blockIndex, action);

      if (msg.ok === true) {
        clearCodeActionNote(pending.wrapEl);
        if (msg.status === 'staged') {
          setCodeActionButtonIdle(liveBtn);
          openCodeStagingPreview(pending.wrapEl, msg.stagedText || '', sessionId, itemId, blockIndex);
          return;
        }
        if (msg.status === 'cancelled') {
          setCodeActionButtonIdle(liveBtn);
          announceCopyStatus('Command execution cancelled.');
          return;
        }
        const okLabel = action === 'copy' ? 'Copied' : action === 'paste' ? 'Pasted' : 'Ran';
        const okMsg =
          action === 'copy'
            ? 'Copied code block.'
            : action === 'paste'
              ? 'Pasted command into terminal without running.'
              : 'Sent command to compatible terminal.';
        liveBtn.textContent = okLabel;
        liveBtn.disabled = false;
        liveBtn.setAttribute('data-action-state', 'ok');
        liveBtn.classList.remove('error');
        liveBtn.classList.add('ok');
        announceCopyStatus(okMsg);

        const timerKey = makeCodeActionKey(sessionId, itemId, blockIndex, action);
        const timer = setTimeout(() => {
          codeActionResetTimers.delete(timerKey);
          if (lastRenderedSessionId !== sessionId) return;
          const currentBtn = findLiveCodeActionButton(sessionId, itemId, blockIndex, action);
          if (currentBtn && currentBtn === liveBtn && currentBtn.getAttribute('data-action-state') === 'ok') {
            setCodeActionButtonIdle(currentBtn);
          }
        }, COPY_FEEDBACK_RESET_MS);
        codeActionResetTimers.set(timerKey, timer);
        return;
      }

      const errText =
        typeof msg.error === 'string' && msg.error.trim().length > 0
          ? msg.error.trim()
          : 'Action failed.';
      liveBtn.textContent = 'Retry';
      liveBtn.disabled = false;
      liveBtn.setAttribute('data-action-state', 'error');
      liveBtn.classList.remove('ok');
      liveBtn.classList.add('error');
      liveBtn.title = errText + ' — click to retry';
      liveBtn.setAttribute('title', errText + ' — click to retry');
      showCodeActionNote(pending.wrapEl, errText);
      announceCopyStatus(errText);
    }

    function makeDisclosureKey(sessionId, entryId, kind) {
      return JSON.stringify([String(sessionId || ''), String(entryId || ''), String(kind || '')]);
    }

    function getSessionDisclosureMap(sessionId) {
      const sid = String(sessionId || '');
      let map = disclosureStateBySession.get(sid);
      if (!map) {
        map = new Map();
        disclosureStateBySession.set(sid, map);
      }
      return map;
    }

    function getDisclosureOpen(sessionId, entryId, kind, defaultOpen = false) {
      if (!entryId) return defaultOpen;
      const map = disclosureStateBySession.get(String(sessionId || ''));
      if (!map) return defaultOpen;
      const key = makeDisclosureKey(sessionId, entryId, kind);
      return map.has(key) ? Boolean(map.get(key)) : defaultOpen;
    }

    function setDisclosureOpen(sessionId, entryId, kind, isOpen) {
      if (!entryId) return;
      const map = getSessionDisclosureMap(sessionId);
      const key = makeDisclosureKey(sessionId, entryId, kind);
      map.set(key, Boolean(isOpen));
    }

    function getTimelineEntryKey(item, index) {
      if (item && item.id !== undefined && item.id !== null && String(item.id) !== '') {
        return String(item.id);
      }
      return 'idx:' + String(index);
    }

    function computeTimelineEntrySignature(item) {
      return JSON.stringify([
        item.role || '',
        item.kind || '',
        item.title || '',
        item.model || '',
        item.reviewerLabel || '',
        item.routingReason || '',
        item.effort || '',
        item.planningEffort || '',
        item.markdown || '',
        item.docsUpdated || null,
        item.optionalNotes || null,
        Boolean(item.reviewSkipped),
        item.reviewSkipSource || '',
        item.reviewSkipReason || '',
        Array.isArray(item.attachments) ? item.attachments : null,
      ]);
    }

    function buildTimelineEntryHtml(item, sessionId, entryKey) {
      const sidAttr = escapeHtml(sessionId);
      const eidAttr = escapeHtml(entryKey);
      const rawEntryId =
        item && item.id !== undefined && item.id !== null && String(item.id) !== ''
          ? String(item.id)
          : '';
      const showCopyBtn = canCopyTimelineEntry(item, rawEntryId);

      if (item.kind === 'plan_handoff' || item.kind === 'helium_report') {
        const planEffortTag = item.planningEffort ? ' [' + escapeHtml(item.planningEffort) + ']' : '';
        const badge = item.role === 'astra'
          ? 'Astra Plan -> Helium (' + escapeHtml(item.model || 'astra') + planEffortTag + ' • ' + (item.reviewSkipped ? 'review off' : 'review effort: ' + escapeHtml(item.effort || 'medium')) + ')'
          : escapeHtml(item.title || 'Helium Execution');
        const stepCopyLabel = item.role === 'astra'
          ? 'Astra plan'
          : String(item.title || 'Helium execution pass');
        const stepOpen = getDisclosureOpen(sessionId, entryKey, 'step', false) ? ' open' : '';
        const mdOpts = {
          codeBlockActions: true,
          fileLinks: true,
          sessionId,
          entryId: rawEntryId,
        };
        let stepRoutingHtml = '';
        if (item.routingReason) {
          const routingOpen = getDisclosureOpen(sessionId, entryKey, 'routing', false) ? ' open' : '';
          stepRoutingHtml = '<details' + routingOpen +
            ' data-session-id="' + sidAttr + '"' +
            ' data-entry-id="' + eidAttr + '"' +
            ' data-disclosure-kind="routing"' +
            ' style="margin-top:6px;font-size:10.5px;color:var(--muted);"><summary>Usage routing reason</summary><div style="margin-top:3px;">' + escapeHtml(item.routingReason) + '</div></details>';
        }
        const detailsHtml = '<details class="compact-step"' + stepOpen +
          (showCopyBtn ? '' : ' data-timeline-key="' + eidAttr + '"') +
          ' data-session-id="' + sidAttr + '"' +
          ' data-entry-id="' + eidAttr + '"' +
          ' data-disclosure-kind="step">' +
          '<summary' + (showCopyBtn ? ' class="has-copy-btn"' : '') + '>' + badge + '</summary>' +
          '<div class="md-body" style="margin-top:6px;">' + renderMarkdown(item.markdown, mdOpts) + '</div>' +
          stepRoutingHtml +
          '</details>';
        if (!showCopyBtn) return detailsHtml;
        return '<div class="compact-step-wrap" data-timeline-key="' + eidAttr + '">' +
          detailsHtml +
          buildCopyButtonHtml(sessionId, rawEntryId, stepCopyLabel, 'compact-step-copy-btn') +
          '</div>';
      }

      const cls = item.role === 'user'
        ? 'msg-card msg-user'
        : item.kind === 'sol_approved'
          ? 'msg-card msg-sol-approved'
          : item.kind === 'sol_rejected'
            ? 'msg-card msg-sol-rejected'
            : item.kind === 'helium_final'
              ? 'msg-card msg-helium-final'
              : 'msg-card';

      const who = item.reviewerLabel || item.model || item.role.toUpperCase();
      const skipSourceLabel = item.reviewSkipSource === 'setting' ? 'setting disabled' : 'Astra decision';
      const roleLabel = item.kind === 'sol_approved'
        ? 'Verified by ' + who
        : item.kind === 'sol_rejected'
          ? 'Flagged by ' + who
          : item.kind === 'helium_final'
            ? 'HELIUM' + (item.model ? ' (' + item.model + ')' : '') + ' • Review skipped (' + (item.reviewSkipSource === 'setting' ? 'setting' : 'Astra') + ')'
            : item.role.toUpperCase() + (item.model && item.role !== 'user' && item.role !== 'system' ? ' (' + item.model + ')' : '');

      const metaRight = item.effort ? 'effort: ' + item.effort : '';
      const headerRight = (metaRight || showCopyBtn)
        ? '<div class="msg-header-actions">' +
          (metaRight ? '<span>' + escapeHtml(metaRight) + '</span>' : '') +
          (showCopyBtn ? buildCopyButtonHtml(sessionId, rawEntryId, roleLabel, '') : '') +
          '</div>'
        : '';

      let footerHtml = '';
      if (item.kind === 'helium_final' && item.reviewSkipped) {
        footerHtml += '<div style="margin-top:7px;padding-top:5px;border-top:1px solid var(--border);font-size:10.5px;color:var(--muted);">' +
          '<strong>No independent review</strong> (' + escapeHtml(skipSourceLabel) + ')' +
          (item.reviewSkipReason ? ': ' + escapeHtml(item.reviewSkipReason) : '') +
          '</div>';
      }
      const inlineOpts = { fileLinks: true, sessionId, entryId: rawEntryId };
      if (item.docsUpdated && item.docsUpdated.length > 0) {
        footerHtml += '<div style="margin-top:8px;padding-top:6px;border-top:1px solid var(--border);font-size:11px;">' +
          '<div style="font-weight:700;color:var(--muted);margin-bottom:4px;">Docs Updated (' + item.docsUpdated.length + ')</div>' +
          item.docsUpdated.map((d) =>
            '<div style="margin-bottom:3px;display:flex;justify-content:space-between;gap:6px;align-items:baseline;">' +
              '<span><button class="link-btn doc-jump-btn" data-file="' + escapeHtml(d.file) + '">' + escapeHtml(d.file) + '</button> — ' + renderInlineMarkdown(d.summary, inlineOpts) + '</span>' +
              '<span class="pill">' + (d.location_source === 'agents_md' ? 'per AGENTS.md' : 'inferred') + '</span>' +
            '</div>'
          ).join('') +
          '</div>';
      }
      if (item.routingReason) {
        const routingOpen = getDisclosureOpen(sessionId, entryKey, 'routing', false) ? ' open' : '';
        footerHtml += '<details' + routingOpen +
          ' data-session-id="' + sidAttr + '"' +
          ' data-entry-id="' + eidAttr + '"' +
          ' data-disclosure-kind="routing"' +
          ' style="margin-top:6px;font-size:10.5px;color:var(--muted);"><summary>Usage routing reason</summary><div style="margin-top:3px;">' + escapeHtml(item.routingReason) + '</div></details>';
      }
      if (item.optionalNotes && item.optionalNotes.length > 0) {
        const notesOpen = getDisclosureOpen(sessionId, entryKey, 'notes', false) ? ' open' : '';
        footerHtml += '<details' + notesOpen +
          ' data-session-id="' + sidAttr + '"' +
          ' data-entry-id="' + eidAttr + '"' +
          ' data-disclosure-kind="notes"' +
          ' style="margin-top:5px;font-size:11px;color:var(--muted);"><summary>' +
          item.optionalNotes.length + ' optional non-blocking note(s)</summary><ul style="margin:4px 0 0 16px;padding:0;">' +
          item.optionalNotes.map((n) => '<li>' + renderInlineMarkdown(n, inlineOpts) + '</li>').join('') +
          '</ul></details>';
      }

      const mdOpts = {
        codeBlockActions: true,
        fileLinks: true,
        sessionId,
        entryId: rawEntryId,
      };
      const hasMarkdownText = typeof item.markdown === 'string' && item.markdown.length > 0;
      const attachmentsHtml = Array.isArray(item.attachments) && item.attachments.length > 0
        ? '<div class="msg-attachments" aria-label="Sent image attachments">' +
          item.attachments.map((att) => {
            const fmt = att.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG';
            const meta = fmt + ' • ' + Number(att.width || 0) + '×' + Number(att.height || 0) + ' • ' + formatClientByteSize(Number(att.byteLength || 0));
            return '<span class="msg-attachment-chip" title="' + escapeHtml(meta) + '">' +
              '<span>📎 ' + escapeHtml(att.name || 'image') + '</span>' +
              '<span class="msg-attachment-meta">' + escapeHtml(meta) + '</span>' +
              '</span>';
          }).join('') +
          '</div>'
        : '';
      return '<div class="' + cls + '" data-timeline-key="' + eidAttr + '">' +
        '<div class="msg-header"><span class="role-badge role-' + escapeHtml(item.role) + '">' + escapeHtml(roleLabel) + '</span>' +
        headerRight + '</div>' +
        (hasMarkdownText ? '<div class="md-body">' + renderMarkdown(item.markdown, mdOpts) + '</div>' : '') +
        attachmentsHtml +
        footerHtml +
        '</div>';
    }

    function wireTimelineEntryInteractions(entryEl, sessionId, entryKey) {
      if (!entryEl) return;
      entryEl.querySelectorAll('.copy-msg-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (btn.disabled || btn.getAttribute('data-copy-state') === 'pending') return;

          const sid = btn.getAttribute('data-session-id') || sessionId;
          const itemId = btn.getAttribute('data-entry-id') || '';
          if (!sid || !itemId) return;
          if (lastRenderedSessionId !== sid) return;

          clearCopyTimer(sid, itemId);
          clearCopyErrorNote(entryEl);

          const requestId = 'copy-' + (++copyRequestSeq) + '-' + Date.now();
          pendingCopyRequests.set(requestId, {
            sessionId: sid,
            itemId,
            buttonEl: btn,
            entryEl,
          });

          btn.textContent = 'Copying…';
          btn.disabled = true;
          btn.setAttribute('data-copy-state', 'pending');
          btn.classList.remove('copied');
          btn.classList.remove('copy-error');
          const pendingTitle = 'Copying original Markdown…';
          btn.title = pendingTitle;
          btn.setAttribute('title', pendingTitle);
          btn.setAttribute('aria-label', 'Copying message Markdown');

          vscode.postMessage({
            type: 'copyTimelineMessage',
            requestId,
            sessionId: sid,
            itemId,
          });
        });
      });

      entryEl.querySelectorAll('.code-action-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          if (btn.disabled || btn.getAttribute('data-action-state') === 'pending') return;

          const action = btn.getAttribute('data-action');
          if (action !== 'copy' && action !== 'paste' && action !== 'run') return;

          const sid = btn.getAttribute('data-session-id') || sessionId;
          const itemId = btn.getAttribute('data-entry-id') || '';
          const blockIndexRaw = btn.getAttribute('data-block-index');
          const blockIndex = blockIndexRaw !== null ? Number(blockIndexRaw) : -1;
          if (!sid || !itemId || !Number.isInteger(blockIndex) || blockIndex < 0) return;
          if (lastRenderedSessionId !== sid) return;

          let wrapEl = null;
          const wraps = entryEl.querySelectorAll ? entryEl.querySelectorAll('.md-code-wrap') : [];
          for (let i = 0; i < wraps.length; i++) {
            if (wraps[i].getAttribute('data-block-index') === String(blockIndex)) {
              wrapEl = wraps[i];
              break;
            }
          }

          clearCodeActionTimer(sid, itemId, blockIndex, action);
          clearCodeActionNote(wrapEl);

          const requestId = 'code-' + (++codeActionSeq) + '-' + Date.now();
          pendingCodeActionRequests.set(requestId, {
            sessionId: sid,
            itemId,
            blockIndex,
            action,
            buttonEl: btn,
            wrapEl,
          });

          const pendingLabel = action === 'copy' ? 'Copying…' : action === 'paste' ? 'Pasting…' : 'Running…';
          btn.textContent = pendingLabel;
          btn.disabled = true;
          btn.setAttribute('data-action-state', 'pending');
          btn.classList.remove('ok');
          btn.classList.remove('error');

          const msgType = action === 'copy' ? 'copyCodeBlock' : action === 'paste' ? 'pasteCodeBlock' : 'runCodeBlock';
          vscode.postMessage({
            type: msgType,
            requestId,
            sessionId: sid,
            itemId,
            blockIndex,
          });
        });
      });

      entryEl.querySelectorAll('.md-file-ref').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          const ref = btn.getAttribute('data-file-ref');
          if (!ref) return;
          const lineAttr = btn.getAttribute('data-file-line');
          const colAttr = btn.getAttribute('data-file-col');
          const sid = btn.getAttribute('data-session-id') || sessionId;
          const msg = {
            type: 'openFileRef',
            ref,
            sessionId: sid,
          };
          if (lineAttr !== null && lineAttr !== '') {
            const lineNum = Number(lineAttr);
            if (Number.isFinite(lineNum) && lineNum >= 1) msg.line = Math.floor(lineNum);
          }
          if (colAttr !== null && colAttr !== '') {
            const colNum = Number(colAttr);
            if (Number.isFinite(colNum) && colNum >= 1) msg.col = Math.floor(colNum);
          }
          vscode.postMessage(msg);
        });
      });

      entryEl.querySelectorAll('.doc-jump-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          vscode.postMessage({
            type: 'openFileLine',
            file: btn.getAttribute('data-file'),
            line: 1,
          });
        });
      });

      const detailsEls = [];
      if (typeof entryEl.matches === 'function' && entryEl.matches('details[data-disclosure-kind]')) {
        detailsEls.push(entryEl);
      } else if (entryEl.tagName === 'DETAILS' && entryEl.getAttribute('data-disclosure-kind')) {
        detailsEls.push(entryEl);
      }
      entryEl.querySelectorAll('details[data-entry-id][data-disclosure-kind]').forEach((d) => {
        if (!detailsEls.includes(d)) detailsEls.push(d);
      });

      isHydratingDisclosures = true;
      try {
        detailsEls.forEach((d) => {
          const kind = d.getAttribute('data-disclosure-kind');
          const eid = d.getAttribute('data-entry-id') || entryKey;
          d.open = getDisclosureOpen(sessionId, eid, kind, false);
          d.addEventListener('toggle', () => {
            if (isHydratingDisclosures) return;
            setDisclosureOpen(
              d.getAttribute('data-session-id') || sessionId,
              d.getAttribute('data-entry-id') || eid,
              kind,
              Boolean(d.open)
            );
          });
        });
      } finally {
        isHydratingDisclosures = false;
      }
    }

    function createTimelineEntryElement(item, sessionId, entryKey) {
      const container = document.createElement('div');
      container.innerHTML = buildTimelineEntryHtml(item, sessionId, entryKey);
      const el = container.firstElementChild;
      if (!el) return null;
      el.setAttribute('data-timeline-key', entryKey);
      wireTimelineEntryInteractions(el, sessionId, entryKey);
      return el;
    }

    function renderTimeline(orchestrator) {
      const tl = document.getElementById('timeline');
      const scrollEl = document.getElementById('pane-chat') || tl;
      const sessionId = String(orchestrator.sessionId || '');
      const entries = Array.isArray(orchestrator.timeline) ? orchestrator.timeline : [];

      const isFirstRender = lastRenderedSessionId === null;
      const sessionChanged = !isFirstRender && lastRenderedSessionId !== sessionId;

      // Capture current .open state from live DOM nodes for this session before any updates
      if (!isFirstRender && !sessionChanged) {
        tl.querySelectorAll('details[data-entry-id][data-disclosure-kind]').forEach((d) => {
          const sid = d.getAttribute('data-session-id');
          const eid = d.getAttribute('data-entry-id');
          const kind = d.getAttribute('data-disclosure-kind');
          if (sid === sessionId && eid && kind) {
            setDisclosureOpen(sid, eid, kind, Boolean(d.open));
          }
        });
      }

      const distanceFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
      const shouldAutoFollow =
        isFirstRender || sessionChanged || distanceFromBottom <= BOTTOM_FOLLOW_THRESHOLD_PX;

      if (entries.length === 0) {
        if (sessionChanged) clearAllCopyTracking();
        const hasEmptyOnly =
          tl.children &&
          tl.children.length === 1 &&
          tl.firstElementChild &&
          tl.firstElementChild.classList &&
          tl.firstElementChild.classList.contains('empty-state');
        if (!hasEmptyOnly || sessionChanged) {
          tl.innerHTML = '<div class="empty-state"><strong>AgentBridge Ready</strong><br/>Talk to <strong>Astra</strong> normally. Coding runs in <strong>Helium</strong>, and verification auto-routes across <strong>Sonnet -> Neon -> Sol</strong> to conserve shared Codex usage.</div>';
          lastRenderedEntrySignatures = new Map();
        }
        lastRenderedSessionId = sessionId;
        return;
      }

      // If switching sessions, discard prior session DOM & signatures so expansion state cannot leak
      if (sessionChanged) {
        clearAllCopyTracking();
        tl.innerHTML = '';
        lastRenderedEntrySignatures = new Map();
      } else {
        // Remove empty-state placeholder if transitioning from empty -> populated
        const existingEmpty = tl.querySelector ? tl.querySelector('.empty-state') : null;
        if (existingEmpty && existingEmpty.parentNode === tl) {
          tl.removeChild(existingEmpty);
        }
      }

      const existingNodesByKey = new Map();
      Array.from(tl.children || []).forEach((child) => {
        const k = child.getAttribute && child.getAttribute('data-timeline-key');
        if (k) existingNodesByKey.set(k, child);
      });

      const nextSignatures = new Map();
      const desiredNodes = [];
      let domChanged = sessionChanged;

      for (let i = 0; i < entries.length; i++) {
        const item = entries[i];
        const key = getTimelineEntryKey(item, i);
        const sig = computeTimelineEntrySignature(item);
        nextSignatures.set(key, sig);

        const existingNode = existingNodesByKey.get(key);
        const prevSig = lastRenderedEntrySignatures.get(key);

        if (existingNode && prevSig === sig) {
          desiredNodes.push(existingNode);
          existingNodesByKey.delete(key);
        } else {
          const newNode = createTimelineEntryElement(item, sessionId, key);
          if (newNode) {
            if (existingNode) {
              tl.replaceChild(newNode, existingNode);
              existingNodesByKey.delete(key);
            }
            desiredNodes.push(newNode);
            domChanged = true;
          }
        }
      }

      // Remove any stale nodes no longer present in entries
      existingNodesByKey.forEach((staleNode) => {
        if (staleNode.parentNode === tl) {
          tl.removeChild(staleNode);
          domChanged = true;
        }
      });

      // Ensure exact DOM ordering without detaching already-ordered unchanged nodes
      for (let i = 0; i < desiredNodes.length; i++) {
        const desired = desiredNodes[i];
        const currentAtIndex = tl.children[i];
        if (currentAtIndex !== desired) {
          tl.insertBefore(desired, currentAtIndex || null);
          domChanged = true;
        }
      }

      lastRenderedEntrySignatures = nextSignatures;
      lastRenderedSessionId = sessionId;

      if (domChanged && shouldAutoFollow) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
    }

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.view-pane').forEach((p) => p.classList.toggle('active', p.id === 'pane-' + tab));
        const isChat = tab === 'chat';
        document.getElementById('mainComposer').style.display = isChat ? 'flex' : 'none';
        updateInterventionVisibility(isChat);
        if (tab === 'analytics') {
          vscode.postMessage({ type: 'refreshTelemetry' });
        }
      });
    });

    ['openMonitorBtn', 'openMonitorBtn2', 'openMonitorBtn3'].forEach((id) => {
      document.getElementById(id).addEventListener('click', () => {
        vscode.postMessage({ type: 'openUsageMonitor' });
      });
    });

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function renderMarkdown(str, opts) {
      const text = String(str || '');
      const renderer = globalThis.AgentBridgeMarkdown;
      if (renderer && typeof renderer.renderSafeMarkdown === 'function') {
        return renderer.renderSafeMarkdown(text, opts);
      }
      return escapeHtml(text).replace(/\\n/g, '<br/>');
    }

    function renderInlineMarkdown(str, opts) {
      const text = String(str || '');
      const renderer = globalThis.AgentBridgeMarkdown;
      if (renderer && typeof renderer.renderSafeInlineMarkdown === 'function') {
        return renderer.renderSafeInlineMarkdown(text, opts);
      }
      return escapeHtml(text);
    }

    function formatShortDateTime(iso) {
      if (!iso) return 'unknown';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return String(iso);
      return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }

    function updateInterventionVisibility(isChatTabActive) {
      const drawer = document.getElementById('interventionDrawer');
      const onChat = isChatTabActive !== undefined
        ? isChatTabActive
        : document.getElementById('pane-chat').classList.contains('active');
      const show = onChat && latestState?.orchestrator?.phase === 'awaiting_intervention' && latestState?.orchestrator?.activeTask;
      drawer.classList.toggle('visible', Boolean(show));
    }

    document.querySelectorAll('.target-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        selectedTarget = pill.getAttribute('data-target');
        document.querySelectorAll('.target-pill').forEach((p) => p.classList.toggle('selected', p === pill));
        const reviewerShort = latestState?.orchestrator?.activeTask?.reviewerFamily
          ? latestState.orchestrator.activeTask.reviewerFamily.toUpperCase()
          : 'Reviewer';
        const labels = {
          helium: 'Send to Helium',
          astra: 'Send to Astra',
          sol: 'Ask ' + reviewerShort,
        };
        document.getElementById('sendInterventionBtn').textContent = labels[selectedTarget] || 'Send';
      });
    });

    function formatClientByteSize(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      if (bytes < 1024) return Math.round(bytes) + ' B';
      if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function getOrCreateDraft(sessionId) {
      const sid = String(sessionId || '');
      let d = draftsBySession.get(sid);
      if (!d) {
        d = { text: '', attachments: [], error: null, decodingCount: 0 };
        draftsBySession.set(sid, d);
      }
      return d;
    }

    function getActiveDraft() {
      return getOrCreateDraft(getCurrentSessionId());
    }

    function isHostBusy() {
      const p = latestState?.orchestrator?.phase;
      return Boolean(p && p !== 'idle' && p !== 'awaiting_intervention');
    }

    function updateSendButtonState() {
      const sendBtn = document.getElementById('sendBtn');
      if (!sendBtn) return;
      const sid = getCurrentSessionId();
      const draft = getOrCreateDraft(sid);
      const pending = pendingSendBySession.has(sid);
      sendBtn.disabled = isHostBusy() || draft.decodingCount > 0 || pending;
    }

    function renderComposerAttachments() {
      const sid = getCurrentSessionId();
      const draft = getOrCreateDraft(sid);
      const errEl = document.getElementById('composerAttachError');
      const statusEl = document.getElementById('composerAttachStatus');
      const trayEl = document.getElementById('composerAttachments');

      if (errEl) {
        if (draft.error) {
          errEl.style.display = 'flex';
          errEl.innerHTML = '';
          const span = document.createElement('span');
          span.textContent = draft.error;
          const dismissBtn = document.createElement('button');
          dismissBtn.type = 'button';
          dismissBtn.className = 'composer-attach-error-dismiss';
          dismissBtn.setAttribute('aria-label', 'Dismiss attachment error');
          dismissBtn.textContent = '×';
          dismissBtn.addEventListener('click', () => {
            draft.error = null;
            renderComposerAttachments();
          });
          errEl.appendChild(span);
          errEl.appendChild(dismissBtn);
        } else {
          errEl.style.display = 'none';
          errEl.innerHTML = '';
        }
      }

      if (statusEl) {
        if (draft.decodingCount > 0) {
          statusEl.style.display = 'block';
          statusEl.textContent = draft.decodingCount === 1
            ? 'Reading image…'
            : 'Reading ' + draft.decodingCount + ' images…';
        } else {
          statusEl.style.display = 'none';
          statusEl.textContent = '';
        }
      }

      if (trayEl) {
        trayEl.innerHTML = '';
        if (draft.attachments.length === 0) {
          trayEl.style.display = 'none';
        } else {
          trayEl.style.display = 'flex';
          draft.attachments.forEach((att) => {
            const safeMime = att.mimeType === 'image/jpeg' || att.mimeType === 'image/png' ? att.mimeType : '';
            if (!safeMime || !BASE64_STRICT_RE.test(String(att.base64Data || ''))) return;

            const card = document.createElement('div');
            card.className = 'composer-attach-card';
            card.setAttribute('data-attachment-id', att.id);

            const img = document.createElement('img');
            img.className = 'composer-attach-thumb';
            img.setAttribute('src', 'data:' + safeMime + ';base64,' + att.base64Data);
            img.setAttribute('alt', att.name || 'Attached image');

            const info = document.createElement('div');
            info.className = 'composer-attach-info';
            const nameEl = document.createElement('span');
            nameEl.className = 'composer-attach-name';
            nameEl.textContent = att.name || 'image';
            const metaEl = document.createElement('span');
            metaEl.className = 'composer-attach-meta';
            const fmt = safeMime === 'image/jpeg' ? 'JPEG' : 'PNG';
            metaEl.textContent = fmt + ' • ' + Number(att.width || 0) + '×' + Number(att.height || 0) + ' • ' + formatClientByteSize(Number(att.byteLength || 0));
            info.appendChild(nameEl);
            info.appendChild(metaEl);

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'composer-attach-remove';
            removeBtn.setAttribute('aria-label', 'Remove ' + (att.name || 'image'));
            removeBtn.setAttribute('title', 'Remove ' + (att.name || 'image'));
            removeBtn.textContent = '×';
            removeBtn.addEventListener('click', () => {
              const current = getOrCreateDraft(sid);
              current.attachments = current.attachments.filter((item) => item.id !== att.id);
              if (current.attachments.length < MAX_IMAGES_PER_MESSAGE && current.error && current.error.includes('up to ' + MAX_IMAGES_PER_MESSAGE)) {
                current.error = null;
              }
              renderComposerAttachments();
            });

            card.appendChild(img);
            card.appendChild(info);
            card.appendChild(removeBtn);
            trayEl.appendChild(card);
          });
        }
      }

      updateSendButtonState();
    }

    function syncDraftToActiveSession(nextSessionId) {
      const nextSid = String(nextSessionId || '');
      const input = document.getElementById('promptInput');
      if (activeDraftSessionId === null) {
        activeDraftSessionId = nextSid;
        // Migrate anything typed/pasted before first state message arrived
        if (nextSid !== '' && draftsBySession.has('') && !draftsBySession.has(nextSid)) {
          const initDraft = draftsBySession.get('');
          draftsBySession.set(nextSid, initDraft);
          draftsBySession.delete('');
        } else if (input && input.value && !getOrCreateDraft(nextSid).text) {
          getOrCreateDraft(nextSid).text = input.value;
        }
        renderComposerAttachments();
        return;
      }
      if (activeDraftSessionId === nextSid) {
        // Keep unsent text and attachments intact across same-session refreshes.
        if (input) getOrCreateDraft(nextSid).text = input.value;
        renderComposerAttachments();
        return;
      }
      // Save outgoing session draft and swap to incoming session draft cleanly.
      if (input) {
        if (activeDraftSessionId === '' && !draftsBySession.has(nextSid)) {
          const initDraft = getOrCreateDraft('');
          initDraft.text = input.value;
          draftsBySession.set(nextSid, initDraft);
          draftsBySession.delete('');
          activeDraftSessionId = nextSid;
          renderComposerAttachments();
          return;
        }
        getOrCreateDraft(activeDraftSessionId).text = input.value;
      }
      activeDraftSessionId = nextSid;
      const incoming = getOrCreateDraft(nextSid);
      if (input) {
        input.value = incoming.text || '';
      }
      renderComposerAttachments();
    }

    function sanitizeClientFilename(rawName, mimeType) {
      const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
      const fallback = 'pasted-image.' + ext;
      if (typeof rawName !== 'string') return fallback;
      const base = rawName.replace(/[\\u0000-\\u001f\\u007f]/g, '').split(/[\\\\/]/).pop() || '';
      const safe = base.replace(/[<>:"|?*]/g, '_').slice(0, 120).trim();
      return safe || fallback;
    }

    function base64ToUint8Array(base64) {
      const bin = atob(base64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    function detectClientImageMeta(bytes) {
      if (!bytes || bytes.length === 0) return { ok: false, error: 'Image file is empty.' };
      if (bytes.length > MAX_IMAGE_BYTES) {
        return { ok: false, error: 'Image exceeds the maximum allowed size of ' + formatClientByteSize(MAX_IMAGE_BYTES) + ' per image.' };
      }
      // PNG
      if (bytes.length >= 33 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
        const isIhdr = bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52;
        if (!isIhdr) return { ok: false, error: 'PNG file is missing a valid IHDR header.' };
        const width = (((bytes[16] << 24) >>> 0) + ((bytes[17] << 16) >>> 0) + ((bytes[18] << 8) >>> 0) + bytes[19]);
        const height = (((bytes[20] << 24) >>> 0) + ((bytes[21] << 16) >>> 0) + ((bytes[22] << 8) >>> 0) + bytes[23]);
        if (width < 1 || height < 1) return { ok: false, error: 'Image has invalid or zero dimensions.' };
        if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
          return { ok: false, error: 'Image dimensions (' + width + '×' + height + ') exceed the maximum allowed ' + MAX_IMAGE_DIMENSION + '×' + MAX_IMAGE_DIMENSION + ' pixels.' };
        }
        return { ok: true, mimeType: 'image/png', width, height };
      }
      // JPEG
      if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        const sofMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
        let off = 2;
        let segs = 0;
        while (off < bytes.length && segs < 10000) {
          if (bytes[off] !== 0xff) break;
          while (off < bytes.length && bytes[off] === 0xff) off++;
          if (off >= bytes.length) break;
          const marker = bytes[off++];
          if (marker === 0x00 || marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
          if (marker === 0xd9 || marker === 0xda) break;
          if (off + 2 > bytes.length) break;
          const segLen = (bytes[off] << 8) | bytes[off + 1];
          if (segLen < 2 || off + segLen > bytes.length) break;
          if (sofMarkers.has(marker) && segLen >= 8) {
            const height = (bytes[off + 3] << 8) | bytes[off + 4];
            const width = (bytes[off + 5] << 8) | bytes[off + 6];
            if (width < 1 || height < 1) return { ok: false, error: 'Image has invalid or zero dimensions.' };
            if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
              return { ok: false, error: 'Image dimensions (' + width + '×' + height + ') exceed the maximum allowed ' + MAX_IMAGE_DIMENSION + '×' + MAX_IMAGE_DIMENSION + ' pixels.' };
            }
            return { ok: true, mimeType: 'image/jpeg', width, height };
          }
          off += segLen;
          segs++;
        }
        return { ok: false, error: 'JPEG file is missing valid frame dimension metadata.' };
      }
      return { ok: false, error: 'Unsupported or corrupted file. Only valid JPEG and PNG images are supported.' };
    }

    function normalizeClientMime(raw) {
      const lower = String(raw || '').trim().toLowerCase();
      if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
      return lower;
    }

    function readAndAttachClipboardFile(file, targetSid) {
      const draft = getOrCreateDraft(targetSid);
      const rawType = normalizeClientMime(file && file.type);
      const fileName = file && typeof file.name === 'string' ? file.name : '';

      if (rawType && rawType !== 'image/jpeg' && rawType !== 'image/png') {
        const pretty = rawType.replace(/^image\\//, '').toUpperCase();
        draft.error = 'Unsupported image format (' + pretty + '). Only JPEG and PNG images are supported.';
        if (targetSid === getCurrentSessionId()) renderComposerAttachments();
        return;
      }
      if (!rawType && fileName && /\\.(gif|webp|bmp|svg|heic|heif|avif|tiff?)$/i.test(fileName)) {
        const ext = (fileName.match(/\\.([^.]+)$/) || ['', 'unknown'])[1].toUpperCase();
        draft.error = 'Unsupported image format (' + ext + '). Only JPEG and PNG images are supported.';
        if (targetSid === getCurrentSessionId()) renderComposerAttachments();
        return;
      }
      if (draft.attachments.length + draft.decodingCount >= MAX_IMAGES_PER_MESSAGE) {
        draft.error = 'You can attach up to ' + MAX_IMAGES_PER_MESSAGE + ' images per message.';
        if (targetSid === getCurrentSessionId()) renderComposerAttachments();
        return;
      }
      if (typeof file.size === 'number' && file.size > MAX_IMAGE_BYTES) {
        draft.error = (fileName || 'Image') + ' (' + formatClientByteSize(file.size) + ') exceeds the maximum allowed ' + formatClientByteSize(MAX_IMAGE_BYTES) + ' per image.';
        if (targetSid === getCurrentSessionId()) renderComposerAttachments();
        return;
      }

      draft.decodingCount += 1;
      if (targetSid === getCurrentSessionId()) renderComposerAttachments();

      const finish = () => {
        draft.decodingCount = Math.max(0, draft.decodingCount - 1);
        if (targetSid === getCurrentSessionId()) renderComposerAttachments();
      };

      try {
        const reader = new FileReader();
        reader.onload = () => {
          try {
            const result = typeof reader.result === 'string' ? reader.result : '';
            const commaIdx = result.indexOf(',');
            const base64Data = commaIdx >= 0 ? result.slice(commaIdx + 1) : '';
            if (!base64Data || !BASE64_STRICT_RE.test(base64Data)) {
              draft.error = 'Failed to read pasted image data.';
              return;
            }
            const bytes = base64ToUint8Array(base64Data);
            const meta = detectClientImageMeta(bytes);
            if (!meta.ok) {
              draft.error = meta.error;
              return;
            }
            if (rawType && rawType !== meta.mimeType) {
              draft.error = 'Image content (' + meta.mimeType + ') does not match declared type (' + rawType + '). Only JPEG and PNG images are supported.';
              return;
            }
            if (draft.attachments.length >= MAX_IMAGES_PER_MESSAGE) {
              draft.error = 'You can attach up to ' + MAX_IMAGES_PER_MESSAGE + ' images per message.';
              return;
            }
            const totalBytes = draft.attachments.reduce((sum, a) => sum + Number(a.byteLength || 0), 0);
            if (totalBytes + bytes.length > MAX_TOTAL_IMAGE_BYTES) {
              draft.error = 'Combined image size exceeds the maximum allowed ' + formatClientByteSize(MAX_TOTAL_IMAGE_BYTES) + ' per message.';
              return;
            }
            draft.attachments.push({
              id: 'img-' + (++attachIdSeq) + '-' + Date.now(),
              name: sanitizeClientFilename(fileName, meta.mimeType),
              mimeType: meta.mimeType,
              byteLength: bytes.length,
              width: meta.width,
              height: meta.height,
              base64Data,
            });
            draft.error = null;
          } catch {
            draft.error = 'Failed to decode pasted image.';
          } finally {
            finish();
          }
        };
        reader.onerror = () => {
          draft.error = 'Failed to read pasted image from clipboard.';
          finish();
        };
        reader.readAsDataURL(file);
      } catch {
        draft.error = 'Clipboard image reading is unavailable in this webview.';
        finish();
      }
    }

    function collectClipboardImageFiles(clipboardData) {
      if (!clipboardData) return [];
      const found = [];
      const items = clipboardData.items;
      if (items && items.length > 0) {
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (item && item.kind === 'file') {
            const f = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
            if (f) {
              const t = normalizeClientMime(item.type || f.type);
              const name = String(f.name || '');
              if (t.startsWith('image/') || IMAGE_EXT_RE.test(name)) {
                found.push(f);
              }
            }
          }
        }
      }
      if (found.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
        for (let i = 0; i < clipboardData.files.length; i++) {
          const f = clipboardData.files[i];
          if (!f) continue;
          const t = normalizeClientMime(f.type);
          const name = String(f.name || '');
          if (t.startsWith('image/') || IMAGE_EXT_RE.test(name)) {
            found.push(f);
          }
        }
      }
      return found;
    }

    const promptInputEl = document.getElementById('promptInput');
    if (promptInputEl) {
      promptInputEl.addEventListener('input', () => {
        getActiveDraft().text = promptInputEl.value;
      });
    }

    const mainComposerEl = document.getElementById('mainComposer');
    if (mainComposerEl) {
      mainComposerEl.addEventListener('paste', (e) => {
        const files = collectClipboardImageFiles(e && e.clipboardData);
        if (files.length === 0) return; // Preserve normal text paste untouched
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        const targetSid = getCurrentSessionId();
        files.forEach((f) => readAndAttachClipboardFile(f, targetSid));
      });
    }

    const attachImgBtnEl = document.getElementById('attachImageBtn');
    if (attachImgBtnEl) {
      attachImgBtnEl.addEventListener('click', () => {
        const sid = getCurrentSessionId();
        const draft = getOrCreateDraft(sid);
        const existingBytes = draft.attachments.reduce((sum, a) => sum + Number(a.byteLength || 0), 0);
        vscode.postMessage({
          type: 'pickImages',
          sessionId: sid,
          existingCount: draft.attachments.length,
          existingBytes,
        });
      });
    }

    document.getElementById('sendBtn').addEventListener('click', () => {
      const input = document.getElementById('promptInput');
      const sid = getCurrentSessionId();
      const draft = getOrCreateDraft(sid);
      if (isHostBusy() || draft.decodingCount > 0 || pendingSendBySession.has(sid)) return;
      const rawText = input ? input.value : '';
      const text = rawText.trim();
      if (!text && draft.attachments.length === 0) return;

      draft.text = rawText;
      const requestId = 'send-' + (++sendRequestSeq) + '-' + Date.now();
      const outgoingAttachments = draft.attachments.map((att) => ({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        base64Data: att.base64Data,
      }));
      pendingSendBySession.set(sid, {
        requestId,
        textSnapshot: rawText,
        attachmentIds: new Set(outgoingAttachments.map((a) => a.id)),
      });
      draft.error = null;
      renderComposerAttachments();

      vscode.postMessage({
        type: 'sendPrompt',
        requestId,
        sessionId: sid,
        text,
        ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
      });
    });

    document.getElementById('promptInput').addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('sendBtn').click();
      } else if (e.key === 'Escape' && isVoiceActiveOrInstalling()) {
        e.preventDefault();
        vscode.postMessage({ type: 'voiceCancel' });
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isVoiceActiveOrInstalling()) {
        e.preventDefault();
        vscode.postMessage({ type: 'voiceCancel' });
      }
    });

    function getCurrentSessionId() {
      return String(latestState?.orchestrator?.sessionId || '');
    }

    function formatVoiceElapsed(ms) {
      const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      return mins + ':' + String(secs).padStart(2, '0');
    }

    function isVoiceActiveOrInstalling() {
      const p = latestVoiceState?.phase;
      return p === 'checking' || p === 'starting' || p === 'recording' || p === 'loading' || p === 'transcribing' || p === 'installing';
    }

    function captureVoiceDraftAnchor(sessionId) {
      const input = document.getElementById('promptInput');
      if (!input) return;
      const val = String(input.value || '');
      const start = typeof input.selectionStart === 'number' ? input.selectionStart : val.length;
      const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
      voiceDraftAnchor = {
        sessionId: String(sessionId || getCurrentSessionId()),
        start,
        end,
        valueSnapshot: val,
      };
    }

    function insertDictatedText(draft, start, end, rawTranscript) {
      const clean = String(rawTranscript || '').trim();
      const safeDraft = String(draft || '');
      const len = safeDraft.length;
      const s = Math.max(0, Math.min(len, Number.isFinite(start) ? Math.floor(start) : len));
      const e = Math.max(s, Math.min(len, Number.isFinite(end) ? Math.floor(end) : s));
      if (!clean) return { value: safeDraft, caret: e };
      const before = safeDraft.slice(0, s);
      const after = safeDraft.slice(e);
      const startsWithPunct = /^[,.;:!?\\)\\]]/.test(clean);
      const needLead = before.length > 0 && !/\\s$/.test(before) && !/[\\/(\\[{]$/.test(before) && !startsWithPunct;
      const needTrail = after.length > 0 && !/^\\s/.test(after) && !/^[,.;:!?\\)\\]}]/.test(after) && !/[\\/(\\[{]$/.test(clean);
      const prefix = needLead ? ' ' : '';
      const suffix = needTrail ? ' ' : '';
      return {
        value: before + prefix + clean + suffix + after,
        caret: before.length + prefix.length + clean.length,
      };
    }

    function showVoiceNotice(text) {
      const el = document.getElementById('voiceNotice');
      if (!el) return;
      if (voiceNoticeTimer) {
        clearTimeout(voiceNoticeTimer);
        voiceNoticeTimer = null;
      }
      el.textContent = text;
      el.classList.add('visible');
      voiceNoticeTimer = setTimeout(() => {
        el.classList.remove('visible');
        el.textContent = '';
      }, 4500);
    }

    function setVoiceMeterUi(level, elapsedMs) {
      const pct = Math.max(0, Math.min(100, Math.round((Number(level) || 0) * 100)));
      const fill = document.getElementById('voiceMeterFill');
      const bar = document.getElementById('voiceMeterBar');
      const elapsedEl = document.getElementById('voiceElapsed');
      if (fill) fill.style.width = pct + '%';
      if (bar) bar.setAttribute('aria-valuenow', String(pct));
      if (elapsedEl) elapsedEl.textContent = formatVoiceElapsed(elapsedMs);
    }

    function addVoiceActionBtn(container, label, cls, onClick) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn voice-mini-btn ' + (cls || 'btn-secondary');
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      container.appendChild(btn);
    }

    const VOICE_MIC_SVG_PATH = 'M8 10.5a2.5 2.5 0 0 0 2.5-2.5V3.5a2.5 2.5 0 1 0-5 0V8A2.5 2.5 0 0 0 8 10.5zM6.5 3.5a1.5 1.5 0 0 1 3 0V8a1.5 1.5 0 0 1-3 0V3.5zm5 4.5a.5.5 0 0 0-1 0 2.5 2.5 0 0 1-5 0 .5.5 0 0 0-1 0 3.5 3.5 0 0 0 3 3.46V13.5H5.5a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1H8.5v-2.04A3.5 3.5 0 0 0 11.5 8z';
    const VOICE_STOP_SVG_PATH = 'M4 4h8v8H4z';

    function renderVoiceState() {
      const v = latestVoiceState;
      const micBtn = document.getElementById('voiceMicBtn');
      const micIcon = document.getElementById('voiceMicIcon');
      const micLabel = document.getElementById('voiceMicBtnLabel');
      const panel = document.getElementById('voicePanel');
      const recDot = document.getElementById('voiceRecDot');
      const stateLabel = document.getElementById('voiceStateLabel');
      const langTag = document.getElementById('voiceLangTag');
      const elapsedEl = document.getElementById('voiceElapsed');
      const meterRow = document.getElementById('voiceMeterRow');
      const detailEl = document.getElementById('voiceDetail');
      const actionsRow = document.getElementById('voiceActionsRow');
      const selLang = document.getElementById('selVoiceLanguage');
      const selModel = document.getElementById('selVoiceModel');

      if (!micBtn || !panel || !actionsRow) return;
      if (!v) {
        panel.classList.remove('visible');
        return;
      }

      if (selLang && v.language) selLang.value = v.language;
      if (selModel && v.model) selModel.value = v.model;
      if (langTag) langTag.textContent = String(v.language || 'auto').toUpperCase();

      const phase = v.phase || 'idle';
      const isRec = phase === 'recording';
      const isBusy = phase === 'checking' || phase === 'starting' || phase === 'loading' || phase === 'transcribing' || phase === 'installing';

      micBtn.classList.toggle('recording', isRec);
      micBtn.classList.toggle('busy', isBusy && !isRec);
      micBtn.classList.toggle('unavailable', phase === 'unavailable');
      micBtn.disabled = isBusy && !isRec;
      micBtn.setAttribute('aria-pressed', isRec ? 'true' : 'false');
      micBtn.setAttribute(
        'aria-label',
        isRec
          ? 'Stop recording and transcribe locally'
          : isBusy
            ? 'Local voice dictation busy'
            : phase === 'setup_required'
              ? 'Set up local Whisper dictation'
              : phase === 'unavailable'
                ? 'Local voice dictation unavailable (click for details)'
                : 'Start local voice dictation'
      );
      if (micIcon) {
        const pathEl = micIcon.querySelector('path');
        if (pathEl) pathEl.setAttribute('d', isRec ? VOICE_STOP_SVG_PATH : VOICE_MIC_SVG_PATH);
      }
      if (micLabel) {
        micLabel.style.display = isRec ? 'inline' : 'none';
        micLabel.textContent = 'Stop';
      }

      actionsRow.innerHTML = '';
      panel.classList.remove('recording', 'error', 'unavailable');
      if (recDot) recDot.style.display = 'none';
      if (elapsedEl) elapsedEl.style.display = 'none';
      if (meterRow) meterRow.style.display = 'none';
      if (detailEl) {
        detailEl.style.display = 'none';
        detailEl.textContent = '';
      }

      let showPanel = false;

      if (phase === 'recording') {
        showPanel = true;
        panel.classList.add('recording');
        if (recDot) recDot.style.display = 'inline-block';
        if (stateLabel) stateLabel.textContent = 'Recording locally';
        if (elapsedEl) elapsedEl.style.display = 'inline';
        if (meterRow) meterRow.style.display = 'flex';
        setVoiceMeterUi(v.level || 0, v.elapsedMs || 0);
        if (detailEl && v.sourceName) {
          detailEl.style.display = 'block';
          detailEl.textContent = 'Input: ' + v.sourceName + ' • max ' + v.maxDurationSeconds + 's';
        }
        addVoiceActionBtn(actionsRow, 'Stop & Transcribe', '', () => {
          vscode.postMessage({ type: 'voiceStop' });
        });
        addVoiceActionBtn(actionsRow, 'Cancel (Esc)', 'btn-secondary', () => {
          vscode.postMessage({ type: 'voiceCancel' });
        });
      } else if (phase === 'checking' || phase === 'starting' || phase === 'loading' || phase === 'transcribing') {
        showPanel = true;
        if (stateLabel) {
          stateLabel.textContent =
            phase === 'checking' ? 'Checking audio...'
              : phase === 'starting' ? 'Starting microphone...'
                : phase === 'loading' ? 'Loading local Whisper...'
                  : 'Transcribing locally...';
        }
        if (detailEl && v.statusMessage) {
          detailEl.style.display = 'block';
          detailEl.textContent = v.statusMessage;
        }
        addVoiceActionBtn(actionsRow, 'Cancel (Esc)', 'btn-secondary', () => {
          vscode.postMessage({ type: 'voiceCancel' });
        });
      } else if (phase === 'installing') {
        showPanel = true;
        if (stateLabel) stateLabel.textContent = 'Setting up local Whisper...';
        if (detailEl) {
          detailEl.style.display = 'block';
          detailEl.textContent = v.setup?.progressMessage || v.statusMessage || 'Installing...';
        }
        addVoiceActionBtn(actionsRow, 'Cancel', 'btn-secondary', () => {
          vscode.postMessage({ type: 'voiceCancel' });
        });
      } else if (phase === 'setup_required' && !voiceSetupPanelDismissed) {
        showPanel = true;
        if (stateLabel) stateLabel.textContent = 'Set up local Whisper dictation';
        if (detailEl) {
          detailEl.style.display = 'block';
          detailEl.textContent =
            'One-time setup (~' + (v.setup?.estimatedDownloadMb || 600) + ' MB on disk) installs pinned faster-whisper packages and the multilingual "' +
            (v.model || 'base') + '" model into isolated extension storage (' + (v.setup?.storageDir || 'globalStorage/voice') +
            '). No global install, no API key, and audio stays on this device.';
        }
        addVoiceActionBtn(actionsRow, 'Set Up Voice', '', () => {
          vscode.postMessage({ type: 'voiceSetup', confirmed: false });
        });
        addVoiceActionBtn(actionsRow, 'Close', 'btn-secondary', () => {
          voiceSetupPanelDismissed = true;
          renderVoiceState();
        });
      } else if (phase === 'error' && v.error) {
        showPanel = true;
        panel.classList.add('error');
        if (stateLabel) stateLabel.textContent = v.error.message || 'Voice dictation error';
        if (detailEl && v.error.guidance) {
          detailEl.style.display = 'block';
          detailEl.textContent = v.error.guidance;
        }
        if (v.error.canSetup) {
          addVoiceActionBtn(actionsRow, 'Retry Setup', '', () => {
            vscode.postMessage({ type: 'voiceSetup', confirmed: false });
          });
        } else if (v.error.retryable) {
          addVoiceActionBtn(actionsRow, 'Retry', '', () => {
            captureVoiceDraftAnchor(getCurrentSessionId());
            vscode.postMessage({ type: 'voiceStart', sessionId: getCurrentSessionId() });
          });
        }
        addVoiceActionBtn(actionsRow, 'Dismiss', 'btn-secondary', () => {
          vscode.postMessage({ type: 'voiceDismissError' });
        });
      } else if (phase === 'unavailable' && voiceUnavailablePanelOpen) {
        showPanel = true;
        panel.classList.add('unavailable');
        if (stateLabel) stateLabel.textContent = v.error?.message || 'Voice dictation unavailable';
        if (detailEl && (v.error?.guidance || v.availability?.guidance)) {
          detailEl.style.display = 'block';
          detailEl.textContent = v.error?.guidance || v.availability?.guidance;
        }
        addVoiceActionBtn(actionsRow, 'Recheck', '', () => {
          vscode.postMessage({ type: 'voiceRefresh' });
        });
        addVoiceActionBtn(actionsRow, 'Dismiss', 'btn-secondary', () => {
          voiceUnavailablePanelOpen = false;
          renderVoiceState();
        });
      }

      panel.classList.toggle('visible', showPanel);
    }

    const voiceMicBtnEl = document.getElementById('voiceMicBtn');
    if (voiceMicBtnEl) {
      voiceMicBtnEl.addEventListener('click', () => {
        const phase = latestVoiceState?.phase || 'idle';
        if (phase === 'recording') {
          vscode.postMessage({ type: 'voiceStop' });
          return;
        }
        if (phase === 'setup_required') {
          voiceSetupPanelDismissed = false;
          renderVoiceState();
          return;
        }
        if (phase === 'unavailable') {
          voiceUnavailablePanelOpen = !voiceUnavailablePanelOpen;
          renderVoiceState();
          return;
        }
        if (isVoiceActiveOrInstalling()) return;
        voiceSetupPanelDismissed = false;
        const sid = getCurrentSessionId();
        captureVoiceDraftAnchor(sid);
        vscode.postMessage({ type: 'voiceStart', sessionId: sid });
      });
    }

    document.getElementById('cancelBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'cancelRun' });
    });

    document.getElementById('quotaWaitCancelBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'cancelRun' });
    });

    document.getElementById('quotaWaitRetryBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'retryQuotaNow' });
    });

    document.getElementById('toggleSessionsBtn').addEventListener('click', () => {
      const drawer = document.getElementById('sessionListDrawer');
      drawer.classList.toggle('open');
      if (drawer.classList.contains('open')) {
        vscode.postMessage({ type: 'refreshCodexThreads' });
      }
    });

    document.getElementById('newChatBtn').addEventListener('click', () => {
      document.getElementById('sessionListDrawer').classList.remove('open');
      vscode.postMessage({ type: 'newSession' });
    });

    document.getElementById('sendInterventionBtn').addEventListener('click', () => {
      const input = document.getElementById('intInput');
      const text = input.value.trim();
      input.value = '';
      vscode.postMessage({ type: 'intervene', target: selectedTarget, text });
    });

    document.getElementById('overrideBtn').addEventListener('click', () => {
      const input = document.getElementById('intInput');
      const text = input.value.trim();
      input.value = '';
      vscode.postMessage({ type: 'intervene', target: 'override', text });
    });

    document.getElementById('openFullDiffBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'openDiff' });
    });

    document.getElementById('exportStatsBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'exportTelemetry' });
    });

    document.getElementById('refreshModelsBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'refreshModels' });
    });

    document.getElementById('promptSearch').addEventListener('input', () => {
      renderTelemetry();
    });

    const DEFAULT_PRIORITY_ORDER = ['sonnet', 'neon', 'sol'];
    const REVIEWER_META = {
      sonnet: { label: 'Claude Sonnet 5.5', short: 'Sonnet', pool: 'Antigravity Claude' },
      neon: { label: 'Gemini Neon', short: 'Neon', pool: 'Antigravity Gemini' },
      sol: { label: 'Codex Sol', short: 'Sol', pool: 'Shared Codex' },
    };

    function normalizePriorityOrder(input) {
      const out = [];
      const seen = new Set();
      if (Array.isArray(input)) {
        input.forEach((raw) => {
          const id = String(raw || '').trim().toLowerCase();
          if (REVIEWER_META[id] && !seen.has(id)) {
            seen.add(id);
            out.push(id);
          }
        });
      }
      DEFAULT_PRIORITY_ORDER.forEach((id) => {
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      });
      return out;
    }

    function renderReviewerPriorityList(order, reviewEnabled) {
      const listEl = document.getElementById('reviewerPriorityList');
      if (!listEl) return;
      const normalized = normalizePriorityOrder(order);
      listEl.innerHTML = normalized.map((id, idx) => {
        const meta = REVIEWER_META[id];
        return '<div class="priority-row" role="listitem" data-family="' + escapeHtml(id) + '">' +
          '<div style="display:flex;align-items:center;gap:7px;min-width:0;">' +
            '<span class="priority-rank">' + (idx + 1) + '</span>' +
            '<div style="min-width:0;">' +
              '<div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(meta.label) + '</div>' +
              '<div style="font-size:10.5px;color:var(--muted);">' + escapeHtml(meta.pool) + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="priority-actions">' +
            '<button type="button" class="btn btn-secondary priority-move-btn" data-family="' + escapeHtml(id) + '" data-dir="up" aria-label="Move ' + escapeHtml(meta.label) + ' up" title="Move up">↑</button>' +
            '<button type="button" class="btn btn-secondary priority-move-btn" data-family="' + escapeHtml(id) + '" data-dir="down" aria-label="Move ' + escapeHtml(meta.label) + ' down" title="Move down">↓</button>' +
          '</div>' +
        '</div>';
      }).join('');

      const buttons = listEl.querySelectorAll('.priority-move-btn');
      buttons.forEach((btn) => {
        const fam = btn.getAttribute('data-family');
        const dir = btn.getAttribute('data-dir');
        const idx = normalized.indexOf(fam);
        const atEdge = (dir === 'up' && idx <= 0) || (dir === 'down' && idx >= normalized.length - 1);
        btn.disabled = !reviewEnabled || atEdge;
        btn.addEventListener('click', () => {
          if (btn.disabled) return;
          const current = normalizePriorityOrder(latestState?.orchestrator?.config?.reviewerPriorityOrder);
          const pos = current.indexOf(fam);
          const target = dir === 'up' ? pos - 1 : pos + 1;
          if (pos === -1 || target < 0 || target >= current.length) return;
          const next = current.slice();
          const tmp = next[pos];
          next[pos] = next[target];
          next[target] = tmp;
          vscode.postMessage({ type: 'updateSetting', key: 'reviewerPriorityOrder', value: next });
        });
      });

      const autoOpt = document.getElementById('optStrategyAuto');
      if (autoOpt) {
        autoOpt.textContent = 'Auto: ' + normalized.map((id) => REVIEWER_META[id].short).join(' -> ') + ' (by priority order)';
      }
    }

    const chkEnableReviewEl = document.getElementById('chkEnableReviewPass');
    if (chkEnableReviewEl) {
      chkEnableReviewEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'reviewPassEnabled', value: Boolean(e.target.checked) });
      });
    }
    document.getElementById('selReviewerStrategy').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'reviewerStrategy', value: e.target.value });
    });
    const selReviewerEffortEl = document.getElementById('selReviewerEffort');
    if (selReviewerEffortEl) {
      selReviewerEffortEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'reviewerEffort', value: e.target.value });
      });
    }
    document.getElementById('selAstraModel').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'astraModel', value: e.target.value });
    });
    document.getElementById('selAstraEffort').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'astraEffort', value: e.target.value });
    });
    const selAstraThrottleModeEl = document.getElementById('selAstraThrottleMode');
    if (selAstraThrottleModeEl) {
      selAstraThrottleModeEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'astraThrottleMode', value: e.target.value });
      });
    }
    const selAstraThrottleModelEl = document.getElementById('selAstraThrottleModel');
    if (selAstraThrottleModelEl) {
      selAstraThrottleModelEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'astraThrottleModel', value: e.target.value });
      });
    }
    const selAstraThrottleEffortEl = document.getElementById('selAstraThrottleEffort');
    if (selAstraThrottleEffortEl) {
      selAstraThrottleEffortEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'astraThrottleEffort', value: e.target.value });
      });
    }
    document.getElementById('selHeliumModel').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'heliumModel', value: e.target.value });
    });
    document.getElementById('selSolModel').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'solModel', value: e.target.value });
    });
    document.getElementById('chkSkipPerms').addEventListener('change', (e) => {
      vscode.postMessage({ type: 'updateSetting', key: 'heliumSkipPermissions', value: e.target.checked });
    });
    const selVoiceLangEl = document.getElementById('selVoiceLanguage');
    if (selVoiceLangEl) {
      selVoiceLangEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'voiceLanguage', value: e.target.value });
      });
    }
    const selVoiceModelEl = document.getElementById('selVoiceModel');
    if (selVoiceModelEl) {
      selVoiceModelEl.addEventListener('change', (e) => {
        vscode.postMessage({ type: 'updateSetting', key: 'voiceModel', value: e.target.value });
      });
    }

    function populateSelect(selectEl, items, currentVal) {
      const options = [...items];
      if (currentVal && !options.some((o) => o.id === currentVal)) {
        options.unshift({ id: currentVal, displayName: currentVal });
      }
      selectEl.innerHTML = options
        .map((m) => '<option value="' + escapeHtml(m.id) + '">' + escapeHtml(m.displayName + ' (' + m.id + ')') + '</option>')
        .join('');
      if (currentVal) selectEl.value = currentVal;
    }

    function isAboveHighVariantClient(m) {
      const reId = /(?:^|[-_\\s.])(?:x[\\s_-]*high|extra[\\s_-]*high|max)(?:$|[-_\\s.])/i;
      const reName = /(?:\\b(?:x[\\s_-]*high|extra[\\s_-]*high|max)\\b|\\((?:x[\\s_-]*high|extra[\\s_-]*high|max)\\))/i;
      const id = typeof m === 'string' ? m : (m && m.id ? m.id : '');
      const name = m && typeof m !== 'string' && m.displayName ? m.displayName : '';
      return reId.test(id) || Boolean(name && reName.test(name));
    }

    function populateThrottleModelSelect(selectEl, codexModels, currentVal) {
      if (!selectEl) return;
      const discovered = Array.isArray(codexModels)
        ? codexModels.filter((m) => !m.provider || m.provider === 'codex')
        : [];
      const eligible = discovered.filter((m) => !isAboveHighVariantClient(m));
      const options = [...eligible];
      const hasDiscovered = discovered.length > 0;
      const currentAvailable = !hasDiscovered || eligible.some((m) => m.id === currentVal);
      if (currentVal && !options.some((o) => o.id === currentVal)) {
        options.unshift({
          id: currentVal,
          displayName: currentAvailable ? currentVal : currentVal + ' [unavailable]',
        });
      }
      if (options.length === 0) {
        options.push({ id: 'gpt-6.2-sol', displayName: 'gpt-6.2-sol' });
      }
      selectEl.innerHTML = options
        .map((m) => {
          const label = m.displayName && m.displayName !== m.id
            ? m.displayName + ' (' + m.id + ')'
            : m.id;
          return '<option value="' + escapeHtml(m.id) + '">' + escapeHtml(label) + '</option>';
        })
        .join('');
      if (currentVal) selectEl.value = currentVal;
    }

    function normalizeThrottleModeSetting(raw) {
      return typeof raw === 'string' && raw.trim().toLowerCase() === 'lower_effort'
        ? 'lower_effort'
        : 'alternate_model';
    }

    function normalizeEffortSetting(raw, fallback) {
      const def = fallback || 'medium';
      if (typeof raw !== 'string' || !raw.trim()) return def;
      const lower = raw.trim().toLowerCase();
      if (lower === 'low') return 'low';
      if (lower === 'medium') return 'medium';
      if (lower === 'high' || lower === 'xhigh' || lower === 'extra high' || lower === 'extra-high' || lower === 'extra_high' || lower === 'max') return 'high';
      return def;
    }

    function formatPreviewEffort(preview) {
      if (!preview) return '';
      if (preview.effortMode === 'fixed') return 'fixed';
      return preview.effort || '';
    }

    function renderState() {
      if (!latestState) return;
      const { orchestrator, workspacePath, startupWarnings, models } = latestState;
      const cfg = orchestrator.config;
      const q = orchestrator.quotaSnapshot;

      const reviewEnabled = cfg.reviewPassEnabled !== false;
      const priorityOrder = normalizePriorityOrder(cfg.reviewerPriorityOrder);
      const normalizedReviewerEffort = normalizeEffortSetting(cfg.reviewerEffort);
      const preview = orchestrator.previewRouting;

      const pillsEl = document.getElementById('quotaPills');
      if (q) {
        const blocked = new Set((orchestrator.blockedPools || []).map((b) => b.poolId));
        const previewEffort = formatPreviewEffort(preview);
        const nextFam = !reviewEnabled
          ? 'OFF'
          : preview
            ? preview.family.toUpperCase() + (previewEffort ? ' (' + previewEffort + ')' : '')
            : 'WAIT';
        const pillTag = (label, poolId, pct, title) => {
          const blockedNote = blocked.has(poolId) ? ' (blocked)' : '';
          return '<span class="pill" title="' + escapeHtml(title + blockedNote) + '">' + escapeHtml(label + ' ' + Math.round(pct) + '%' + (blocked.has(poolId) ? '!' : '')) + '</span>';
        };
        pillsEl.innerHTML =
          pillTag('Codex', 'codex', q.codex.fiveHour.remainingPct, 'Shared Codex 5h remaining') +
          pillTag('Sonnet', 'antigravity_claude', q.claude.fiveHour.remainingPct, 'Antigravity Claude/Sonnet 5h remaining') +
          pillTag('Gemini', 'antigravity_gemini', q.gemini.fiveHour.remainingPct, 'Antigravity Gemini 5h remaining') +
          '<span class="pill" title="' + escapeHtml(preview && preview.reason ? preview.reason : 'Active Reviewer Selection') + '">Rev: ' + escapeHtml(nextFam) + '</span>';
      } else {
        pillsEl.innerHTML = '<span class="pill">Reviewer: ' + escapeHtml(reviewEnabled ? (cfg.reviewerStrategy + ' (' + normalizedReviewerEffort + ')') : 'OFF') + '</span>';
      }

      document.getElementById('wsLabel').textContent = workspacePath
        ? workspacePath.split(/[\\\\/]/).pop()
        : 'No folder open';

      const warnEl = document.getElementById('warningsBox');
      warnEl.innerHTML = (startupWarnings && startupWarnings.length > 0)
        ? startupWarnings.map((w) => '<div class="msg-card msg-sol-rejected" style="margin-bottom:8px;font-size:11.5px;">' + escapeHtml(w) + '</div>').join('')
        : '';

      const enableChk = document.getElementById('chkEnableReviewPass');
      if (enableChk) enableChk.checked = reviewEnabled;
      const revSection = document.getElementById('reviewerSettingsSection');
      if (revSection) {
        revSection.classList.toggle('inactive-section', !reviewEnabled);
        revSection.setAttribute('aria-disabled', reviewEnabled ? 'false' : 'true');
      }
      const revNotice = document.getElementById('reviewDisabledNotice');
      if (revNotice) {
        revNotice.style.display = reviewEnabled ? 'none' : 'block';
      }
      const selStrategyEl = document.getElementById('selReviewerStrategy');
      const selRevEffortEl = document.getElementById('selReviewerEffort');
      const selSolEl = document.getElementById('selSolModel');
      selStrategyEl.value = cfg.reviewerStrategy || 'auto';
      selStrategyEl.disabled = !reviewEnabled;
      if (selRevEffortEl) {
        selRevEffortEl.value = normalizedReviewerEffort;
        selRevEffortEl.disabled = !reviewEnabled;
      }
      selSolEl.disabled = !reviewEnabled;
      document.getElementById('activeRouteReason').textContent = !reviewEnabled
        ? 'Review pass is disabled. Helium writes the final summary.'
        : (preview ? preview.reason : '');
      renderReviewerPriorityList(priorityOrder, reviewEnabled);

      populateSelect(
        document.getElementById('selAstraModel'),
        models?.codexModels?.length ? models.codexModels : [{ id: cfg.astraModel, displayName: cfg.astraModel }],
        cfg.astraModel
      );
      populateSelect(
        document.getElementById('selSolModel'),
        models?.codexModels?.length ? models.codexModels : [{ id: cfg.solModel, displayName: cfg.solModel }],
        cfg.solModel
      );
      populateSelect(
        document.getElementById('selHeliumModel'),
        models?.heliumModels?.length ? models.heliumModels : [{ id: cfg.heliumModel, displayName: cfg.heliumModel }],
        cfg.heliumModel
      );
      const normalizedAstraEffort = normalizeEffortSetting(cfg.astraEffort, 'medium');
      document.getElementById('selAstraEffort').value = normalizedAstraEffort;

      const throttleMode = normalizeThrottleModeSetting(cfg.astraThrottleMode);
      const throttleModel = (typeof cfg.astraThrottleModel === 'string' && cfg.astraThrottleModel.trim())
        ? cfg.astraThrottleModel.trim()
        : 'gpt-6.2-sol';
      const throttleEffort = normalizeEffortSetting(cfg.astraThrottleEffort, 'high');
      const selThrottleMode = document.getElementById('selAstraThrottleMode');
      const selThrottleModel = document.getElementById('selAstraThrottleModel');
      const selThrottleEffort = document.getElementById('selAstraThrottleEffort');
      if (selThrottleMode) {
        selThrottleMode.value = throttleMode;
        selThrottleMode.disabled = false;
      }
      if (selThrottleModel) {
        populateThrottleModelSelect(selThrottleModel, models?.codexModels, throttleModel);
        selThrottleModel.disabled = throttleMode === 'lower_effort';
      }
      if (selThrottleEffort) {
        selThrottleEffort.value = throttleEffort;
        selThrottleEffort.disabled = throttleMode === 'lower_effort';
      }
      const throttleHelp = document.getElementById('astraThrottleHelp');
      const r5 = cfg.thresholds?.codexSharedReserve5hPct ?? 25;
      const rw = cfg.thresholds?.codexSharedReserveWeeklyPct ?? 20;
      if (throttleHelp) {
        throttleHelp.textContent =
          'Astra, the throttle planner, and Sol reviewer share the same Codex quota pool. ' +
          'Activates at or below ' + r5 + '% (5h) or ' + rw + '% (weekly) while Codex is usable; ' +
          'restores primary Astra once both windows recover. Unknown quota does not trigger switching; ' +
          'confirmed exhaustion uses existing quota recovery. Independent of reviewer settings.';
      }
      const throttleStatus = document.getElementById('astraThrottleStatus');
      if (throttleStatus) {
        const astraPreview = orchestrator.previewAstraPlan;
        const codexExhausted = Boolean(orchestrator.codexPoolExhausted);
        if (codexExhausted) {
          throttleStatus.textContent = 'Codex pool is currently exhausted/blocked — existing quota recovery applies on the next planning turn (alternate Codex planner shares the same pool).';
        } else if (astraPreview && astraPreview.reserveActive) {
          throttleStatus.textContent = 'Reserve active: ' + (astraPreview.reason || (astraPreview.modelId + ' (' + astraPreview.effort + ')'));
        } else if (astraPreview && astraPreview.reason) {
          throttleStatus.textContent = 'Next planning turn: ' + astraPreview.modelId + ' (' + astraPreview.effort + '). ' + astraPreview.reason;
        } else if (q && q.codex && q.codex.health === 'unknown') {
          throttleStatus.textContent = 'Codex quota unknown — keeping primary ' + cfg.astraModel + ' (' + normalizedAstraEffort + ') until usage is known.';
        } else if (throttleMode === 'lower_effort') {
          throttleStatus.textContent = 'Standby: will lower ' + cfg.astraModel + ' effort to low at or below ' + r5 + '% (5h) or ' + rw + '% (weekly).';
        } else {
          const discoveredCodex = Array.isArray(models?.codexModels) ? models.codexModels.filter((m) => !m.provider || m.provider === 'codex') : [];
          const unavailable = (discoveredCodex.length > 0 && !discoveredCodex.some((m) => m.id === throttleModel)) || isAboveHighVariantClient(throttleModel);
          throttleStatus.textContent = unavailable
            ? 'Warning: configured throttle planner "' + throttleModel + '" is unavailable or exceeds the high ceiling; reserve turns will safely fall back to ' + cfg.astraModel + ' (low).'
            : 'Standby: will switch to ' + throttleModel + ' (' + throttleEffort + ') at or below ' + r5 + '% (5h) or ' + rw + '% (weekly).';
        }
      }

      document.getElementById('chkSkipPerms').checked = Boolean(cfg.heliumSkipPermissions);

      const isWaitingQuota = orchestrator.phase === 'waiting_for_quota' && Boolean(orchestrator.quotaWait);
      const waitBanner = document.getElementById('quotaWaitBanner');
      waitBanner.classList.toggle('visible', isWaitingQuota);
      if (isWaitingQuota) {
        const w = orchestrator.quotaWait;
        document.getElementById('quotaWaitTitle').textContent = 'Waiting for Quota — ' + (w.affectedAgent || 'Agent');
        document.getElementById('quotaWaitBadge').textContent = String(w.stage || 'paused').replace(/_/g, ' ');
        document.getElementById('quotaWaitReason').textContent = w.reason || 'Provider quota exhausted.';
        const timeParts = ['Next check: ' + formatShortDateTime(w.nextRetryAtIso)];
        if (w.resetsAtIso) timeParts.push('Provider reset: ' + formatShortDateTime(w.resetsAtIso));
        if (w.affectedPools && w.affectedPools.length) timeParts.push('Pools: ' + w.affectedPools.join(', '));
        if (w.attachmentCount && w.attachmentCount > 0) timeParts.push(w.attachmentCount + ' image(s) retained for retry');
        document.getElementById('quotaWaitTimes').textContent = timeParts.join(' • ');
      }

      const busy = orchestrator.phase !== 'idle' && orchestrator.phase !== 'awaiting_intervention';
      document.getElementById('statusBanner').classList.toggle('visible', busy && !isWaitingQuota);
      document.getElementById('statusText').textContent = orchestrator.liveActivity || orchestrator.phase;
      updateSendButtonState();

      renderTimeline(orchestrator);

      if (orchestrator.activeTask && orchestrator.activeTask.verdict && !orchestrator.activeTask.verdict.approved) {
        const v = orchestrator.activeTask.verdict;
        const revFam = (orchestrator.activeTask.reviewerFamily || 'sol').toUpperCase();
        document.getElementById('pillAskReviewer').textContent = '-> ' + revFam + ' (Ask)';
        document.getElementById('intHeadline').textContent =
          '[' + (v.max_gravity || 'high').toUpperCase() + '] ' + (v.rejection_headline || 'Issues caught');
        const listEl = document.getElementById('intIssuesList');
        listEl.innerHTML = (v.issues || []).map((iss) => {
          return '<div class="issue-item">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:3px;">' +
            '<span class="grav-badge grav-' + escapeHtml(iss.gravity) + '">' + escapeHtml(iss.gravity) + ' • ' + escapeHtml(iss.subcategory) + '</span>' +
            '<button class="link-btn file-jump-btn" data-file="' + escapeHtml(iss.file) + '" data-line="' + Number(iss.start_line || 1) + '">' +
            escapeHtml(iss.file) + ':' + Number(iss.start_line || 1) + '</button></div>' +
            '<div>' + renderInlineMarkdown(iss.why_it_matters) + '</div>' +
            '<div style="color:var(--muted);margin-top:3px;"><em>Fix:</em> ' + renderInlineMarkdown(iss.suggested_fix) + '</div>' +
            '</div>';
        }).join('');

        listEl.querySelectorAll('.file-jump-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            vscode.postMessage({
              type: 'openFileLine',
              file: btn.getAttribute('data-file'),
              line: Number(btn.getAttribute('data-line') || 1),
            });
          });
        });
      }
      updateInterventionVisibility();
    }

    function formatQuotaPoolLabel(poolId) {
      if (poolId === 'codex') return 'Codex';
      if (poolId === 'antigravity_claude') return 'Claude';
      if (poolId === 'antigravity_gemini') return 'Gemini';
      return String(poolId || 'unknown');
    }

    function formatWindowExclusions(win) {
      if (!win) return '';
      const parts = [];
      if (win.excludedUnknown > 0) parts.push(win.excludedUnknown + ' unknown');
      if (win.excludedResetOrMismatch > 0) parts.push(win.excludedResetOrMismatch + ' reset/mismatch');
      if (win.excludedIncreasing > 0) parts.push(win.excludedIncreasing + ' rising');
      return parts.join(', ');
    }

    function renderWindowMetric(label, win) {
      const hasMean = win && win.sampleCount > 0 && win.meanDeltaPct !== null && win.meanDeltaPct !== undefined;
      const valText = hasMean ? (Number(win.meanDeltaPct).toFixed(2) + ' pp') : 'No valid data';
      const subParts = ['n=' + Number(win ? win.sampleCount : 0)];
      if (win && win.zeroDeltaCount > 0) subParts.push(win.zeroDeltaCount + ' zero');
      const excl = formatWindowExclusions(win);
      if (excl) subParts.push('excl: ' + excl);
      return '<div class="quota-usage-win">' +
        '<div class="quota-usage-win-lbl">' + escapeHtml(label) + '</div>' +
        '<div class="quota-usage-win-val">' + escapeHtml(valText) + '</div>' +
        '<div class="quota-usage-win-sub">' + escapeHtml(subParts.join(' • ')) + '</div>' +
        '</div>';
    }

    function renderModelQuotaUsage(usage) {
      const container = document.getElementById('modelQuotaUsageContainer');
      if (!container) return;
      if (!usage) {
        container.innerHTML = '<div style="color:var(--muted);font-size:11.5px;">No quota turn measurements recorded yet.</div>';
        return;
      }

      const chunks = [];
      if (usage.available === false) {
        chunks.push(
          '<div class="quota-usage-warning">Overlap coordination unavailable — new quota attribution is skipped' +
          (usage.unavailableReason ? ' (' + escapeHtml(usage.unavailableReason) + ')' : '') +
          '.</div>'
        );
      }

      if (!usage.groups || usage.groups.length === 0) {
        chunks.push('<div style="color:var(--muted);font-size:11.5px;">No quota turn measurements recorded yet (begins at rollout, no backfill).</div>');
        container.innerHTML = chunks.join('');
        return;
      }

      const summaryParts = [
        'Records: ' + Number(usage.totalRecords || 0),
        'Excluded overlaps: ' + Number(usage.excludedOverlapTotal || 0),
      ];
      if (usage.activeInFlightCount > 0) summaryParts.push('In flight: ' + usage.activeInFlightCount);
      if (usage.incompleteRecordCount > 0) summaryParts.push('Incomplete: ' + usage.incompleteRecordCount);
      if (usage.corruptRecordCount > 0) summaryParts.push('Corrupt skipped: ' + usage.corruptRecordCount);
      if (usage.hasUnknownAccountScope) summaryParts.push('Account scope: conservative shared');
      chunks.push('<div class="quota-usage-note" style="margin-bottom:6px;">' + escapeHtml(summaryParts.join(' • ')) + '</div>');

      for (const g of usage.groups) {
        const effortText = g.effort ? g.effort : 'unknown';
        const tags = [g.roleLabel || g.role, 'effort: ' + effortText, formatQuotaPoolLabel(g.poolId)];
        if (g.isThrottlePlanner) tags.push('throttle');
        if (g.usedFallback) tags.push('fallback');

        const outcomeParts = [];
        if (g.providerErrorTurns > 0) outcomeParts.push('Errors: ' + g.providerErrorTurns);
        if (g.quotaRejectedTurns > 0) outcomeParts.push('Quota rejects: ' + g.quotaRejectedTurns);
        if (g.cancelledTurns > 0) outcomeParts.push('Cancelled: ' + g.cancelledTurns);
        if (g.inFlightTurns > 0) outcomeParts.push('In flight: ' + g.inFlightTurns);
        if (g.incompleteTurns > 0) outcomeParts.push('Incomplete: ' + g.incompleteTurns);

        const footParts = [
          'Successful turns: ' + Number(g.successTurns || 0),
          'Excluded overlaps: ' + Number(g.overlapExcludedTurns || 0),
        ];
        if (outcomeParts.length > 0) {
          footParts.push('Separate: ' + outcomeParts.join(', '));
        }

        chunks.push(
          '<div class="quota-usage-card">' +
            '<div class="quota-usage-head">' +
              '<span class="quota-usage-model">' + escapeHtml(g.modelId) + '</span>' +
              '<span class="pill">' + escapeHtml(formatQuotaPoolLabel(g.poolId)) + '</span>' +
            '</div>' +
            '<div class="quota-usage-meta">' + tags.map((t) => '<span class="pill">' + escapeHtml(t) + '</span>').join('') + '</div>' +
            '<div class="quota-usage-grid">' +
              renderWindowMetric('5h Mean (est.)', g.fiveHour) +
              renderWindowMetric('Weekly Mean (est.)', g.weekly) +
            '</div>' +
            '<div class="quota-usage-foot">' + escapeHtml(footParts.join(' • ')) + '</div>' +
          '</div>'
        );
      }

      container.innerHTML = chunks.join('');
    }

    function renderTelemetry() {
      if (!latestTelemetry) return;
      const s = latestTelemetry;
      document.getElementById('kpiCatchRate').textContent = s.solCatchRatePct + '%';
      document.getElementById('kpiOffloaded').textContent = String(s.codexReviewsOffloadedCount);
      document.getElementById('kpiFirstPass').textContent = s.firstPassApprovalRatePct + '%';
      document.getElementById('kpiOverrideRate').textContent = s.overrideFalsePositivePct + '%';
      const skippedEl = document.getElementById('kpiSkippedReviews');
      if (skippedEl) {
        const totalSkipped = s.completedWithoutReview || 0;
        const bySet = s.skippedBySetting || 0;
        const byAstra = s.skippedByAstra || 0;
        skippedEl.textContent = 'Completed without review: ' + totalSkipped +
          ' (setting: ' + bySet + ', Astra: ' + byAstra + ' — not counted as approvals)';
      }

      const maxGravCount = Math.max(
        1,
        s.gravityCounts.critical,
        s.gravityCounts.high,
        s.gravityCounts.medium,
        s.gravityCounts.low
      );
      const colors = {
        critical: '#ff3b30',
        high: '#f85149',
        medium: '#d29922',
        low: '#8b949e',
      };
      document.getElementById('gravityBars').innerHTML = ['critical', 'high', 'medium', 'low']
        .map((g) => {
          const count = s.gravityCounts[g] || 0;
          const pct = Math.round((count / maxGravCount) * 100);
          return '<div class="bar-row">' +
            '<span style="width:62px;text-transform:uppercase;font-size:10.5px;font-weight:600;">' + g + '</span>' +
            '<div class="bar-track"><div class="bar-fill" style="width:' + pct + '%;background:' + colors[g] + ';"></div></div>' +
            '<span style="width:26px;text-align:right;">' + count + '</span></div>';
        })
        .join('');

      renderModelQuotaUsage(s.modelQuotaUsage);

      const issuesEl = document.getElementById('caughtIssuesContainer');
      if (!s.recentCaughtIssues || s.recentCaughtIssues.length === 0) {
        issuesEl.innerHTML = '<div style="color:var(--muted);font-size:11.5px;">No issues logged yet.</div>';
      } else {
        issuesEl.innerHTML = s.recentCaughtIssues.slice(0, 12).map((iss) => {
          return '<div class="issue-item" style="margin-bottom:6px;">' +
            '<div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:3px;">' +
            '<span class="grav-badge grav-' + escapeHtml(iss.gravity) + '">' + escapeHtml(iss.gravity) + ' • ' + escapeHtml(iss.reviewerModel) + '</span>' +
            '<span style="font-size:10.5px;color:var(--muted);">' + escapeHtml(iss.file) + ':' + iss.startLine + (iss.userOverrode ? ' (overridden)' : '') + '</span></div>' +
            '<div>' + renderInlineMarkdown(iss.whyItMatters) + '</div></div>';
        }).join('');
      }

      const query = (document.getElementById('promptSearch').value || '').toLowerCase();
      const filteredPrompts = (s.recentSuccessfulPrompts || []).filter(
        (p) =>
          !query ||
          p.userPrompt.toLowerCase().includes(query) ||
          p.taskTitle.toLowerCase().includes(query)
      );

      const promptsEl = document.getElementById('successfulPromptsContainer');
      if (filteredPrompts.length === 0) {
        promptsEl.innerHTML = '<div style="color:var(--muted);font-size:11.5px;">No successful prompts archived yet.</div>';
      } else {
        promptsEl.innerHTML = filteredPrompts.map((p, idx) => {
          const badge = p.passedFirstTry ? '1st-Try' : 'Rev ' + p.revisionsNeeded + 'x';
          return '<div class="prompt-vault-card">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;">' +
            '<strong>' + escapeHtml(p.taskTitle) + '</strong>' +
            '<span class="pill">' + escapeHtml(badge + ' • ' + p.reviewerModel) + '</span></div>' +
            '<div style="font-size:12px;margin-bottom:6px;">' + renderInlineMarkdown(p.userPrompt) + '</div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;">' +
            '<details style="font-size:11px;color:var(--muted);flex:1;"><summary>View Helium spec & summary</summary>' +
            '<div style="margin-top:4px;"><strong>Helium objective:</strong> ' + renderInlineMarkdown(p.heliumObjective) + '</div>' +
            '<div style="margin-top:4px;"><strong>Summary:</strong> ' + renderMarkdown(p.approvedSummary) + '</div></details>' +
            '<button class="btn btn-secondary reuse-prompt-btn" data-idx="' + idx + '" style="padding:2px 7px;font-size:10.5px;margin-left:6px;">Reuse</button>' +
            '</div></div>';
        }).join('');

        promptsEl.querySelectorAll('.reuse-prompt-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const p = filteredPrompts[Number(btn.getAttribute('data-idx'))];
            if (!p) return;
            document.querySelector('.tab-btn[data-tab="chat"]').click();
            document.getElementById('promptInput').value = p.userPrompt;
            getActiveDraft().text = p.userPrompt;
            document.getElementById('promptInput').focus();
          });
        });
      }
    }

    function renderSessionsList() {
      if (!latestState) return;
      const sessions = latestState.savedSessions || [];
      const codexThreads = (latestState.codexThreads || []).filter((t) => !t.alreadyImported);
      const activeId = latestState.orchestrator.sessionId;
      const activeTitle = latestState.orchestrator.sessionTitle || 'New Chat';
      const activeWs = latestState.orchestrator.sessionWorkspacePath || latestState.workspacePath || '';
      const currentWs = latestState.workspacePath || '';

      document.getElementById('toggleSessionsBtn').textContent = 'Chats (' + sessions.length + (codexThreads.length ? '+' + codexThreads.length : '') + ')';
      document.getElementById('activeSessionTitle').textContent = activeTitle;

      const repoBadge = document.getElementById('activeSessionRepoBadge');
      if (activeWs) {
        const repoName = activeWs.split(/[\\\\/]/).pop() || activeWs;
        const isCurrent = Boolean(currentWs && activeWs === currentWs);
        repoBadge.style.display = 'inline-flex';
        repoBadge.className = 'pill ' + (isCurrent ? 'repo-badge-current' : 'repo-badge-other');
        repoBadge.textContent = isCurrent ? 'This Repo' : repoName;
        repoBadge.title = activeWs;
      } else {
        repoBadge.style.display = 'none';
      }

      const drawer = document.getElementById('sessionListDrawer');
      const parts = [];

      if (sessions.length > 0) {
        parts.push('<div style="font-size:10px;font-weight:700;text-transform:uppercase;color:var(--muted);padding:2px 2px 0;">AgentBridge Chats (Auto-Saved)</div>');
        parts.push(sessions.map((s) => {
          const isActive = s.sessionId === activeId;
          const badgeCls = s.isCurrentWorkspace ? 'pill repo-badge-current' : 'pill repo-badge-other';
          const badgeText = s.isCurrentWorkspace ? (s.workspaceName + ' • This Repo') : s.workspaceName;
          const when = new Date(s.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
          return '<div class="session-row ' + (isActive ? 'active-session' : '') + '" data-sid="' + escapeHtml(s.sessionId) + '">' +
            '<div style="min-width:0;flex:1;">' +
              '<div style="font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(s.title) + '</div>' +
              '<div style="display:flex;gap:5px;align-items:center;margin-top:3px;flex-wrap:wrap;">' +
                '<span class="' + badgeCls + '" title="' + escapeHtml(s.workspacePath) + '">' + escapeHtml(badgeText) + '</span>' +
                '<span style="font-size:10px;color:var(--muted);">' + s.messageCount + ' msgs • ' + escapeHtml(when) + '</span>' +
              '</div>' +
            '</div>' +
            '<button class="btn btn-secondary del-session-btn" data-sid="' + escapeHtml(s.sessionId) + '" style="padding:1px 6px;font-size:11px;" title="Delete saved chat">×</button>' +
          '</div>';
        }).join(''));
      }

      if (codexThreads.length > 0) {
        parts.push('<div style="font-size:10px;font-weight:700;text-transform:uppercase;color:var(--muted);padding:6px 2px 0;">Existing Codex Chats (Click to Continue)</div>');
        parts.push(codexThreads.map((t) => {
          const badgeCls = t.isCurrentWorkspace ? 'pill repo-badge-current' : 'pill repo-badge-other';
          const badgeText = t.isCurrentWorkspace ? (t.workspaceName + ' • This Repo') : t.workspaceName;
          const when = new Date(t.updatedAtIso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
          return '<div class="session-row codex-import-row" data-tid="' + escapeHtml(t.id) + '">' +
            '<div style="min-width:0;flex:1;">' +
              '<div style="font-size:11.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(t.title) + '</div>' +
              '<div style="display:flex;gap:5px;align-items:center;margin-top:3px;flex-wrap:wrap;">' +
                '<span class="' + badgeCls + '" title="' + escapeHtml(t.cwd) + '">' + escapeHtml(badgeText) + '</span>' +
                '<span style="font-size:10px;color:var(--muted);">Codex • ' + escapeHtml(when) + '</span>' +
              '</div>' +
            '</div>' +
          '</div>';
        }).join(''));
      }

      if (parts.length === 0) {
        drawer.innerHTML = '<div style="font-size:11px;color:var(--muted);padding:4px;">No chats yet. Start typing or click refresh.</div>';
        return;
      }

      drawer.innerHTML = parts.join('');

      drawer.querySelectorAll('.session-row[data-sid]').forEach((row) => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('.del-session-btn')) return;
          drawer.classList.remove('open');
          vscode.postMessage({ type: 'switchSession', sessionId: row.getAttribute('data-sid') });
        });
      });

      drawer.querySelectorAll('.del-session-btn').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: 'deleteSession', sessionId: btn.getAttribute('data-sid') });
        });
      });

      drawer.querySelectorAll('.codex-import-row').forEach((row) => {
        row.addEventListener('click', () => {
          drawer.classList.remove('open');
          vscode.postMessage({ type: 'importCodexThread', threadId: row.getAttribute('data-tid') });
        });
      });
    }

    let editingMemoryEntryId = null;

    function showProjectMemoryFeedback(ok, message) {
      const el = document.getElementById('projectMemoryFeedback');
      if (!el) return;
      if (!message) {
        el.style.display = 'none';
        el.textContent = '';
        return;
      }
      el.style.display = 'block';
      el.style.color = ok ? '#3fb950' : '#f85149';
      el.textContent = String(message);
    }

    function renderPromptsAndMemory() {
      if (!latestState) return;
      const listEl = document.getElementById('promptList');
      const prompts = latestState.prompts || [];
      listEl.innerHTML = prompts.map((p) =>
        '<div class="prompt-vault-card" style="margin-bottom:0;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
            '<strong style="font-size:12px;">' + escapeHtml(p.label) + '</strong>' +
            '<span class="pill">' + (p.customized ? 'customized' : 'default') + '</span>' +
          '</div>' +
          '<div style="display:flex;gap:5px;margin-top:6px;">' +
            '<button class="btn edit-prompt-btn" data-role="' + escapeHtml(p.role) + '" style="padding:3px 9px;font-size:11px;">Edit</button>' +
            (p.customized ? '<button class="btn btn-secondary reset-prompt-btn" data-role="' + escapeHtml(p.role) + '" style="padding:3px 9px;font-size:11px;">Reset to default</button>' : '') +
          '</div>' +
        '</div>'
      ).join('');
      listEl.querySelectorAll('.edit-prompt-btn').forEach((b) => b.addEventListener('click', () =>
        vscode.postMessage({ type: 'editPrompt', role: b.getAttribute('data-role') })));
      listEl.querySelectorAll('.reset-prompt-btn').forEach((b) => b.addEventListener('click', () =>
        vscode.postMessage({ type: 'resetPrompt', role: b.getAttribute('data-role') })));

      const pm = latestState.projectMemory || { resolved: false, workspacePath: null, entries: [], pendingProposals: [] };
      const scopeEl = document.getElementById('projectMemoryScope');
      const proposalsEl = document.getElementById('memoryProposalsBox');
      const memListEl = document.getElementById('projectMemoryList');
      const btnAdd = document.getElementById('btnAddMemory');
      const btnClear = document.getElementById('btnClearMemory');
      const inputText = document.getElementById('inputMemoryText');
      const catSel = document.getElementById('selMemoryCategory');

      const pmResolved = Boolean(pm.resolved && pm.workspacePath);
      if (scopeEl) {
        scopeEl.innerHTML = pmResolved
          ? 'Scoped to <code>' + escapeHtml(pm.workspacePath) + '</code>. Confirmed durable notes only; preserved across New Chat.'
          : 'No resolved workspace root — project memory is disabled and will not be injected.';
      }
      if (btnAdd) btnAdd.disabled = !pmResolved;
      if (btnClear) btnClear.disabled = !pmResolved || !pm.entries || pm.entries.length === 0;
      if (inputText) inputText.disabled = !pmResolved;
      if (catSel) catSel.disabled = !pmResolved;

      const catLabels = {
        requirement: 'Requirement',
        decision: 'Decision',
        convention: 'Convention',
        verification_command: 'Verification',
      };

      const pending = Array.isArray(pm.pendingProposals) ? pm.pendingProposals : [];
      if (proposalsEl) {
        if (pending.length === 0) {
          proposalsEl.innerHTML = '';
        } else {
          proposalsEl.innerHTML = pending.map((prop) =>
            '<div class="prompt-vault-card" style="margin-bottom:0;border-left:3px solid #e3b341;">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
                '<span class="pill">' + escapeHtml((catLabels[prop.category] || prop.category) + ' • pending confirmation') + '</span>' +
                '<span style="font-size:10px;color:var(--muted);">' + escapeHtml(prop.action || 'add') + '</span>' +
              '</div>' +
              '<div style="font-size:11.5px;margin-top:4px;line-height:1.4;">' + escapeHtml(prop.text) + '</div>' +
              (prop.reason ? '<div style="font-size:10.5px;color:var(--muted);margin-top:2px;">' + escapeHtml(prop.reason) + '</div>' : '') +
              '<div style="display:flex;gap:5px;margin-top:6px;">' +
                '<button class="btn confirm-mem-prop-btn" data-id="' + escapeHtml(prop.id) + '" style="padding:2px 8px;font-size:10.5px;">Confirm &amp; Save</button>' +
                '<button class="btn btn-secondary dismiss-mem-prop-btn" data-id="' + escapeHtml(prop.id) + '" style="padding:2px 8px;font-size:10.5px;">Dismiss</button>' +
              '</div>' +
            '</div>'
          ).join('');
          proposalsEl.querySelectorAll('.confirm-mem-prop-btn').forEach((b) => b.addEventListener('click', () =>
            vscode.postMessage({ type: 'confirmMemoryProposal', proposalId: b.getAttribute('data-id'), workspacePath: pm.workspacePath })));
          proposalsEl.querySelectorAll('.dismiss-mem-prop-btn').forEach((b) => b.addEventListener('click', () =>
            vscode.postMessage({ type: 'dismissMemoryProposal', proposalId: b.getAttribute('data-id') })));
        }
      }

      const entries = Array.isArray(pm.entries) ? pm.entries : [];
      if (memListEl) {
        if (!pmResolved) {
          memListEl.innerHTML = '';
        } else if (entries.length === 0) {
          memListEl.innerHTML = '<div style="color:var(--muted);font-size:11px;">No confirmed project memory entries yet for this workspace.</div>';
        } else {
          memListEl.innerHTML = entries.map((e) => {
            if (editingMemoryEntryId === e.id) {
              return '<div class="prompt-vault-card" style="margin-bottom:0;">' +
                '<div style="display:flex;gap:4px;margin-bottom:5px;">' +
                  '<select class="edit-mem-cat" data-id="' + escapeHtml(e.id) + '" style="width:110px;font-size:11px;">' +
                    '<option value="requirement"' + (e.category === 'requirement' ? ' selected' : '') + '>Requirement</option>' +
                    '<option value="decision"' + (e.category === 'decision' ? ' selected' : '') + '>Decision</option>' +
                    '<option value="convention"' + (e.category === 'convention' ? ' selected' : '') + '>Convention</option>' +
                    '<option value="verification_command"' + (e.category === 'verification_command' ? ' selected' : '') + '>Verification</option>' +
                  '</select>' +
                  '<input type="text" class="edit-mem-text" data-id="' + escapeHtml(e.id) + '" value="' + escapeHtml(e.text) + '" style="flex:1;font-size:11px;" />' +
                '</div>' +
                '<div style="display:flex;gap:5px;">' +
                  '<button class="btn save-mem-btn" data-id="' + escapeHtml(e.id) + '" style="padding:2px 8px;font-size:10.5px;">Save</button>' +
                  '<button class="btn btn-secondary cancel-mem-btn" style="padding:2px 8px;font-size:10.5px;">Cancel</button>' +
                '</div>' +
              '</div>';
            }
            return '<div class="prompt-vault-card" style="margin-bottom:0;">' +
              '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
                '<span class="pill">' + escapeHtml(catLabels[e.category] || e.category) + '</span>' +
                '<div style="display:flex;gap:4px;">' +
                  '<button class="btn btn-secondary edit-mem-btn" data-id="' + escapeHtml(e.id) + '" style="padding:1px 6px;font-size:10px;">Edit</button>' +
                  '<button class="btn btn-secondary del-mem-btn" data-id="' + escapeHtml(e.id) + '" style="padding:1px 6px;font-size:10px;">Delete</button>' +
                '</div>' +
              '</div>' +
              '<div style="font-size:11.5px;margin-top:4px;line-height:1.4;">' + escapeHtml(e.text) + '</div>' +
            '</div>';
          }).join('');
          memListEl.querySelectorAll('.edit-mem-btn').forEach((b) => b.addEventListener('click', () => {
            editingMemoryEntryId = b.getAttribute('data-id');
            renderPromptsAndMemory();
          }));
          memListEl.querySelectorAll('.del-mem-btn').forEach((b) => b.addEventListener('click', () =>
            vscode.postMessage({ type: 'deleteMemoryEntry', entryId: b.getAttribute('data-id'), workspacePath: pm.workspacePath })));
          memListEl.querySelectorAll('.cancel-mem-btn').forEach((b) => b.addEventListener('click', () => {
            editingMemoryEntryId = null;
            renderPromptsAndMemory();
          }));
          memListEl.querySelectorAll('.save-mem-btn').forEach((b) => b.addEventListener('click', () => {
            const id = b.getAttribute('data-id');
            const textInput = memListEl.querySelector('.edit-mem-text');
            const catInput = memListEl.querySelector('.edit-mem-cat');
            const nextText = textInput ? textInput.value.trim() : '';
            if (!nextText) return;
            editingMemoryEntryId = null;
            vscode.postMessage({
              type: 'updateMemoryEntry',
              entryId: id,
              category: catInput ? catInput.value : undefined,
              text: nextText,
              workspacePath: pm.workspacePath,
            });
          }));
        }
      }

      const m = latestState.orchestrator.memory || {};
      const row = (k, v) => '<div><span style="color:var(--muted);">' + escapeHtml(k) + ':</span> ' + v + '</div>';
      const taskHist = Array.isArray(m.taskHistory) ? m.taskHistory : [];
      const latestTaskLine = taskHist.length > 0
        ? escapeHtml(taskHist[0].title) + ' (<code>' + escapeHtml(taskHist[0].status) + '</code>' +
          (taskHist[0].interruptedByReload ? ', not auto-resumed' : '') +
          (taskHist[0].openFindingsCount > 0 ? ', ' + taskHist[0].openFindingsCount + ' open finding(s)' : '') +
          ')'
        : 'none in this chat';
      document.getElementById('memoryBox').innerHTML =
        row('Astra thread', m.astraThreadId ? '<code>' + escapeHtml(m.astraThreadId.slice(0, 13)) + '</code> (keeps full chat history)' : 'none yet — starts on first message') +
        (m.astraPromptStale ? row('Astra prompt', '<strong style="color:#e3b341;">edited — start a New Session to apply</strong>') : '') +
        row('Pending sync notes for Astra', String(m.pendingAstraSyncNotes || 0)) +
        row('Tasks in this chat', String(taskHist.length) + ' — latest: ' + latestTaskLine) +
        row('Helium conversation (current task)', m.heliumConversationId ? '<code>' + escapeHtml(m.heliumConversationId.slice(0, 13)) + '</code>' : 'none') +
        row('Reviewer conversation (current task)', m.reviewerConversationId ? '<code>' + escapeHtml(String(m.reviewerConversationId).slice(0, 13)) + '</code>' : 'none');
    }

    const addMemBtnEl = document.getElementById('btnAddMemory');
    if (addMemBtnEl) {
      addMemBtnEl.addEventListener('click', () => {
        const pm = latestState?.projectMemory;
        const textEl = document.getElementById('inputMemoryText');
        const catEl = document.getElementById('selMemoryCategory');
        const text = textEl ? textEl.value.trim() : '';
        if (!pm?.resolved || !pm.workspacePath || !text) return;
        vscode.postMessage({
          type: 'addMemoryEntry',
          workspacePath: pm.workspacePath,
          category: catEl ? catEl.value : 'requirement',
          text,
        });
        textEl.value = '';
      });
    }
    const clearMemBtnEl = document.getElementById('btnClearMemory');
    if (clearMemBtnEl) {
      clearMemBtnEl.addEventListener('click', () => {
        const pm = latestState?.projectMemory;
        if (!pm?.resolved || !pm.workspacePath) return;
        vscode.postMessage({
          type: 'clearProjectMemory',
          workspacePath: pm.workspacePath,
        });
      });
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'state') {
        latestState = msg;
        const activeSid = getCurrentSessionId();
        if (voiceDraftAnchor && voiceDraftAnchor.sessionId !== activeSid) {
          voiceDraftAnchor = null;
        }
        syncDraftToActiveSession(activeSid);
        renderState();
        renderSessionsList();
        renderPromptsAndMemory();
      } else if (msg.type === 'sendPromptResult') {
        const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const pending = pendingSendBySession.get(sid);
        if (!pending || pending.requestId !== msg.requestId) return;
        pendingSendBySession.delete(sid);
        const draft = getOrCreateDraft(sid);
        const isCurrent = sid === getCurrentSessionId();
        if (msg.ok === true) {
          draft.attachments = draft.attachments.filter((att) => !pending.attachmentIds.has(att.id));
          draft.error = null;
          if (draft.text === pending.textSnapshot) {
            draft.text = '';
          }
          if (isCurrent) {
            const input = document.getElementById('promptInput');
            if (input && input.value === pending.textSnapshot) {
              input.value = '';
            }
          }
        } else {
          draft.error = typeof msg.error === 'string' && msg.error.trim()
            ? msg.error.trim()
            : 'Failed to send message. Your draft and attachments were kept.';
        }
        if (isCurrent) {
          renderComposerAttachments();
        }
      } else if (msg.type === 'imagesPicked') {
        const targetSid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        if (targetSid !== getCurrentSessionId()) return;
        const draft = getOrCreateDraft(targetSid);
        const errs = Array.isArray(msg.errors) ? msg.errors.filter((x) => typeof x === 'string' && x.trim()) : [];
        const picked = Array.isArray(msg.attachments) ? msg.attachments : [];
        let totalBytes = draft.attachments.reduce((sum, a) => sum + Number(a.byteLength || 0), 0);
        for (const att of picked) {
          if (!att || (att.mimeType !== 'image/jpeg' && att.mimeType !== 'image/png')) continue;
          if (!BASE64_STRICT_RE.test(String(att.base64Data || ''))) continue;
          if (draft.attachments.length >= MAX_IMAGES_PER_MESSAGE) {
            errs.push('You can attach up to ' + MAX_IMAGES_PER_MESSAGE + ' images per message.');
            break;
          }
          const size = Number(att.byteLength || 0);
          if (size <= 0 || size > MAX_IMAGE_BYTES) continue;
          if (totalBytes + size > MAX_TOTAL_IMAGE_BYTES) {
            errs.push('Combined image size exceeds the maximum allowed ' + formatClientByteSize(MAX_TOTAL_IMAGE_BYTES) + ' per message.');
            break;
          }
          draft.attachments.push({
            id: typeof att.id === 'string' && att.id ? att.id : 'img-' + (++attachIdSeq) + '-' + Date.now(),
            name: sanitizeClientFilename(att.name, att.mimeType),
            mimeType: att.mimeType,
            byteLength: size,
            width: Number(att.width || 0),
            height: Number(att.height || 0),
            base64Data: att.base64Data,
          });
          totalBytes += size;
        }
        draft.error = errs.length > 0 ? errs.join(' ') : null;
        renderComposerAttachments();
      } else if (msg.type === 'telemetry') {
        latestTelemetry = msg.summary;
        renderTelemetry();
      } else if (msg.type === 'copyTimelineMessageResult') {
        handleCopyTimelineMessageResult(msg);
      } else if (msg.type === 'codeBlockActionResult') {
        handleCodeBlockActionResult(msg);
      } else if (msg.type === 'projectMemoryResult') {
        showProjectMemoryFeedback(Boolean(msg.ok), msg.message || '');
      } else if (msg.type === 'voiceState') {
        const prevPhase = latestVoiceState?.phase;
        latestVoiceState = msg.voice || null;
        if (latestVoiceState?.phase === 'setup_required' && prevPhase !== 'setup_required' && prevPhase !== 'installing') {
          voiceSetupPanelDismissed = false;
        }
        renderVoiceState();
      } else if (msg.type === 'voiceMeter') {
        const m = msg.meter;
        if (
          m &&
          latestVoiceState?.phase === 'recording' &&
          m.requestId === latestVoiceState.requestId &&
          m.sessionId === getCurrentSessionId()
        ) {
          latestVoiceState.level = m.level;
          latestVoiceState.elapsedMs = m.elapsedMs;
          setVoiceMeterUi(m.level, m.elapsedMs);
        }
      } else if (msg.type === 'voiceTranscript') {
        const tr = msg.transcript;
        const activeSid = getCurrentSessionId();
        if (!tr || !tr.text || tr.sessionId !== activeSid) return;
        if (voiceDraftAnchor && voiceDraftAnchor.sessionId !== activeSid) {
          voiceDraftAnchor = null;
          return;
        }
        const input = document.getElementById('promptInput');
        if (input) {
          const currentVal = String(input.value || '');
          let start = typeof input.selectionStart === 'number' ? input.selectionStart : currentVal.length;
          let end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
          // Preserve edits made during recording/transcription: only reuse the saved selection
          // if the draft text is unchanged since dictation started.
          if (voiceDraftAnchor && currentVal === voiceDraftAnchor.valueSnapshot) {
            start = voiceDraftAnchor.start;
            end = voiceDraftAnchor.end;
          }
          const next = insertDictatedText(currentVal, start, end, tr.text);
          input.value = next.value;
          getOrCreateDraft(activeSid).text = next.value;
          if (typeof input.focus === 'function') input.focus();
          if (typeof input.setSelectionRange === 'function') {
            input.setSelectionRange(next.caret, next.caret);
          }
        }
        voiceDraftAnchor = null;
        const langNote = tr.language ? ' (' + tr.language + ')' : '';
        showVoiceNotice('Dictation inserted' + langNote + ' — review and press Send.');
      } else if (msg.type === 'voiceCommandToggle') {
        // Switch to Conversation tab and snapshot composer caret for keyboard toggle.
        const convTab = document.querySelector('.tab-btn[data-tab="chat"]');
        if (convTab && typeof convTab.click === 'function') convTab.click();
        captureVoiceDraftAnchor(msg.sessionId || getCurrentSessionId());
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
