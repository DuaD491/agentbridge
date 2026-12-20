import {
  isSafeHref,
  renderSafeInlineMarkdown,
  renderSafeMarkdown,
} from './markdownRenderer.js';

(globalThis as unknown as Record<string, unknown>).AgentBridgeMarkdown = {
  isSafeHref,
  renderSafeMarkdown,
  renderSafeInlineMarkdown,
};
