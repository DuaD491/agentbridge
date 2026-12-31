# AgentBridge (Astra • Helium • Sonnet / Neon / Sol)

> **Download v0.6.0:** **[agentbridge-0.6.0.vsix (Direct Download)](https://github.com/DuaD491/agentbridge/releases/download/v0.6.0/agentbridge-0.6.0.vsix)** · **[GitHub Releases](https://github.com/DuaD491/agentbridge/releases)** · [Install from VSIX](https://github.com/DuaD491/agentbridge#1-install-from-a-vsix)

## Why AgentBridge?

**Get more out of the AI subscriptions you’re already paying for.**

If you already use **Codex** and **Google Antigravity**, AgentBridge lets you reserve **GPT-6.3 Astra** for reasoning, architecture, and planning while offloading implementation to **Gemini Helium** and independent verification to **Claude Sonnet** (or other available reviewers), reducing Codex consumption.

![VS Code window showing the AgentBridge sidebar with Conversation, Logs & Stats, Routing, and Prompts tabs, live quota pills, welcome view, prompt box, and Send button.](docs/screenshots/03-first-launch.png)

*AgentBridge sidebar in VS Code with live quota pills, reviewer routing preview, and single-thread conversation. (Current builds rename the fourth tab to **Prompts & Memory** and add image-picker and microphone buttons beside **Send**.)*

| Stage | Default Model | Provider | Focus |
| :--- | :--- | :--- | :--- |
| **Planning** | GPT-6.3 Astra | Codex | Reasoning, architecture, and implementation spec |
| **Implementation** | Gemini Helium | Antigravity | Workspace edits and test runs |
| **Verification** *(optional)* | Claude Sonnet *(or Neon / Sol)* | Antigravity / Codex | Independent review of changes and Git delta |

- **Independent review** — Optional third-pass checks catch issues before you accept changes, or skip when disabled or unnecessary.
- **Automatic quota failover** — Shifts across available reviewer and coding pools based on live quotas, or waits until reset when pools are exhausted.
- **Local voice & image input** — Dictate offline with local Whisper and paste (`Ctrl+V` / `Cmd+V`) or pick JPEG/PNG screenshots directly into the composer.
- **Customization & shared memory** — Edit role prompts (`astra.md`, `helium.md`, shared `reviewer.md`), reviewer priority order, and workspace-scoped project memory.
- **Single conversation** — Plan, implement, review, and iterate in one VS Code thread without copying context between tools.

```mermaid
flowchart TD
    U["Your Request"] --> A["Plan: GPT-6.3 Astra"]
    A --> H["Implement & Test: Gemini Helium"]
    H --> R{"Review enabled & needed?"}
    R -- "No (skip)" --> Done["Final Summary"]
    R -- "Yes" --> V["Review: Sonnet / Neon / Sol"]
    V -- "Approve" --> Done
    V -- "Reject" --> H
    V -. "Intervene" .-> A
    Done -. "Follow-up / Intervene" .-> A
```

## Getting Started Tutorial

### 1. Install from a VSIX

Download **[`agentbridge-0.6.0.vsix`](https://github.com/DuaD491/agentbridge/releases/download/v0.6.0/agentbridge-0.6.0.vsix)** directly, or browse the **[GitHub Releases](https://github.com/DuaD491/agentbridge/releases)** page.

1. Open the **Extensions** view in VS Code.
2. Click the **Views and More Actions (`...`)** menu at the top of the Extensions sidebar and select **Install from VSIX...**.
3. Choose the downloaded `agentbridge-0.6.0.vsix` package, or install from a terminal:

   ```bash
   code --install-extension agentbridge-0.6.0.vsix
   ```

4. Ensure the **Codex** and **Antigravity (`agy`)** CLIs are installed and signed in (or set explicit paths in `agentbridge.codexPath` / `agentbridge.agyPath`).

### 2. Open the Sidebar

Click the **AgentBridge** icon in the Activity Bar (or run **AgentBridge: Focus Conversation** from the Command Palette). As shown in the overview screenshot at the top of this README, the sidebar opens with four tabs (**Conversation**, **Logs & Stats**, **Routing**, and **Prompts & Memory**), live quota pills, a preview of the active reviewer, and the **Usage Monitor** button. Click **+ New** to start a fresh conversation.

### 3. Configure Routing and Optional Review

Open the **Routing** tab to enable or disable independent review, select the reviewer strategy and thinking effort, and arrange the reviewer priority order with the Up/Down buttons.

> **Note:** These Routing screenshots show a **customized** reviewer priority order (**Sonnet → Sol → Neon**) and predate the throttle planner and voice dictation dropdowns. The default priority order is **Sonnet → Neon → Sol** (`["sonnet", "neon", "sol"]`).

<p>
  <img src="docs/screenshots/10-reviewer-priority.png" alt="Routing tab showing Enable review pass checked, Reviewer Strategy set to Auto Sonnet to Sol to Neon, thinking effort medium, and the customized priority order with up and down controls." width="460">
  <br>
  <em>Enable review and arrange reviewers in your preferred order (customized order shown: Sonnet → Sol → Neon).</em>
</p>

Scroll further down in **Routing** to select the Codex fallback reviewer model (**Sol**), **Astra** model and planning effort (capped at `high`), **Helium** model, auto-approval for Helium edits/tests, and (in the current build) Astra shared-reserve throttle and local Whisper dictation settings.

<p>
  <img src="docs/screenshots/09a-routing.png" alt="Lower Routing panel with dropdowns for Codex fallback reviewer model Sol, Astra model and planning effort, Helium model, and auto-approve checkbox." width="460">
  <br>
  <em>Choose models for planning, implementation, and fallback review.</em>
</p>

### 4. Send a Request (Typing, Voice, or Images)

In the **Conversation** tab, type your task in the prompt box and press **Send** (or `Ctrl+Enter` / `Cmd+Enter`).

<p>
  <img src="docs/screenshots/04-user-request.png" alt="Conversation composer with a prepared task manager request asking for input validation, Node.js tests, a README, and independent review, above the Send button." width="460">
  <br>
  <em>Prepared request in the composer (earlier build before the image-picker and microphone buttons were added beside Send).</em>
</p>

#### Local Whisper Voice Dictation

Voice dictation runs fully offline on CPU (`int8`) with no API key, no cloud upload, and no model weights bundled in the VSIX.

- **Prerequisites & first-use setup**: Requires **Workspace Trust** and **Python 3** with `venv` (on WSL/Linux: `sudo apt update && sudo apt install -y python3 python3-venv`). Nothing downloads at startup. Clicking the microphone button for the first time checks your environment and prompts for confirmation before creating an isolated virtualenv and model cache in `globalStorageUri/voice/` with pinned `faster-whisper` (`1.2.1`) packages (`tiny` ~530 MB, default `base` ~600 MB, `small` ~940 MB on disk).
- **Start / Stop / Cancel**: Click the microphone button beside **Send** (or run **AgentBridge: Toggle Voice Dictation**) to start recording—watch the indicator, elapsed timer, and live amplitude meter—then click **Stop** (or the mic again) to transcribe locally. Press `Escape` or run **AgentBridge: Cancel Voice Dictation** to cancel recording, loading, or transcription and release the microphone immediately.
- **Edit before sending**: Recognized text is inserted at your caret/selection with sensible spacing (preserving any draft or edits made while transcribing). It stays editable and is **never** sent automatically until you click **Send**.
- **Language & model settings**: Configure in VS Code Settings or under **Local Voice Dictation (Whisper)** in the **Routing** tab:
  - `agentbridge.voiceLanguage`: `auto` *(default)*, `en`, or `de`
  - `agentbridge.voiceModel`: `tiny`, `base` *(default)*, or `small`
  - `agentbridge.voiceMaxDurationSeconds`: `15`–`300` *(default `180`)*
  - `agentbridge.voiceSource`: optional explicit microphone source name (e.g., `RDPSource`)
- **Windows / WSL & platform support**:
  - **Windows + WSL2 (WSLg)**: Uses PulseAudio (`parec` / `pactl`, preferring `RDPSource`). Install utilities with `sudo apt install pulseaudio-utils` if missing, confirm `pactl list short sources` lists `RDPSource`, and check **Windows Settings → Privacy & Security → Microphone** (run `wsl --shutdown` if WSLg audio stops responding).
  - **Linux**: Uses PulseAudio (`parec` / `pactl`) or ALSA (`arecord`).
  - **Native Windows / macOS**: Uses `ffmpeg` (DirectShow on Windows, AVFoundation on macOS via `brew install ffmpeg`).
  - **Remote non-WSL hosts**: Require a working local `PULSE_SERVER` audio bridge; typed chat always remains available.

#### JPEG & PNG Image Attachments

- **Attach**: Focus the **Conversation** composer and press **Ctrl+V** (**Cmd+V** on macOS) to paste clipboard JPEG/JPG or PNG images (normal text paste keeps working). When a clipboard provides paths or no image data (common in some remote/WSL setups), click the **image picker** button beside the microphone and **Send** button to choose `.jpg`, `.jpeg`, or `.png` files via VS Code's native dialog.
- **Drafts & limits**: Attached images appear as removable thumbnail previews and are never sent automatically. Send text + images, image only, or text only via **Send** or `Ctrl+Enter` (`Cmd+Enter`), alongside voice dictation if desired. Limits: up to **4 images** per message, **5 MB** per image, **12 MB** combined, and **4096×4096 px** max.

### 5. What Happens After You Click Send

1. **Astra (Planning)** reads your request and emits a structured handoff containing Helium's implementation spec and whether independent review is needed.
2. **Helium (Implementation)** applies workspace edits and runs tests through Antigravity's native CLI harness (`agy`).
3. **Independent Review (Optional)** runs when **Enable review pass** is checked and Astra requests review (or Helium reports broader or riskier changes than planned). AgentBridge picks the first eligible reviewer in your configured order based on live quotas and reserve floors, verifies the implementation and Git delta, and produces the verdict. When review is skipped, Helium writes the final summary directly and the run is tracked separately from approvals.
4. **Quota Handling & Follow-ups**: If a provider pool hits quota, AgentBridge fails over to an eligible pool when possible or shows a **Waiting for Quota** banner with **Retry Now** and **Cancel**. Send follow-up messages anytime in the same thread.

### 6. Monitor Usage and Bottlenecks

Click **Usage Monitor** in the sidebar (or click the `Codex % • Sonnet % • Gemini %` status bar pill) to open the dashboard with 5-hour and weekly quota bars, reset countdowns, burn-pace ratios, the detected active bottleneck, and the routing preview for the next review.

![Active AI Usage and Bottleneck Manager dashboard showing quota bars for Codex, Antigravity Claude, and Antigravity Gemini, reset windows, active bottleneck warning, and next-review routing preview.](docs/screenshots/11-usage-monitor.png)

*See which provider pool is limiting the workflow and which reviewer is routed next.*

### 7. Check Analytics & Estimated Quota per Turn

Open **Logs & Stats** to inspect error catch rate, Codex offloaded reviews, first-pass approval rate, user override rate, skipped reviews (counted separately from approvals), and caught issues by severity. In the current build, scroll down to **Estimated Quota per Turn** for mean 5-hour and weekly percentage-point (`pp`) consumption per successful turn grouped by model, role, effort, and pool (with valid sample counts and cross-window overlap exclusions).

<p>
  <img src="docs/screenshots/12-analytics.png" alt="Logs and Stats tab with summary cards for error catch rate, Codex offload, first-pass approval, and user override rate, skipped-review counter, and caught issues by severity bar chart." width="520">
  <br>
  <em>Review outcomes and issue severity at a glance (earlier build before the Estimated Quota per Turn section).</em>
</p>

### 8. Customize Role Prompts & Shared Project Memory

Open **Prompts & Memory** to edit or reset the three role prompt files independently: **Astra** (`astra.md`), **Helium** (`helium.md`), and the shared provider-neutral **Reviewer** (`reviewer.md`) used by **Sonnet**, **Neon**, and **Sol** across reviews, revisions, fallback, and read-only follow-ups. Below the prompt cards, **Shared Project Memory** stores confirmed durable requirements, decisions, conventions, and verification commands for the current workspace root (preserved across **New Chat**). Saved prompt edits apply on the next run (**Astra** picks up edits when a new session starts), and the structured JSON handoff contract is enforced separately.

> **Note:** The screenshot below shows the **previous layout** with separate **Sol**, **Sonnet**, and **Neon** prompt cards before they were consolidated into one shared **Reviewer** prompt (`reviewer.md`) and before **Shared Project Memory** was added below it.

<p>
  <img src="docs/screenshots/13-prompts.png" alt="Previous Prompts tab layout with role cards and Edit buttons for Astra, Helium, Sol, Sonnet, and Neon." width="460">
  <br>
  <em>Previous layout showing separate reviewer prompts (now consolidated into Astra, Helium, and shared Reviewer in Prompts &amp; Memory).</em>
</p>

## Features & Architecture

VS Code Extension orchestrating **Codex App Server** and **Antigravity's native harness**, with **Active AI Usage & Bottleneck Management**, **quota-aware failover & resumption**, and **safe Markdown chat rendering**:

1. **Astra (`gpt-6.3-astra` in Codex)** — Main conversation partner & planner. Understands your request and emits a structured JSON handoff specifying Helium's implementation spec, review decision, and completion summary instructions (Astra's own planning effort is controlled by `agentbridge.astraEffort`, default `medium`, capped at `high`). Even when `astra.md` is customized, the immutable `high` effort cap and review policy are appended at runtime without modifying your file on disk.
   - **Configurable throttle planner (`agentbridge.astraThrottleMode`, `agentbridge.astraThrottleModel`, `agentbridge.astraThrottleEffort`)**:
     - When shared Codex quota reaches either existing reserve threshold — **`agentbridge.codexSharedReserve5hPct`** (default `25%`) or **`agentbridge.codexSharedReserveWeeklyPct`** (default `20%`) — while Codex is still usable, Astra defaults to **`gpt-6.2-sol`** at **`high`** effort (`alternate_model` mode) for conversation and planning, including replanning and quota-wait retries. Primary **`gpt-6.3-astra`** (`medium` by default) is restored on the next eligible turn once both windows recover above their reserve floors.
     - Switch **`agentbridge.astraThrottleMode`** to **`lower_effort`** in VS Code settings or the sidebar **Routing** tab to retain the previous behavior of lowering the primary Astra model's effort to `low`.
     - **Shared quota & recovery**: Primary Astra, the throttle planner, and Sol reviewer all share the same Codex quota pool — the alternate planner is not a separate pool and is not marked as an Antigravity fallback. Unknown Codex quota readings never trigger the switch, and confirmed exhaustion or blocked Codex continues to use the existing quota-recovery flow (read-only Antigravity fallback or Waiting for Quota).
     - **Safe model validation & ceiling**: Throttle planner choices use discovered Codex models and respect the hard `high` effort ceiling (`low` / `medium` / `high` only). If the configured throttle model is unavailable, exceeds `high`, or supports no allowed effort, AgentBridge records a clear reason and falls back safely to the primary Astra model at `low` effort.
     - **Independence**: These settings and sidebar controls are completely independent of reviewer settings (including `agentbridge.solModel` and `agentbridge.reviewerEffort`) and remain active even when independent review is disabled. Astra's planning instructions, JSON schema, read-only permissions, thread context, and pending sync notes are preserved across both switch and return.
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
   - **Reload limitation**: Waiting-for-quota timers and in-memory pending stage-resume state do **not** survive a VS Code window reload or extension host restart. Saved chat history, pending Astra sync notes on disk, and partial workspace edits are preserved, and you can send a follow-up message after reloading to continue.
5. **Safe Markdown Chat Rendering & Stable Timeline State**:
   - Chat timeline entries (including collapsed Astra plans, Helium reports, loaded session history, reviewer verdicts, and inline notes) render via a locally bundled `markdown-it` parser (`dist/markdown.js`).
   - Supports headings, paragraphs, bold/italics, nested lists, blockquotes, inline code, fenced code blocks, safe links (`http:`, `https:`, `mailto:`, `#anchor`), and GFM tables with horizontal scrolling styled for VS Code themes and narrow sidebars.
   - Raw HTML is disabled, unsafe URI schemes (`javascript:`, `vbscript:`, `data:`, `command:`, `vscode:`, `file:`, protocol-relative `//`) are blocked, and Markdown images are never rendered as `<img>` tags. The webview CSP stays strictly scoped to `default-src 'none'; img-src data:;` solely for local composer attachment previews, preserving offline operation. Original Markdown remains stored verbatim.
   - Timeline updates reconcile entries incrementally by ID so expanded/collapsed disclosures (agent passes, usage routing reasons, optional notes) and your scroll reading position stay intact per session across live status, quota, and message refreshes, while still auto-following when already at the bottom.
6. **Code Block Terminal Actions (Copy, Paste/Stage, Run)**:
   - Every code block in chat messages (including expanded passes, restored history, and new messages) displays a compact **Copy** button that copies the exact code without Markdown fences via the VS Code clipboard API.
   - Clearly identified executable shell snippets (`bash`, `sh`, `zsh`, `shell`/`shellscript`, `powershell`/`pwsh`/`ps1`/`ps`, `cmd`/`bat`/`batch`/`dos`) also show **Paste** (or **Stage** for multiline) and **Run** (or **Run all** / **Preview & Run** for multi-command, multiline, or risky/ambiguous blocks).
   - **Safety & host validation**: Actions resolve strictly in the extension host by `(sessionId, itemId, blockIndex)` — arbitrary command strings from the webview are never accepted. Copy and Paste never submit commands (trailing newlines are stripped on Paste, and multiline snippets open a local editable staging preview so embedded newlines cannot auto-submit). Hidden control sequences (ANSI escapes, control chars, bidi overrides, zero-width chars) are blocked. **Run** requires Workspace Trust, checks shell compatibility without silently substituting another shell, previews and confirms multiline/chained/ambiguous blocks in a modal dialog, and avoids injecting into unrelated or busy terminals (reusing only idle AgentBridge-managed terminals matching the shell and workspace folder, or opening a new compatible one). Unmarked code, terminal transcripts, and non-shell blocks remain copy-only.
7. **Clickable Workspace File References**:
   - Relative Markdown links (targeting paths such as `src/file.ts:12`), local `file:///` Markdown references (with optional `#L42` anchors), inline backtick paths (`src/webview/sidebarProvider.ts:173`), and unambiguous plain text paths (`README.md`, `src/extension.ts:12`, `C:\repo\src\app.ts:42`, escaped/encoded spaces, `#L42` / `#L42C5` / `:line:col` anchors) render as inert, escaped buttons that open the target in VS Code at the requested line and column.
   - Code blocks, shell snippets, external URLs (`http:`, `https:`, `mailto:`), domains, and version numbers are not linkified. All file targets are validated in the extension host via VS Code document APIs and restricted to real files inside open workspace folders (blocking traversal, encoded traversal, symlink escapes, UNC paths, remote `file://` hosts, and unsafe URI schemes like `command:` / `vscode:` / `javascript:`). Multi-root workspaces prefer the active session's folder when ambiguous and prompt with a Quick Pick if multiple matches remain.
8. **Popup Active Usage & Bottleneck Monitor**:
   - Click the live VS Code status bar pill (`Codex % • Sonnet % • Gemini %`) or **Usage Monitor** button in the sidebar to open the full dashboard showing 5h & weekly gauges, reset countdowns, burn-pace ratios, session tracking, bottleneck breakdown, and the dynamic routing audit log.
9. **Local Whisper Voice Dictation (Privacy & Runtime Details)**:
   - See [Local Whisper Voice Dictation](#local-whisper-voice-dictation) for setup, controls, settings, and platform prerequisites.
   - **Privacy & safety**: Capture starts only on explicit user action in a trusted workspace (`Workspace Trust`), stays bounded in memory as 16 kHz mono `s16le` PCM, streams directly to the packaged helper over `stdin` (no temp audio files on disk), never logs or persists raw audio or draft transcripts, and releases the microphone immediately on stop, cancel, timeout, failure, webview hide/disposal, session switch, or deactivation. Executables are resolved strictly from trusted system locations outside workspace folders.
   - **Isolation & compatibility**: Packages install strictly into `globalStorageUri/voice/` with pinned versions (no global installs, no API keys, no model weights in the VSIX). Remote non-WSL extension hosts without a local `PULSE_SERVER` bridge will not silently capture from a remote machine.
10. **Shared Project Memory & Bounded Task History**:
    - **Two-layer memory design** (single visible chat):
      - **Project memory (`globalStorageUri/project-memory.json`)**: Bounded durable notes scoped by canonical workspace root (`path.resolve()` + `fs.realpathSync()` when present). Stores only confirmed durable **requirements**, **architecture decisions**, **conventions**, and **verification commands**. Drafts, telemetry, raw transcripts, speculative agent findings, arbitrary repo text, secrets, and transient results are never stored or promoted automatically.
      - **Task history (inside `chat-sessions.json`)**: Bounded per-session `taskRecords` capturing the current request, acceptance criteria, decisions, changed files, test evidence with explicit provenance (`helium_reported` vs `not_run`), prior review findings with statuses (`open`, `addressed_claimed`, `resolved`, `overridden`, `superseded`), and Helium's fixes across planning, implementation, review, and intervention boundaries.
    - **Managing project memory**: Open **Prompts & Memory** to inspect the active workspace scope, add/edit/delete entries, clear memory for the current workspace, or **Confirm & Save** / **Dismiss** optional structured `agentbridge-memory` proposals from agents. Proposals are never injected into prompts until explicitly confirmed. Secret-like strings (API keys, private key blocks, bearer tokens, credential assignments) are refused.
    - **Legacy reviewer prompt migration**: On first startup without `reviewer.md`, existing legacy files (`sol.md`, `sonnet.md`, `neon.md`) are preserved untouched: a single distinct customization carries forward automatically, while conflicting customizations default `reviewer.md` to the neutral prompt and surface a one-time notice naming the legacy files.
    - **Scoping, New Chat & reload isolation**: Memory scope is resolved at dispatch using the actual task workspace root (multi-root safe); if workspace identity is unresolved, no project memory is injected. **New Chat** preserves only workspace-level project memory and clears task history and pending proposals. Restoring a saved session after reload preserves task records for explicit related follow-ups, marks in-flight tasks as `interrupted`, and never auto-resumes interrupted jobs.
    - **Cross-agent continuity & provenance**: Astra receives project memory plus task overview and user decisions; Helium receives requirements, implementation history, and actionable reviewer feedback; every reviewer (Codex Sol, Antigravity Sonnet/Neon, quota failover, revisions, follow-ups, and expired threads) receives acceptance criteria, prior findings and statuses, Helium's fixes, and fresh diff/test evidence. All stored context is framed as quoted historical data subordinate to current user instructions and role boundaries — a remembered approval never substitutes for inspecting the latest workspace evidence.
    - **Astra default planning guidance**: Default `astra.md` allows read-only repo inspection, encourages reasonable reversible assumptions (asking clarifying questions when ambiguity changes scope or creates meaningful risk), and favors concise outcome-based delegation without guessing files or prescribing routine implementation details. Saved custom `astra.md` prompts remain untouched on disk while still enforcing the review policy and `high` effort ceiling.
11. **Estimated Quota Consumption per Turn & Multi-Window Overlap Exclusion**:
    - **What it shows**: In **Logs & Stats** under **Estimated Quota per Turn**, AgentBridge displays estimated mean **5-hour** and **weekly** quota consumption in **percentage points (pp)** per successful turn, grouped by actual dispatched model, role (primary and throttle planners, replans/escalations, Helium coding and fallbacks, each reviewer, and follow-ups), effective effort where known, and provider pool. Valid sample counts (`n`) are shown per window alongside excluded overlap counts and a clear no-data state. Provider failures, quota rejections, cancellations, and incomplete runs are kept strictly separate from successful means.
    - **Metadata-only export**: The existing telemetry export includes `modelQuotaUsage` (aggregate summary plus metadata-only records). The usage journal (`globalStorageUri/usage-journal/`) never stores account secrets, prompts, diffs, workspace paths, or raw transcripts.
    - **Cross-window overlap handling**: Each attempt atomically writes its own per-attempt sidecar record (unique ID, bounded retention) instead of relying on the process-local `sql.js` export. An observation interval is published **before** prerequisite quota reads and finalized **after** post-call readings. At aggregation time, **both** overlapping same-pool attempts are excluded — including when the other attempt failed, cancelled, returned unknown readings, or remained unfinished/in flight — while different pools continue to be measured in parallel. If overlap coordination is unavailable, attribution is skipped without blocking execution. Model calls are never locked or serialized.
    - **Estimated semantics & measurement rules**: Fresh, uncached, non-coalesced before/after readings are taken per pool (bypassing `getQuotaSnapshot()` coalescing and synthetic fallback percentages). Each quota window (5h and weekly) is validated independently: unknown/invalid, mismatched, reset-crossing, and increasing-remaining readings are excluded, while legitimate `0 pp` deltas are retained. Values are **shared-pool estimates**, not exact per-model billing — provider rounding, precision limits, and delayed reporting can affect deltas. Collection begins at rollout with no inferred backfill.
    - **Coordination scope & limits**: Overlap exclusion covers **same-host VS Code windows** running this build and sharing the same extension global storage directory. It does **not** observe activity from separate hosts, other VS Code profiles, older AgentBridge builds without the sidecar journal, or external CLI sessions (`codex` / `agy` run outside AgentBridge). When account identity is unavailable from provider responses, same-pool attempts are conservatively grouped as potentially sharing the same account.
12. **Pasted & Picked JPEG/PNG Image Attachments (Validation, Routing & Privacy)**:
    - See [JPEG & PNG Image Attachments](#jpeg--png-image-attachments) for attaching images and size limits.
    - **Draft scoping & validation**: Draft text and attachments are scoped per chat session, preserved through state refreshes and validation errors, guarded against duplicate sends while decoding, and cleared only after host acceptance. Only valid **JPEG** and **PNG** content is accepted — both the webview and extension host validate magic bytes, declared MIME type, and binary header dimensions (`IHDR` / `SOF`). Clipboard or webview paths are never trusted as authority to read files.
    - **Model routing & quota safety**: Validated images are forwarded transiently in memory as `data:` URLs via Codex `app-server` `turn/start` (`{ type: "image", url: "data:image/...;base64,..." }`) to image-capable primary or throttle Codex planners (checked via `inputModalities`). If a reserve throttle planner is text-only while primary Astra supports images, AgentBridge uses the image-capable primary planner for that turn. If no Codex planner supports images, sending fails clearly without dropping the draft or attachments. Because Antigravity CLI fallback (`agy`) is text-only, image turns never silently fall back to text-only planning — when Codex quota is exhausted, AgentBridge enters **Waiting for Quota** while retaining the transient images in memory for retry (and clears them on completion, cancellation, session switch, reload, or disposal). For coding delegations, Astra is instructed to describe the relevant visual details in the text task brief for Helium and the reviewer.
    - **Privacy & security**: Sent timeline entries display metadata-only attachment chips (filename, format, dimensions, size) without embedding raw image data or `<img>` tags in Markdown. Image bytes are never written to session JSON, project memory, telemetry, command-line arguments, or logs. The webview CSP stays tightly scoped (`default-src 'none'; img-src data:;`) strictly for local composer previews, and Markdown images remain blocked.

## Testing in an Extension Development Host

Build and verify locally without modifying your installed extension:

```bash
npm run typecheck
npm test
npm run build
```

Then open this folder in VS Code and press **F5** (or run `code --extensionDevelopmentPath=.`) to launch an isolated Extension Development Host window for live testing.

Run `npm run package` to build a local VSIX. The illustrated tutorial is available on GitHub. To keep the package lightweight, the VSIX excludes screenshot files and includes a direct link to the illustrated GitHub guide.
