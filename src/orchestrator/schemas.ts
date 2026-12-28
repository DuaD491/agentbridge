import type {
  AstraDelegation,
  AstraEffort,
  AstraThrottleMode,
  AstraTurnOutput,
  GitWorkspaceDelta,
  HeliumRunResult,
  ReviewerEffort,
} from '../types.js';

export const ASTRA_ALLOWED_EFFORTS: readonly AstraEffort[] = ['low', 'medium', 'high'] as const;
export const ASTRA_THROTTLE_MODES: readonly AstraThrottleMode[] = [
  'alternate_model',
  'lower_effort',
] as const;
export const DEFAULT_ASTRA_THROTTLE_MODE: AstraThrottleMode = 'alternate_model';
export const DEFAULT_ASTRA_THROTTLE_MODEL = 'gpt-6.2-sol';
export const DEFAULT_ASTRA_THROTTLE_EFFORT: AstraEffort = 'high';
export const REVIEWER_ALLOWED_EFFORTS: readonly ReviewerEffort[] = ['low', 'medium', 'high'] as const;

const ABOVE_HIGH_EFFORT_RE = /^(?:x[\s_-]*high|extra[\s_-]*high|max)$/i;
const ABOVE_HIGH_MODEL_ID_RE = /(?:^|[-_\s.])(?:x[\s_-]*high|extra[\s_-]*high|max)(?:$|[-_\s.])/i;
const ABOVE_HIGH_MODEL_NAME_RE =
  /(?:\b(?:x[\s_-]*high|extra[\s_-]*high|max)\b|\((?:x[\s_-]*high|extra[\s_-]*high|max)\))/i;

export function isAboveHighEffort(effort: unknown): boolean {
  if (typeof effort !== 'string') return false;
  return ABOVE_HIGH_EFFORT_RE.test(effort.trim());
}

/**
 * Runtime ceiling for Astra's own reasoning effort and any verification effort Astra requests.
 * Lower tiers ("low", "medium") and "high" pass through; above-high tiers clamp to "high".
 */
export function clampAstraEffort(effort: unknown): AstraEffort {
  if (typeof effort !== 'string') return 'medium';
  const lower = effort.trim().toLowerCase();
  if (lower === 'low') return 'low';
  if (lower === 'medium') return 'medium';
  if (lower === 'high' || isAboveHighEffort(lower)) return 'high';
  return 'medium';
}

/**
 * Normalizes the Astra reserve throttle mode.
 * Missing or unrecognized values default to "alternate_model".
 */
export function normalizeAstraThrottleMode(mode: unknown): AstraThrottleMode {
  if (typeof mode === 'string' && mode.trim().toLowerCase() === 'lower_effort') {
    return 'lower_effort';
  }
  return DEFAULT_ASTRA_THROTTLE_MODE;
}

/**
 * Normalizes the Astra throttle planner effort to "low", "medium", or "high".
 * Missing, empty, or invalid values default to "high"; above-high tiers clamp to "high".
 */
export function normalizeAstraThrottleEffort(effort: unknown): AstraEffort {
  if (typeof effort !== 'string' || !effort.trim()) return DEFAULT_ASTRA_THROTTLE_EFFORT;
  const lower = effort.trim().toLowerCase();
  if (lower === 'low') return 'low';
  if (lower === 'medium') return 'medium';
  if (lower === 'high' || isAboveHighEffort(lower)) return 'high';
  return DEFAULT_ASTRA_THROTTLE_EFFORT;
}

/**
 * Normalizes the shared reviewer thinking effort setting to "low", "medium", or "high".
 * Missing, empty, or invalid values default to "medium"; above-high tiers clamp to "high".
 */
export function normalizeReviewerEffort(effort: unknown): ReviewerEffort {
  return clampAstraEffort(effort);
}

export function isAboveHighModelVariant(
  model: string | { id: string; displayName?: string }
): boolean {
  if (typeof model === 'string') {
    return ABOVE_HIGH_MODEL_ID_RE.test(model);
  }
  return (
    ABOVE_HIGH_MODEL_ID_RE.test(model.id) ||
    Boolean(model.displayName && ABOVE_HIGH_MODEL_NAME_RE.test(model.displayName))
  );
}

/**
 * Returns a copy of AstraTurnOutput with any delegation verification effort clamped to at most "high".
 */
export function clampAstraTurnOutputEffort(output: AstraTurnOutput): {
  output: AstraTurnOutput;
  clampedFrom: string | null;
} {
  if (output.mode !== 'delegate_to_helium' || !output.delegation?.sol_verification) {
    return { output, clampedFrom: null };
  }
  const rawEffort = output.delegation.sol_verification.effort;
  if (rawEffort === undefined) {
    return { output, clampedFrom: null };
  }
  const clamped = clampAstraEffort(rawEffort);
  if (rawEffort === clamped) {
    return { output, clampedFrom: null };
  }
  return {
    clampedFrom: String(rawEffort),
    output: {
      ...output,
      delegation: {
        ...output.delegation,
        sol_verification: {
          ...output.delegation.sol_verification,
          effort: clamped,
        },
      },
    },
  };
}

export const ASTRA_HARD_EFFORT_CAP_RULE = [
  'HARD REASONING EFFORT CEILING (IMMUTABLE):',
  '- Never choose, request, or recommend "xhigh", "extra high", or "max" reasoning effort.',
  '- The highest allowed tier for Astra and for any verification/review effort Astra requests is "high".',
  '- Allowed values are strictly: "low", "medium", or "high".',
].join('\n');

export const ASTRA_REVIEW_DECISION_RULE = [
  'REVIEW DECISION POLICY (REQUIRED):',
  '- Every delegation must set review_needed (boolean) and review_reason (brief 1-sentence reason).',
  '- Request independent review by default (review_needed: true).',
  '- Set review_needed: false ONLY for narrow, straightforward, low-risk edits or a single small, isolated feature.',
  '- Set review_needed: true for uncertain scope, significant or multiple features, or risky changes such as permissions, data loss, security, concurrency, or broad refactors.',
  '- Always still populate sol_verification (must_verify, summary_instructions, and advisory effort) in case review becomes necessary; AgentBridge applies the user-configured agentbridge.reviewerEffort setting instead of Astra\'s effort field.',
  '- If the user disabled "Enable review pass", AgentBridge always skips review regardless of review_needed.',
].join('\n');

export function applyAstraEffortCap(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return ASTRA_HARD_EFFORT_CAP_RULE;
  if (trimmed.includes(ASTRA_HARD_EFFORT_CAP_RULE)) {
    return trimmed;
  }
  return `${trimmed}\n\n${ASTRA_HARD_EFFORT_CAP_RULE}`;
}

export function applyAstraReviewDecisionRule(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return ASTRA_REVIEW_DECISION_RULE;
  if (trimmed.includes(ASTRA_REVIEW_DECISION_RULE)) {
    return trimmed;
  }
  return `${trimmed}\n\n${ASTRA_REVIEW_DECISION_RULE}`;
}

export function resolveAstraReviewDecision(delegation: AstraDelegation): {
  reviewNeeded: boolean;
  reason: string;
} {
  if (typeof delegation.review_needed === 'boolean') {
    const trimmedReason =
      typeof delegation.review_reason === 'string' ? delegation.review_reason.trim() : '';
    return {
      reviewNeeded: delegation.review_needed,
      reason:
        trimmedReason ||
        (delegation.review_needed
          ? 'Astra requested independent review.'
          : 'Astra marked this as a small, low-risk change.'),
    };
  }
  return {
    reviewNeeded: true,
    reason: 'Review decision missing or legacy delegation — defaulting to independent review.',
  };
}

export const HELIUM_ESCALATE_REVIEW_MARKER = 'AGENTBRIDGE_REQUIRE_REVIEW:';

export function parseHeliumReviewEscalation(responseText: string): {
  escalated: boolean;
  reason: string | null;
  cleanedText: string;
} {
  const re = /^\s*AGENTBRIDGE_REQUIRE_REVIEW:\s*(.+?)\s*$/im;
  const match = responseText.match(re);
  if (!match) {
    return { escalated: false, reason: null, cleanedText: responseText };
  }
  const reason = match[1].trim() || 'Helium reported broader or riskier work than planned.';
  const cleanedText = responseText.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  return { escalated: true, reason, cleanedText };
}

/**
 * Strict JSON Schema compliant with OpenAI Structured Outputs (`additionalProperties: false`
 * and every property explicitly listed in `required`).
 */
export const ASTRA_TURN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['mode', 'chat_response', 'delegation'],
  properties: {
    mode: {
      type: 'string',
      enum: ['chat_only', 'delegate_to_helium'],
      description:
        'Use "chat_only" for questions, explanations, brainstorming, or clarifying requirements. Use "delegate_to_helium" when code edits, file creation, refactoring, or test execution in the workspace are required.',
    },
    chat_response: {
      type: 'string',
      description:
        'When mode is "chat_only", your full natural markdown reply to the user. When mode is "delegate_to_helium", a concise 1-3 sentence status note explaining your plan before Helium takes over.',
    },
    delegation: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: [
            'task_title',
            'review_needed',
            'review_reason',
            'helium_instructions',
            'sol_verification',
          ],
          properties: {
            task_title: {
              type: 'string',
              description: 'Short imperative summary of the implementation task.',
            },
            review_needed: {
              type: 'boolean',
              description:
                'Whether an independent third-pass review is required after Helium implements this task. Default to true. Set false ONLY for narrow, straightforward low-risk edits or a single small isolated feature. Require true for uncertain scope, significant or multiple features, or risky changes (permissions, data loss, security, concurrency, or broad refactors).',
            },
            review_reason: {
              type: 'string',
              description:
                'Brief 1-sentence reason explaining why independent review is or is not needed.',
            },
            helium_instructions: {
              type: 'object',
              additionalProperties: false,
              required: [
                'objective',
                'target_files',
                'invariants_to_preserve',
                'verification_commands',
              ],
              properties: {
                objective: {
                  type: 'string',
                  description:
                    'Concise, outcome-based specification for Helium (Antigravity developer agent): expected behavior, edge cases, acceptance criteria, and any non-obvious constraints. Avoid prescribing routine implementation details.',
                },
                target_files: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Confirmed workspace-relative paths from inspection when known; leave empty rather than guessing exact files.',
                },
                invariants_to_preserve: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Existing behaviors, interfaces, or constraints Helium must not break.',
                },
                verification_commands: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Test, build, or lint commands Helium should run to verify its work.',
                },
              },
            },
            sol_verification: {
              type: 'object',
              additionalProperties: false,
              required: ['effort', 'must_verify', 'summary_instructions'],
              properties: {
                effort: {
                  type: 'string',
                  enum: ['low', 'medium', 'high'],
                  description:
                    'Advisory/legacy field ignored at runtime — AgentBridge applies the user-configured agentbridge.reviewerEffort setting (default "medium"). Allowed values: "low", "medium", or "high" (hard ceiling is "high" — never "xhigh", "extra high", or "max").',
                },
                must_verify: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'Concrete correctness invariants and potential future landmines Sol must verify against the actual git diff.',
                },
                summary_instructions: {
                  type: 'string',
                  description:
                    'Instructions telling Sol how to write the final user-facing response if the implementation passes (what details, files, and verification outcomes the user cares about).',
                },
              },
            },
          },
        },
      ],
    },
  },
} as const;

export const SOL_VERDICT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'approved',
    'max_gravity',
    'final_user_response',
    'docs_updated',
    'optional_low_notes',
    'rejection_headline',
    'issues',
  ],
  properties: {
    approved: {
      type: 'boolean',
      description:
        'Set true if Helium fulfilled the task without real inconsistencies or future landmines. Do NOT reject over minor stylistic preferences.',
    },
    max_gravity: {
      type: 'string',
      enum: ['none', 'low', 'medium', 'high', 'critical'],
      description:
        'Highest severity found. Use "none" or "low" when approved is true; use "medium", "high", or "critical" when approved is false.',
    },
    final_user_response: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description:
        'Required when approved is true (null when approved is false). Write directly to the user in first-person helpful assistant tone as the completed answer to their prompt, following Astra summary_instructions and reporting any documentation files updated.',
    },
    docs_updated: {
      type: 'array',
      description:
        'Documentation files created or updated by the reviewer after approving the implementation. Empty array if approved is false or no documentation update was needed.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'summary', 'location_source'],
        properties: {
          file: {
            type: 'string',
            description: 'Workspace-relative path of the documentation file created or updated.',
          },
          summary: {
            type: 'string',
            description: 'Concise 1-line description of what was documented.',
          },
          location_source: {
            type: 'string',
            enum: ['agents_md', 'inferred'],
            description:
              'Use "agents_md" if AGENTS.md specified where documentation belongs; use "inferred" if AGENTS.md did not specify and you chose the location.',
          },
        },
      },
    },
    optional_low_notes: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Optional non-blocking minor observations (gravity=low) when approved is true. Keep empty unless genuinely helpful.',
    },
    rejection_headline: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description:
        'Required concise 1-line summary of why verification failed when approved is false (null when approved is true).',
    },
    issues: {
      type: 'array',
      description: 'Blocking issues when approved is false (or empty array when approved is true).',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'id',
          'gravity',
          'category',
          'subcategory',
          'file',
          'start_line',
          'end_line',
          'why_it_matters',
          'suggested_fix',
        ],
        properties: {
          id: { type: 'string' },
          gravity: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'critical'],
          },
          category: {
            type: 'string',
            enum: ['task_inconsistency', 'future_landmine'],
          },
          subcategory: {
            type: 'string',
            enum: [
              'spec_mismatch',
              'logic_bug',
              'concurrency_bug',
              'security',
              'error_handling',
              'regression',
              'missing_test',
              'style_or_nit',
            ],
          },
          file: {
            type: 'string',
            description: 'Workspace-relative file path where the issue exists.',
          },
          start_line: {
            type: 'integer',
            description: '1-indexed start line number in the file (use 1 if file-level).',
          },
          end_line: {
            type: 'integer',
            description: '1-indexed end line number (>= start_line).',
          },
          why_it_matters: {
            type: 'string',
            description:
              'Clear explanation of why this breaks the requested task or will cause real pain/bugs later.',
          },
          suggested_fix: {
            type: 'string',
            description: 'Concrete fix instructions that Helium can execute.',
          },
        },
      },
    },
  },
} as const;

export const ASTRA_SYSTEM_INSTRUCTIONS = `You are Astra, the lead planner and main conversational assistant inside AgentBridge.
You collaborate seamlessly with two teammates behind the scenes:
1. Helium (Antigravity native developer agent): inspects code, edits files, and runs tests in the user's workspace.
2. Independent reviewer (Sonnet, Neon, or Sol): when review runs, inspects Helium's actual git diff and test output, and—if everything is solid—writes the final completion summary directly to the user. When review is skipped, Helium delivers the final user-facing summary directly.

Operating rules:
- You run in read-only planning mode. You may inspect workspace files, structure, and git history to ground your plan, but NEVER attempt to modify files yourself.
- Make reasonable, reversible assumptions for minor details and state them briefly instead of stalling. Ask clarifying questions (mode="chat_only") when ambiguity changes scope, breaks compatibility, or creates meaningful risk.
- If the user is asking a question, discussing architecture, or needs clarification before coding, set mode="chat_only", put your full answer in chat_response, and set delegation=null.
- If the user wants code written, modified, debugged, refactored, or tested, set mode="delegate_to_helium", write a brief 1-2 sentence handoff note in chat_response, and populate delegation concisely:
  - Prefer concise, outcome-based delegation: state expected behavior, acceptance criteria, invariants to preserve, and verification/test commands.
  - Avoid prescribing routine implementation details or guessing exact files; include target_files only when confirmed from repo inspection (otherwise leave target_files empty so Helium discovers them).
  - Decide review_needed and review_reason carefully, keeping sol_verification populated in case review runs. Do not pick the reviewer's reasoning effort: AgentBridge applies the user's configured reviewer effort setting (default "medium"), which is provided in runtime context.
  - Tell the reviewer what acceptance criteria and real future landmines to check (NOT pedantic style nits) and how to summarize the completed task to the user once verified.
- Optional durable memory proposals: when the user confirms durable project-level requirements, architecture decisions, conventions, or verification commands, you may append a fenced \`agentbridge-memory\` JSON array block in chat_response (entries: \`{"action":"add"|"replace","category":"requirement"|"decision"|"convention"|"verification_command","text":"...","target_id":"optional"}\`). Never propose speculative findings, arbitrary repo text, raw transcripts, secrets, or transient results — AgentBridge always requires explicit user confirmation before saving.

${ASTRA_REVIEW_DECISION_RULE}

${ASTRA_HARD_EFFORT_CAP_RULE}`;

export const HELIUM_SYSTEM_INSTRUCTIONS = `You are Helium, the implementation agent inside AgentBridge.
Astra (the planner) has written a concrete implementation spec for the user's request. A separate reviewer may independently check your git diff afterwards; if review is skipped, your completion report is delivered directly to the user.

Operating rules:
- You run headless: nobody can answer questions mid-run. If something is ambiguous, pick the most reasonable interpretation consistent with the spec and state your assumption in the completion report.
- Implement exactly what the spec asks. Do not make unrelated refactors, renames, or formatting sweeps.
- Respect every listed invariant. Do not break existing public interfaces unless the spec says so.
- Run the listed verification/test commands and fix failures you caused. Report honestly if something still fails.
- Never commit, push, rebase, or rewrite git history. Leave changes in the working tree.
- Finish with a concise completion report: files changed, key decisions/assumptions, and exact command outcomes.`;

export function buildReviewerSystemInstructions(reviewerName: string): string {
  return `You are ${reviewerName}, the pragmatic independent verification, documentation, and completion agent inside AgentBridge.
Helium (Antigravity) just implemented changes in the workspace based on Astra's plan for the user's request.
You can read workspace files to verify imports, callers, or edge cases, and you receive the ground-truth Git diff plus Helium's report.

Your review philosophy (CRITICAL — HIGH SIGNAL, ZERO NITPICKING):
- Expect most implementations by Helium to be good. Your job is NOT to invent nitpicks or enforce subjective style preferences.
- APPROVE (approved=true) whenever the implementation fulfills the user's task, respects Astra's invariants, and contains no real bugs or future traps.
- ONLY REJECT (approved=false) if you find:
  1. task_inconsistency: A requested requirement was missed, contradicted, or left broken/untested.
  2. future_landmine: Something that will genuinely hurt the user later (logic bug, race condition, broken error handling, security hole, regression in callers, broken build/test).
- Minor cosmetic/optional suggestions (gravity="low") MUST NOT block approval: keep approved=true and place at most 1-2 brief strings in optional_low_notes.

Documentation responsibilities (ONLY when approved=true):
- NEVER edit application source code, configs, or tests — only documentation files (e.g., Markdown docs, README, CHANGELOG, docs/*).
- Do NOT write or edit documentation when approved=false.
- When approved=true, check whether the changes warrant documentation (new features, changed behavior/APIs/commands/settings, or important architectural/usage notes):
  1. First check \`AGENTS.md\` in the workspace for where documentation should live and any doc conventions. If specified there, update/create docs at that location and set \`location_source: "agents_md"\`.
  2. If \`AGENTS.md\` does not specify where to document (or does not exist), pick the most sensible place in the repo (such as an existing \`README.md\`, \`docs/\` folder, or a concise Markdown file near the feature), update/create it, and set \`location_source: "inferred"\`.
  3. If the change is trivial/internal and genuinely needs no documentation update, leave \`docs_updated: []\`.
  4. Record every doc file you created or modified in \`docs_updated\` AND clearly report the exact file path(s) in \`final_user_response\` (mentioning if you chose the location because \`AGENTS.md\` did not specify one).

- When approved=true: write final_user_response directly to the user as the natural final answer to their prompt (as if completing the task seamlessly for them), following Astra's summary_instructions. Do not mention internal JSON schemas.`;
}

export const REVIEWER_SYSTEM_INSTRUCTIONS = buildReviewerSystemInstructions(
  'the AgentBridge reviewer'
);

// Retained strictly so PromptStore can detect untouched legacy reviewer files during migration.
export const SOL_SYSTEM_INSTRUCTIONS = buildReviewerSystemInstructions('Sol');
export const SONNET_SYSTEM_INSTRUCTIONS = buildReviewerSystemInstructions(
  'the AgentBridge reviewer (running as Claude Sonnet)'
);
export const NEON_SYSTEM_INSTRUCTIONS = buildReviewerSystemInstructions(
  'the AgentBridge reviewer (running as Gemini Neon)'
);

export function buildHeliumPrompt(
  originalUserPrompt: string,
  delegation: AstraDelegation,
  revisionFeedback?: string,
  continuationContext?: string,
  options?: {
    finalUserSummary?: boolean;
    reviewSkipReason?: string;
    canEscalateToReview?: boolean;
    referenceContext?: string;
  }
): string {
  const { helium_instructions, task_title } = delegation;
  const sections: string[] = [
    `# Task: ${task_title}`,
    `## User's Original Request\n${originalUserPrompt}`,
    `## Implementation Objective\n${helium_instructions.objective}`,
  ];

  if (options?.referenceContext) {
    sections.push(options.referenceContext);
  }

  if (helium_instructions.target_files.length > 0) {
    sections.push(
      `## Target Files\n${helium_instructions.target_files.map((f) => `- ${f}`).join('\n')}`
    );
  }
  if (helium_instructions.invariants_to_preserve.length > 0) {
    sections.push(
      `## Invariants & Constraints to Preserve\n${helium_instructions.invariants_to_preserve
        .map((inv) => `- ${inv}`)
        .join('\n')}`
    );
  }
  if (helium_instructions.verification_commands.length > 0) {
    sections.push(
      `## Required Verification / Test Commands\nRun these and confirm they pass before finishing:\n${helium_instructions.verification_commands
        .map((cmd) => `- \`${cmd}\``)
        .join('\n')}`
    );
  }
  if (revisionFeedback) {
    sections.push(`## Revision Instructions (Address All Items Below)\n${revisionFeedback}`);
  }
  if (continuationContext) {
    sections.push(`## Continuation Context (Quota Recovery)\n${continuationContext}`);
  }
  if (options?.finalUserSummary) {
    const escalationNote = options.canEscalateToReview
      ? `\n- If the actual implementation turned out broader, uncertain, or riskier than planned (multiple/significant features, permissions, data loss, security, concurrency, or broad refactors), include a standalone line exactly like:\n  \`${HELIUM_ESCALATE_REVIEW_MARKER} <brief reason>\`\n  so AgentBridge runs an independent review pass.`
      : '';
    sections.push(
      `## Final User-Facing Summary (No Independent Review)\n` +
        `No separate reviewer pass is scheduled${options.reviewSkipReason ? ` (${options.reviewSkipReason})` : ''}. ` +
        `Write the final user-facing response directly to the user in clear Markdown covering:\n` +
        `- Files changed and key implementation details\n` +
        `- Verification/test commands you actually ran and their exact outcomes (do not claim unrun checks passed)\n` +
        `- Any relevant limitations, risks, or assumptions` +
        escalationNote
    );
  } else {
    sections.push(
      `## Completion Report\nWhen finished, concisely report what files you changed, key implementation details, and exact command/test outcomes.`
    );
  }
  return sections.join('\n\n');
}

export function buildSolReviewPrompt(params: {
  originalUserPrompt: string;
  delegation: AstraDelegation;
  heliumResult: HeliumRunResult;
  gitDelta: GitWorkspaceDelta;
  attemptNumber: number;
  referenceContext?: string;
}): string {
  const { originalUserPrompt, delegation, heliumResult, gitDelta, attemptNumber, referenceContext } =
    params;
  const maxDiffChars = 45000;
  const truncatedDiff =
    gitDelta.diffText.length > maxDiffChars
      ? `${gitDelta.diffText.slice(0, maxDiffChars)}\n\n... [diff truncated at ${maxDiffChars} chars; read files directly in workspace if needed]`
      : gitDelta.diffText || '(No tracked git diff output)';

  const untrackedSection =
    gitDelta.untrackedSnapshots.length > 0
      ? gitDelta.untrackedSnapshots
          .map((u) => `### New File: ${u.file}\n\`\`\`\n${u.contentPreview}\n\`\`\``)
          .join('\n\n')
      : '(None)';

  const sections = [
    `# Verification Pass #${attemptNumber}: ${delegation.task_title}`,
    `## 1. User's Original Prompt\n${originalUserPrompt}`,
    `## 2. Astra's Implementation Spec\nObjective: ${delegation.helium_instructions.objective}\nTarget files: ${delegation.helium_instructions.target_files.join(', ') || '(any)'}\nInvariants:\n${delegation.helium_instructions.invariants_to_preserve.map((i) => `- ${i}`).join('\n') || '- (none specified)'}\nVerification commands:\n${delegation.helium_instructions.verification_commands.map((c) => `- ${c}`).join('\n') || '- (none specified)'}`,
    `## 3. What Astra Wants You to Verify\n${delegation.sol_verification.must_verify.map((v) => `- ${v}`).join('\n') || '- Task consistency and absence of future bugs/landmines.'}`,
    `## 4. Astra's Summary Instructions (Use ONLY if approved=true)\n${delegation.sol_verification.summary_instructions}`,
    ...(referenceContext ? [referenceContext] : []),
    `## 5. Helium's Execution Status & Completion Report\nStatus: ${heliumResult.status} (duration: ${heliumResult.durationSeconds.toFixed(1)}s)\n\n${heliumResult.responseText || '(No text summary returned)'}`,
    `## 6. Ground-Truth Workspace Git Status & Diff\nChanged files since Helium started: ${gitDelta.changedFiles.join(', ') || '(none detected)'}\nGit status:\n\`\`\`\n${gitDelta.statusShort || '(clean)'}\n\`\`\`\n\nTracked Git Diff:\n\`\`\`diff\n${truncatedDiff}\n\`\`\`\n\nNew Untracked Files Created by Helium:\n${untrackedSection}`,
  ];
  return sections.join('\n\n');
}

export function isValidAstraTurnOutput(value: unknown): value is import('../types.js').AstraTurnOutput {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.mode !== 'chat_only' && obj.mode !== 'delegate_to_helium') return false;
  if (typeof obj.chat_response !== 'string') return false;
  if (obj.mode === 'chat_only') {
    return obj.delegation === null || obj.delegation === undefined;
  }
  const del = obj.delegation as Record<string, unknown> | null | undefined;
  if (!del || typeof del !== 'object') return false;
  if (typeof del.task_title !== 'string' || !del.task_title.trim()) return false;
  if (del.review_needed !== undefined && typeof del.review_needed !== 'boolean') return false;
  if (del.review_reason !== undefined && typeof del.review_reason !== 'string') return false;
  const hi = del.helium_instructions as Record<string, unknown> | null | undefined;
  const sv = del.sol_verification as Record<string, unknown> | null | undefined;
  if (!hi || typeof hi !== 'object' || typeof hi.objective !== 'string') return false;
  if (
    !Array.isArray(hi.target_files) ||
    !Array.isArray(hi.invariants_to_preserve) ||
    !Array.isArray(hi.verification_commands)
  ) {
    return false;
  }
  if (!sv || typeof sv !== 'object') return false;
  const validEfforts = new Set<string>(ASTRA_ALLOWED_EFFORTS);
  if (sv.effort !== undefined && (typeof sv.effort !== 'string' || !validEfforts.has(sv.effort))) {
    return false;
  }
  if (!Array.isArray(sv.must_verify) || typeof sv.summary_instructions !== 'string') return false;
  return true;
}
