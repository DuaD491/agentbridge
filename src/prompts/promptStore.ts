import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyAstraEffortCap,
  applyAstraReviewDecisionRule,
  ASTRA_SYSTEM_INSTRUCTIONS,
  HELIUM_SYSTEM_INSTRUCTIONS,
  NEON_SYSTEM_INSTRUCTIONS,
  SOL_SYSTEM_INSTRUCTIONS,
  SONNET_SYSTEM_INSTRUCTIONS,
} from '../orchestrator/schemas.js';

export type AgentPromptRole = 'astra' | 'helium' | 'sol' | 'sonnet' | 'neon';

export const AGENT_PROMPT_ROLES: AgentPromptRole[] = ['astra', 'helium', 'sol', 'sonnet', 'neon'];

export const AGENT_PROMPT_LABELS: Record<AgentPromptRole, string> = {
  astra: 'Astra — planner & main conversation (Codex)',
  helium: 'Helium — implementation agent (Antigravity)',
  sol: 'Sol — reviewer (Codex)',
  sonnet: 'Sonnet — reviewer (Antigravity Claude)',
  neon: 'Neon — reviewer (Antigravity Gemini)',
};

export const DEFAULT_AGENT_PROMPTS: Record<AgentPromptRole, string> = {
  astra: ASTRA_SYSTEM_INSTRUCTIONS,
  helium: HELIUM_SYSTEM_INSTRUCTIONS,
  sol: SOL_SYSTEM_INSTRUCTIONS,
  sonnet: SONNET_SYSTEM_INSTRUCTIONS,
  neon: NEON_SYSTEM_INSTRUCTIONS,
};

/**
 * Stores one editable system-prompt file per agent (`<storage>/prompts/<role>.md`).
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

  public ensureFiles(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    for (const role of AGENT_PROMPT_ROLES) {
      const p = this.getPath(role);
      if (!fs.existsSync(p)) {
        fs.writeFileSync(p, DEFAULT_AGENT_PROMPTS[role] + '\n', 'utf8');
      }
    }
  }

  private getRaw(role: AgentPromptRole): string {
    try {
      const text = fs.readFileSync(this.getPath(role), 'utf8').trim();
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
    return this.getRaw(role) !== DEFAULT_AGENT_PROMPTS[role].trim();
  }

  public reset(role: AgentPromptRole): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.getPath(role), DEFAULT_AGENT_PROMPTS[role] + '\n', 'utf8');
  }

  public static hash(text: string): string {
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
  }
}
