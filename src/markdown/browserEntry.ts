import {
  extractCodeBlocks,
  isLikelyLocalFileLink,
  isSafeHref,
  renderSafeInlineMarkdown,
  renderSafeMarkdown,
} from './markdownRenderer.js';

(globalThis as unknown as Record<string, unknown>).AgentBridgeMarkdown = {
  isSafeHref,
  isLikelyLocalFileLink,
  extractCodeBlocks,
  renderSafeMarkdown,
  renderSafeInlineMarkdown,
};
