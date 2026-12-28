import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyAstraEffortCap,
  applyAstraReviewDecisionRule,
  ASTRA_SYSTEM_INSTRUCTIONS,
  HELIUM_SYSTEM_INSTRUCTIONS,
  NEON_SYSTEM_INSTRUCTIONS,
  REVIEWER_SYSTEM_INSTRUCTIONS,
  SOL_SYSTEM_INSTRUCTIONS,
  SONNET_SYSTEM_INSTRUCTIONS,
} from '../orchestrator/schemas.js';

export type AgentPromptRole = 'astra' | 'helium' | 'reviewer';
export type LegacyReviewerPromptRole = 'sol' | 'sonnet' | 'neon';

export const AGENT_PROMPT_ROLES: AgentPromptRole[] = ['astra', 'helium', 'reviewer'];
export const LEGACY_REVIEWER_PROMPT_ROLES: LegacyReviewerPromptRole[] = ['sol', 'sonnet', 'neon'];

export const AGENT_PROMPT_LABELS: Record<AgentPromptRole, string> = {
  astra: 'Astra — planner & main conversation (Codex)',
  helium: 'Helium — implementation agent (Antigravity)',
  reviewer: 'Reviewer — shared verification (Sonnet / Neon / Sol)',
};

export const DEFAULT_AGENT_PROMPTS: Record<AgentPromptRole, string> = {
  astra: ASTRA_SYSTEM_INSTRUCTIONS,
  helium: HELIUM_SYSTEM_INSTRUCTIONS,
  reviewer: REVIEWER_SYSTEM_INSTRUCTIONS,
};

export const LEGACY_DEFAULT_REVIEWER_PROMPTS: Record<LegacyReviewerPromptRole, string> = {
  sol: SOL_SYSTEM_INSTRUCTIONS,
  sonnet: SONNET_SYSTEM_INSTRUCTIONS,
  neon: NEON_SYSTEM_INSTRUCTIONS,
};

export interface LegacyReviewerMigrationResult {
  status: 'existing' | 'created_default' | 'migrated_single_custom' | 'conflict_defaulted';
  promptsDir: string;
  reviewerPath: string;
  migratedFrom: LegacyReviewerPromptRole[];
  conflictingFiles: string[];
}

function normalizePromptText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/**
 * Stores editable system-prompt files (`<storage>/prompts/<role>.md`):
 * separate prompts for Astra and Helium, and one shared provider-neutral Reviewer prompt.
 * Files are re-read on every use, so edits apply to the next turn without reloading VS Code
 * (except Astra, whose prompt is fixed when its Codex thread is created).
 */
export class PromptStore {
  private dir: string;

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, 'prompts');
  }

  public getDirectory(): string {
    return this.dir;
  }

  public getPath(role: AgentPromptRole): string {
    return path.join(this.dir, `${role}.md`);
  }

  public ensureFiles(): LegacyReviewerMigrationResult {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const role of ['astra', 'helium'] as const) {
      const p = this.getPath(role);
      if (!fs.existsSync(p)) {
        fs.writeFileSync(p, DEFAULT_AGENT_PROMPTS[role] + '\n', 'utf8');
      }
    }

    const reviewerPath = this.getPath('reviewer');
    if (fs.existsSync(reviewerPath)) {
      return {
        status: 'existing',
        promptsDir: this.dir,
        reviewerPath,
        migratedFrom: [],
        conflictingFiles: [],
      };
    }

    const distinctCustomizations = new Map<
      string,
      { contentToWrite: string; roles: LegacyReviewerPromptRole[] }
    >();

    for (const legacyRole of LEGACY_REVIEWER_PROMPT_ROLES) {
      const legacyPath = path.join(this.dir, `${legacyRole}.md`);
      if (!fs.existsSync(legacyPath)) continue;
      let raw: string;
      try {
        raw = fs.readFileSync(legacyPath, 'utf8');
      } catch {
        continue;
      }
      const norm = normalizePromptText(raw);
      if (!norm || norm === normalizePromptText(LEGACY_DEFAULT_REVIEWER_PROMPTS[legacyRole])) {
        continue;
      }
      const existing = distinctCustomizations.get(norm);
      if (existing) {
        existing.roles.push(legacyRole);
      } else {
        const contentToWrite = raw.endsWith('\n') ? raw : `${raw}\n`;
        distinctCustomizations.set(norm, {
          contentToWrite,
          roles: [legacyRole],
        });
      }
    }

    if (distinctCustomizations.size === 0) {
      fs.writeFileSync(reviewerPath, DEFAULT_AGENT_PROMPTS.reviewer + '\n', 'utf8');
      return {
        status: 'created_default',
        promptsDir: this.dir,
        reviewerPath,
        migratedFrom: [],
        conflictingFiles: [],
      };
    }

    if (distinctCustomizations.size === 1) {
      const only = Array.from(distinctCustomizations.values())[0];
      fs.writeFileSync(reviewerPath, only.contentToWrite, 'utf8');
      return {
        status: 'migrated_single_custom',
        promptsDir: this.dir,
        reviewerPath,
        migratedFrom: only.roles,
        conflictingFiles: [],
      };
    }

    fs.writeFileSync(reviewerPath, DEFAULT_AGENT_PROMPTS.reviewer + '\n', 'utf8');
    const conflictingFiles = Array.from(distinctCustomizations.values()).flatMap((entry) =>
      entry.roles.map((r) => `${r}.md`)
    );
    return {
      status: 'conflict_defaulted',
      promptsDir: this.dir,
      reviewerPath,
      migratedFrom: [],
      conflictingFiles,
    };
  }

  private getRaw(role: AgentPromptRole): string {
    try {
      const text = normalizePromptText(fs.readFileSync(this.getPath(role), 'utf8'));
      return text.length > 0 ? text : DEFAULT_AGENT_PROMPTS[role];
    } catch {
      return DEFAULT_AGENT_PROMPTS[role];
    }
  }

  public get(role: AgentPromptRole): string {
    const raw = this.getRaw(role);
    if (role === 'astra') {
      return applyAstraEffortCap(applyAstraReviewDecisionRule(raw));
    }
    return raw;
  }

  public isCustomized(role: AgentPromptRole): boolean {
    return this.getRaw(role) !== normalizePromptText(DEFAULT_AGENT_PROMPTS[role]);
  }

  public reset(role: AgentPromptRole): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.getPath(role), DEFAULT_AGENT_PROMPTS[role] + '\n', 'utf8');
  }

  public static hash(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  }
}
