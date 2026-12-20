import assert from 'node:assert/strict';
import test from 'node:test';
import {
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
