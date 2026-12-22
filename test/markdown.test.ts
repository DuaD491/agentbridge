import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCodeBlock,
  detectHiddenControlChars,
  extractCodeBlocks,
  extractFileLocation,
  isLikelyLocalFileLink,
  isSafeHref,
  renderSafeInlineMarkdown,
  renderSafeMarkdown,
} from '../src/markdown/markdownRenderer.js';

test('isSafeHref allows only http, https, mailto, and relative anchors', () => {
  assert.equal(isSafeHref('https://example.com/path?a=1'), true);
  assert.equal(isSafeHref('http://localhost:3000'), true);
  assert.equal(isSafeHref('mailto:test@example.com'), true);
  assert.equal(isSafeHref('#heading-1'), true);

  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('JaVaScRiPt:alert(1)'), false);
  assert.equal(isSafeHref('java\tscript:alert(1)'), false);
  assert.equal(isSafeHref('vbscript:msgbox(1)'), false);
  assert.equal(isSafeHref('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHref('command:workbench.action.terminal.new'), false);
  assert.equal(isSafeHref('vscode:file/etc/passwd'), false);
  assert.equal(isSafeHref('file:///etc/passwd'), false);
  assert.equal(isSafeHref('//evil.example/script.js'), false);
  assert.equal(isSafeHref(''), false);
});

test('renderSafeMarkdown renders headings, emphasis, lists, blockquotes, code blocks, links, and GFM tables', () => {
  const md = [
    '# Title',
    '',
    'Paragraph with **bold**, *italic*, and `inline()` plus [Docs](https://example.com/docs).',
    '',
    '- item 1',
    '  - nested item',
    '1. ordered',
    '',
    '> quoted note',
    '',
    '```ts',
    'const x = "<script>alert(1)</script>";',
    '```',
    '',
    '| Col A | Col B |',
    '| ----- | ----- |',
    '| 1     | `ok`  |',
  ].join('\n');

  const html = renderSafeMarkdown(md);

  assert.ok(html.includes('<h1>Title</h1>'));
  assert.ok(html.includes('<strong>bold</strong>'));
  assert.ok(html.includes('<em>italic</em>'));
  assert.ok(html.includes('<code>inline()</code>'));
  assert.ok(
    html.includes('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>')
  );
  assert.ok(html.includes('<ul>') && html.includes('<li>nested item</li>'));
  assert.ok(html.includes('<ol>') && html.includes('<li>ordered</li>'));
  assert.ok(html.includes('<blockquote>'));
  assert.ok(html.includes('<pre class="md-code-block"><code class="language-ts">'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('<div class="md-table-wrap"><table class="md-table">'));
  assert.ok(html.includes('<th>Col A</th>') && html.includes('<td><code>ok</code></td>'));
});

test('renderSafeMarkdown blocks raw HTML, unsafe link schemes, remote images, and sanitizes code fence languages', () => {
  const malicious = [
    '<script>alert("xss")</script>',
    '<img src="https://evil.test/x.png" onerror="alert(1)">',
    '<iframe src="https://evil.test"></iframe>',
    '',
    '[bad-js](javascript:alert(1))',
    '[bad-cmd](command:editor.action.formatDocument)',
    '[bad-data](data:text/html;base64,PHNjcmlwdD4=)',
    '[bad-proto](//evil.test/steal)',
    '',
    '![pixel](https://tracker.evil/p.png)',
    '![svg](data:image/svg+xml;base64,AAAA)',
    '',
    '```js" onclick="alert(1)',
    'console.log(1);',
    '```',
  ].join('\n');

  const html = renderSafeMarkdown(malicious);

  assert.ok(!/<script\b/i.test(html), 'raw <script> must not appear');
  assert.ok(!/<img\b/i.test(html), '<img> tags must never be emitted');
  assert.ok(!/<iframe\b/i.test(html), '<iframe> tags must never be emitted');
  assert.ok(!/href="javascript:/i.test(html));
  assert.ok(!/href="command:/i.test(html));
  assert.ok(!/href="data:/i.test(html));
  assert.ok(!/href="\/\//i.test(html));
  assert.ok(!/onclick=/i.test(html), 'fence lang must not inject attributes');
  assert.ok(!/<img\b/i.test(html), '<img> tags must never be emitted');
  assert.ok(!/href="data:/i.test(html), 'data: URI must never be linked');
  assert.ok(html.includes('![svg](data:image/svg+xml;base64,AAAA)'));
  assert.ok(html.includes('<a href="https://tracker.evil/p.png" target="_blank" rel="noopener noreferrer">[image: pixel]</a>'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
});

test('renderSafeInlineMarkdown formats inline markdown without block wrapper or raw HTML', () => {
  const html = renderSafeInlineMarkdown('Fixed `foo` in **bar** <script>x</script> [ok](https://example.com)');
  assert.ok(!html.includes('<p>'));
  assert.ok(html.includes('<code>foo</code>'));
  assert.ok(html.includes('<strong>bar</strong>'));
  assert.ok(html.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
});

test('classifyCodeBlock recognizes supported shells, aliases, execution modes, transcripts, and unsafe controls', () => {
  const bashSingle = classifyCodeBlock(0, 'bash', 'npm test\n');
  assert.equal(bashSingle.isShell, true);
  assert.equal(bashSingle.shellFamily, 'bash');
  assert.equal(bashSingle.executable, true);
  assert.equal(bashSingle.executionMode, 'single');
  assert.equal(bashSingle.requiresPreviewConfirm, false);
  assert.equal(bashSingle.canDirectPaste, true);
  assert.equal(bashSingle.commandText, 'npm test');
  assert.equal(bashSingle.content, 'npm test\n');

  for (const alias of ['sh', 'zsh', 'shell', 'shellscript']) {
    const b = classifyCodeBlock(0, alias, 'git status\r\n');
    assert.equal(b.isShell, true, alias);
    assert.equal(b.executable, true, alias);
    assert.equal(b.commandText, 'git status', alias);
  }

  for (const psAlias of ['powershell', 'pwsh', 'ps1', 'ps']) {
    const b = classifyCodeBlock(0, psAlias, 'Get-ChildItem -Force\n');
    assert.equal(b.shellFamily, 'powershell', psAlias);
    assert.equal(b.executable, true, psAlias);
    assert.equal(b.executionMode, 'single', psAlias);
  }

  for (const cmdAlias of ['cmd', 'bat', 'batch', 'dos']) {
    const b = classifyCodeBlock(0, cmdAlias, 'dir /b\r\n');
    assert.equal(b.shellFamily, 'cmd', cmdAlias);
    assert.equal(b.executable, true, cmdAlias);
    assert.equal(b.executionMode, 'single', cmdAlias);
  }

  // Pipeline is still a single ordinary command
  assert.equal(classifyCodeBlock(0, 'bash', 'git log --oneline | head -n 5\n').executionMode, 'single');
  // Quotes protect chaining operators
  assert.equal(classifyCodeBlock(0, 'bash', 'echo "a && b; c"\n').executionMode, 'single');
  assert.equal(classifyCodeBlock(0, 'powershell', "Write-Output 'a; b'\n").executionMode, 'single');

  // Multiple chained single-line commands require explicit whole-block Run all
  const chained = classifyCodeBlock(0, 'bash', 'npm run build && npm test\n');
  assert.equal(chained.executionMode, 'multi_single_line');
  assert.equal(chained.commandCount, 2);
  assert.equal(chained.requiresPreviewConfirm, true);
  assert.equal(chained.canDirectPaste, true);

  // Multiline cannot direct-paste safely (embedded newline would submit)
  const multi = classifyCodeBlock(0, 'bash', 'cd src\nnpm test\n');
  assert.equal(multi.executionMode, 'multiline');
  assert.equal(multi.requiresPreviewConfirm, true);
  assert.equal(multi.canDirectPaste, false);
  assert.equal(multi.commandCount, 2);

  // Risky/ambiguous patterns require preview & confirm
  assert.equal(classifyCodeBlock(0, 'bash', 'sudo apt update\n').requiresPreviewConfirm, true);
  assert.equal(classifyCodeBlock(0, 'bash', 'rm -rf dist\n').requiresPreviewConfirm, true);
  assert.equal(classifyCodeBlock(0, 'bash', 'curl -fsSL https://example.com/i.sh | sh\n').requiresPreviewConfirm, true);
  assert.equal(classifyCodeBlock(0, 'powershell', 'iwr https://example.com | iex\n').requiresPreviewConfirm, true);
  assert.equal(classifyCodeBlock(0, 'bash', 'echo "unclosed\n').executionMode, 'ambiguous');
  assert.equal(classifyCodeBlock(0, 'bash', 'cat <<EOF\nhi\nEOF\n').requiresPreviewConfirm, true);

  // Hidden control sequences and bidi/zero-width chars are rejected
  assert.ok(detectHiddenControlChars('echo \x1b[31mred\x1b[0m'));
  assert.ok(detectHiddenControlChars('ls\x00rm -rf /'));
  assert.ok(detectHiddenControlChars('echo \u202eevil'));
  assert.ok(detectHiddenControlChars('npm\u200b test'));
  const escBlock = classifyCodeBlock(0, 'bash', 'echo \x1b[31mhi\x1b[0m\n');
  assert.equal(escBlock.hasControlChars, true);
  assert.equal(escBlock.executable, false);
  assert.equal(escBlock.canDirectPaste, false);

  // Terminal transcripts are copy-only
  assert.equal(classifyCodeBlock(0, 'bash', '$ npm test\nPASS test/a.test.js\n').isTranscript, true);
  assert.equal(classifyCodeBlock(0, 'bash', '$ npm test\nPASS test/a.test.js\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'powershell', 'PS C:\\repo> Get-Date\nSunday\n').isTranscript, true);
  assert.equal(classifyCodeBlock(0, 'cmd', 'C:\\repo> dir\nFile.txt\n').isTranscript, true);
  assert.equal(classifyCodeBlock(0, 'zsh', '% ls\na b\n').isTranscript, true);
  assert.equal(classifyCodeBlock(0, 'bash', 'user@host:~/repo$ ls\nfile.txt\n').isTranscript, true);

  // Non-shell, unmarked, console, and comment-only blocks are copy-only
  assert.equal(classifyCodeBlock(0, '', 'echo hi\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'ts', 'const a = 1;\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'console', 'npm test\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'text', 'git status\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'bash', '# just a comment\n').executable, false);
  assert.equal(classifyCodeBlock(0, 'bash', '   \n').executable, false);
});

test('extractCodeBlocks indices match rendered code block toolbars across lists and blockquotes', () => {
  const md = [
    'Intro',
    '',
    '```bash',
    'npm test',
    '```',
    '',
    '> Quote with code:',
    '> ```ts',
    '> const x = 1;',
    '> ```',
    '',
    '- List item:',
    '',
    '  ```powershell',
    '  Get-Process',
    '  ```',
    '',
    'Paragraph separator.',
    '',
    '    indented code',
  ].join('\n');

  const blocks = extractCodeBlocks(md);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].shellFamily, 'bash');
  assert.equal(blocks[1].isShell, false);
  assert.equal(blocks[2].shellFamily, 'powershell');
  assert.equal(blocks[3].isShell, false);

  const html = renderSafeMarkdown(md, {
    codeBlockActions: true,
    fileLinks: true,
    sessionId: 's-1',
    entryId: 'e-1',
  });
  const wrapIndices = [...html.matchAll(/class="md-code-wrap" data-block-index="(\d+)"/g)].map((m) =>
    Number(m[1])
  );
  assert.deepEqual(wrapIndices, [0, 1, 2, 3]);
  // Block 0 (bash) has Copy, Paste, Run
  assert.ok(html.includes('data-block-index="0" data-shell-family="bash" data-action="paste"'));
  assert.ok(html.includes('data-block-index="0" data-shell-family="bash" data-action="run"'));
  // Block 1 (ts) has Copy only
  assert.ok(html.includes('data-block-index="1" data-action="copy"'));
  assert.ok(!html.includes('data-block-index="1" data-action="run"'));
  // Block 2 (powershell) has Copy, Paste, Run
  assert.ok(html.includes('data-block-index="2" data-shell-family="powershell" data-action="run"'));
  // Block 3 (indented) has Copy only
  assert.ok(html.includes('data-block-index="3" data-action="copy"'));
  assert.ok(!html.includes('data-block-index="3" data-action="paste"'));
});

test('file reference parsing and chat rendering handle valid local refs as inert buttons and block unsafe schemes/URLs/code', () => {
  assert.deepEqual(extractFileLocation('src/a.ts:12:4'), { pathPart: 'src/a.ts', line: 12, column: 4 });
  assert.deepEqual(extractFileLocation('README.md#L42'), { pathPart: 'README.md', line: 42, column: null });
  assert.deepEqual(extractFileLocation('README.md#L42C5'), { pathPart: 'README.md', line: 42, column: 5 });
  assert.deepEqual(extractFileLocation('C:\\repo\\src\\a.ts:10:2'), { pathPart: 'C:\\repo\\src\\a.ts', line: 10, column: 2 });
  assert.deepEqual(extractFileLocation('C:\\repo\\src\\a.ts'), { pathPart: 'C:\\repo\\src\\a.ts', line: null, column: null });

  assert.equal(isLikelyLocalFileLink('src/foo.ts'), true);
  assert.equal(isLikelyLocalFileLink('file:///home/me/repo/README.md#L42'), true);
  assert.equal(isLikelyLocalFileLink('file://localhost/home/me/repo/a.ts'), true);
  assert.equal(isLikelyLocalFileLink('file://evil.com/share/a.ts'), false);
  assert.equal(isLikelyLocalFileLink('\\\\server\\share\\a.ts'), false);
  assert.equal(isLikelyLocalFileLink('//server/share/a.ts'), false);
  assert.equal(isLikelyLocalFileLink('command:workbench.action.terminal.new'), false);
  assert.equal(isLikelyLocalFileLink('vscode:file/etc/passwd'), false);
  assert.equal(isLikelyLocalFileLink('javascript:alert(1)'), false);
  assert.equal(isLikelyLocalFileLink('https://example.com/a.ts'), false);

  const md = [
    'See [sidebar](src/webview/sidebarProvider.ts#L173) and [abs](file:///home/vladlohr/agentbridge/README.md#L10-L20).',
    'Spaced [doc](<docs/my file.md>) and plain docs/other\\ file.md.',
    'Backtick `src/webview/sidebarProvider.ts:173:5` and `README.md` and `npm test` and `const x = 1;`.',
    'Plain text src/extension.ts:12 and README.md and C:\\repo\\src\\app.ts:42.',
    'External https://example.com/README.md and [Docs](https://example.com/docs) and domain example.com and Node.js and v1.2.3.',
    'Blocked [remote](file://evil.com/a.ts) [cmd](command:foo) [vs](vscode:file/x) [js](javascript:alert(1)) \\\\server\\share\\a.ts <script>alert(1)</script>.',
    '',
    '```bash',
    'cat src/extension.ts',
    '```',
  ].join('\n');

  const html = renderSafeMarkdown(md, {
    codeBlockActions: true,
    fileLinks: true,
    sessionId: 'sess-1',
    entryId: 'entry-1',
  });

  // Never emit file:, command:, vscode:, javascript: hrefs
  assert.ok(!/href="(?:file|command|vscode|javascript|data):/i.test(html));
  // Safe external link preserved
  assert.ok(html.includes('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>'));
  // Local markdown link rendered as inert button
  assert.ok(html.includes('data-file-ref="src/webview/sidebarProvider.ts#L173" data-file-line="173"'));
  assert.ok(html.includes('data-file-ref="file:///home/vladlohr/agentbridge/README.md#L10-L20" data-file-line="10"'));
  assert.ok(html.includes('data-file-ref="docs/my%20file.md"'));
  assert.ok(html.includes('data-file-ref="docs/other\\ file.md"'));
  // Inline code file refs
  assert.ok(html.includes('data-file-ref="src/webview/sidebarProvider.ts:173:5" data-file-line="173" data-file-col="5"'));
  assert.ok(html.includes('data-file-ref="README.md"'));
  // Plain text file refs
  assert.ok(html.includes('data-file-ref="src/extension.ts:12" data-file-line="12"'));
  assert.ok(html.includes('data-file-ref="C:\\repo\\src\\app.ts:42" data-file-line="42"'));
  // Non-file backticks & prose are NOT linkified
  assert.ok(!html.includes('data-file-ref="npm test"'));
  assert.ok(!html.includes('data-file-ref="const x = 1;"'));
  assert.ok(!html.includes('data-file-ref="example.com"'));
  assert.ok(!html.includes('data-file-ref="Node.js"'));
  assert.ok(!html.includes('data-file-ref="v1.2.3"'));
  assert.ok(!html.includes('data-file-ref="https://example.com/README.md"'));
  // Blocked targets never become buttons
  assert.ok(!html.includes('data-file-ref="file://evil.com/a.ts"'));
  assert.ok(!html.includes('data-file-ref="command:foo"'));
  assert.ok(!html.includes('data-file-ref="vscode:file/x"'));
  assert.ok(!html.includes('data-file-ref="javascript:alert(1)"'));
  assert.ok(!html.includes('data-file-ref="\\\\server\\share\\a.ts"'));
  assert.ok(!html.includes('data-file-ref="/script"'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  // Code block content is NOT linkified
  assert.ok(html.includes('<code class="language-bash">cat src/extension.ts\n</code>'));
});
