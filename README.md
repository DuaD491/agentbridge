# AgentBridge (Astra • Helium • Sonnet / Neon / Sol)

VS Code Extension orchestrating a seamless single-conversation coding pipeline across **Codex App Server** and **Antigravity's native harness**, with **Active AI Usage & Bottleneck Management**, **quota-aware failover & resumption**, and **safe Markdown chat rendering**:

1. **Astra (`gpt-6.3-astra` in Codex)** — Main conversation partner & planner. Understands your request and emits a structured JSON handoff specifying Helium's implementation spec, review decision, and completion summary instructions (Astra's own planning effort is controlled by `agentbridge.astraEffort`, capped at `high`). Even when `astra.md` is customized, the immutable `high` effort cap and review policy are appended at runtime without modifying your file on disk.
2. **Helium (`gemini-helium-high` in Antigravity)** — Executes code changes and runs tests inside your workspace using Antigravity's native CLI harness (`agy`).
3. **Optional Review Pass, Reviewer Thinking Effort & Configurable Reviewer Priority (`agentbridge.reviewPassEnabled`, `agentbridge.reviewerEffort`, `agentbridge.reviewerPriorityOrder`)**:
   - **Reviewer thinking effort** (`agentbridge.reviewerEffort`, choices: `low`, `medium`, `high`, default: `medium`, synchronized with the sidebar Routing tab dropdown):
     - Applies across **all** reviewer families (Sonnet, Neon, Sol), including pinned reviewers, fallback, follow-ups, revisions, retries, and routing previews — overriding Astra's suggested review effort.
     - Missing or invalid values normalize to `medium`, and above-high tiers clamp to the `high` ceiling.
     - Antigravity catalog selection prefers any verified model matching the requested tier over hardcoded model IDs (including Neon High) and avoids silently escalating to a higher tier. Existing quota-driven reductions (e.g., throttling Sol `high -> medium` at shared Codex reserve) still apply.
     - When a provider/model has fixed effort or lacks an exact variant, compatible routing is used and the actual model capabilities are reported honestly in UI labels, routing reasons, timeline summaries, and telemetry.
     - Disabled alongside the other reviewer controls when review is off, while preserving your selected value. Astra planning effort and Helium coding effort remain independent.
   - **Enable review pass** checkbox (default: enabled, synchronized between the sidebar Routing tab and VS Code settings):
     - When **disabled**, independent review is always skipped (overriding Astra), reviewer settings stay visibly inactive without losing your preferences, and **Helium** (including any coding fallback) writes the final user-facing summary directly.
     - When **enabled**, **Astra** emits a structured review decision (`review_needed` + `review_reason`) and keeps `sol_verification` populated. Astra defaults to requiring review and skips only narrow, straightforward low-risk edits or a single small, isolated feature. If Helium reports broader or riskier work than planned while review is enabled, independent review runs automatically.
     - Skipped reviews are tracked separately as `completed_no_review` (recording whether skipped by setting or Astra and why) and never count as approvals, rejections, or overrides.
   - **Reviewer priority order** (default: `["sonnet", "neon", "sol"]`, editable via accessible Up/Down controls in the sidebar or `agentbridge.reviewerPriorityOrder` in VS Code settings):
     - Polls live **5-hour and weekly quota windows** from both `codex app-server` (`account/rateLimits/read`) and Antigravity (`agy usage --json`).
     - In `auto` mode, evaluates eligible families strictly in your configured order while preserving quota availability, reserve floors, conservation protections, verified model catalogs, and the `high` effort ceiling.
     - Explicit reviewer pins remain first preference and fall back across your configured priority order when unavailable or exhausted.
     - Default tiers: **Claude Sonnet 5.5 (`claude-sonnet-5-5-low/medium/high`)**, **Gemini Neon (`gemini-4-neon-low/medium/high`)**, and **Codex Sol (`gpt-6.2-sol`)**. Above-high model variants (`xhigh` / `max`) are excluded from automatic Astra planning and reviewer selection (including pinned reviewer families), failing over cleanly if a family only exposes above-cap variants.
4. **Quota-Aware Failover, Waiting & Resumption**:
   - Detects explicit provider quota/rate-limit errors from Codex RPC/failed turns and Antigravity CLI stderr/result/status while ignoring ordinary failures, cancellations, and incidental quota text in successful responses.
   - Tracks temporarily blocked pools across roles that share them (Codex: Astra + Sol; Antigravity Gemini: Helium + Neon; Antigravity Claude: Sonnet + fallback models), even when a cached usage snapshot is stale. Unknown usage readings are not treated as confirmed exhaustion.
   - **Reviewer failover**: Fails over across Sonnet, Neon, and Sol (including exhausted pinned strategies) using the same completed Helium result and Git delta without rerunning Helium or double-counting reviews. Only models confirmed in the live `agy models` catalog are dispatched for Antigravity fallback/review routes (never unverified hardcoded IDs); if the catalog has not been verified yet, recovery waits rather than guessing model IDs.
   - **Helium failover**: When Helium's pool hits quota, switches to an alternative discovered coding model in a **different** non-exhausted Antigravity pool with identical permissions, preserves the original Git baseline and partial changes, and supplies continuation context instructing inspection of existing changes. Quota-failed Helium output is never fed into verification as a completed implementation.
   - **Astra failover**: Uses a strictly read-only (`allowDocEdits: false`) structured Antigravity planning route only when it preserves the delegation JSON schema and context (excluding any fallback planner that violates the contract); otherwise pauses for Codex recovery.
   - **Telemetry**: Records the actual provider and model for reviews (`sol_reviews` / `routing_decisions`), coding runs (`helium_runs`), and planning/follow-up turns (`agent_turns` / `agentTurns` in exported telemetry bundles) without inflating verification review counters.
   - **Waiting for quota**: When no compatible pool remains for an interrupted stage (including follow-up interventions), the UI displays a **Waiting for Quota** banner with the affected agent, reason, next retry / provider reset time (respecting both 5h and weekly windows and bounded exponential backoff when reset times are missing), **Retry Now**, and **Cancel** controls. When eligible again, only the interrupted stage resumes automatically.
   - **Reload limitation**: Waiting-for-quota timers and in-memory pending stage-resume state do **not** survive a VS Code window reload or extension host restart. Saved chat history, unsent Astra sync notes on disk, and partial workspace edits are preserved, and you can send a follow-up message after reloading to continue.
5. **Safe Markdown Chat Rendering & Stable Timeline State**:
   - Chat timeline entries (including collapsed Astra plans, Helium reports, loaded session history, reviewer verdicts, and inline notes) render via a locally bundled `markdown-it` parser (`dist/markdown.js`).
   - Supports headings, paragraphs, bold/italics, nested lists, blockquotes, inline code, fenced code blocks, safe links (`http:`, `https:`, `mailto:`, `#anchor`), and GFM tables with horizontal scrolling styled for VS Code themes and narrow sidebars.
   - Raw HTML is disabled, unsafe URI schemes (`javascript:`, `vbscript:`, `data:`, `command:`, `vscode:`, `file:`, protocol-relative `//`) are blocked, and images are never loaded as `<img>` tags so the webview CSP (`default-src 'none'`) and offline operation are preserved. Original Markdown remains stored verbatim.
   - Timeline updates reconcile entries incrementally by ID so expanded/collapsed disclosures (agent passes, usage routing reasons, optional notes) and your scroll reading position stay intact per session across live status, quota, and message refreshes, while still auto-following when already at the bottom.
6. **Popup Active Usage & Bottleneck Monitor**:
   - Click the live VS Code status bar pill (`Codex % • Sonnet % • Gemini %`) or **Usage Monitor** button in the sidebar to open the full dashboard showing 5h & weekly gauges, reset countdowns, burn-pace ratios, session tracking, bottleneck breakdown, and the dynamic routing audit log.

## Testing in an Extension Development Host

Build and verify locally without modifying your installed extension:

```bash
npm run typecheck
npm test
npm run build
```

Then open this folder in VS Code and press **F5** (or run `code --extensionDevelopmentPath=.`) to launch an isolated Extension Development Host window for live testing.
