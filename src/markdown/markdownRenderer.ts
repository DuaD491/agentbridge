import MarkdownIt from 'markdown-it';

const SAFE_PROTOCOL_RE = /^(?:https?|mailto):/i;
const SAFE_LANG_RE = /^[a-zA-Z0-9_-]{1,32}$/;

/**
 * Strict allowlist for Markdown link targets.
 * Blocks javascript:, vbscript:, data:, command:, vscode:, file:, blob:,
 * protocol-relative (//) URLs, and whitespace/control-char obfuscation.
 */
export function isSafeHref(rawHref: string): boolean {
  if (typeof rawHref !== 'string') return false;
  // Strip ASCII whitespace & control characters before inspecting scheme
  const normalized = rawHref.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!normalized) return false;
  if (normalized.startsWith('//')) return false;
  // Relative anchor links (#section) are safe inside the document
  if (normalized.startsWith('#')) return true;
  return SAFE_PROTOCOL_RE.test(normalized);
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function createMarkdownParser(): MarkdownIt.MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: false,
    typographer: false,
    breaks: true,
    xhtmlOut: false,
  });

  // Ensure raw HTML stays disabled and links are validated strictly.
  md.validateLink = (url: string): boolean => isSafeHref(url);

  // Open safe external links without giving the target window access.
  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const hrefIdx = token.attrIndex('href');
    if (hrefIdx >= 0 && token.attrs) {
      const href = String(token.attrs[hrefIdx][1]);
      if (!isSafeHref(href)) {
        token.attrs.splice(hrefIdx, 1);
      } else {
        token.attrSet('target', '_blank');
        token.attrSet('rel', 'noopener noreferrer');
      }
    }
    return defaultLinkOpen(tokens, idx, options, env, self);
  };

  // Prevent remote or data-URI image loading (CSP is default-src 'none').
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx];
    const alt = escapeHtmlText(token.content || 'image');
    const src = String(token.attrGet('src') || '');
    if (isSafeHref(src) && !/^mailto:/i.test(src.trim())) {
      return `<a href="${escapeHtmlAttr(src)}" target="_blank" rel="noopener noreferrer">[image: ${alt}]</a>`;
    }
    return `<span class="md-blocked-img">[image: ${alt}]</span>`;
  };

  // Wrap GFM tables for horizontal scrolling inside narrow VS Code sidebars.
  md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table class="md-table">';
  md.renderer.rules.table_close = () => '</table></div>';

  // Render fenced code blocks safely with sanitized language class.
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    const rawInfo = (token.info || '').trim();
    const langToken = rawInfo.split(/\s+/)[0] || '';
    const langClass = SAFE_LANG_RE.test(langToken) ? ` class="language-${escapeHtmlAttr(langToken)}"` : '';
    const code = escapeHtmlText(token.content);
    return `<pre class="md-code-block"><code${langClass}>${code}</code></pre>\n`;
  };

  md.renderer.rules.code_block = (tokens, idx) => {
    const code = escapeHtmlText(tokens[idx].content);
    return `<pre class="md-code-block"><code>${code}</code></pre>\n`;
  };

  return md;
}

const markdownParser = createMarkdownParser();

export function renderSafeMarkdown(markdown: string): string {
  if (!markdown) return '';
  return markdownParser.render(String(markdown));
}

export function renderSafeInlineMarkdown(markdown: string): string {
  if (!markdown) return '';
  return markdownParser.renderInline(String(markdown));
}
