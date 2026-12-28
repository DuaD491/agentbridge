import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ProjectMemoryCategory,
  ProjectMemoryEntry,
  ProjectMemoryWorkspaceRecord,
} from '../types.js';

export const PROJECT_MEMORY_CATEGORIES: readonly ProjectMemoryCategory[] = [
  'requirement',
  'decision',
  'convention',
  'verification_command',
] as const;

export const PROJECT_MEMORY_CATEGORY_LABELS: Record<ProjectMemoryCategory, string> = {
  requirement: 'Requirement',
  decision: 'Decision',
  convention: 'Convention',
  verification_command: 'Verification',
};

export const MAX_PROJECT_MEMORY_WORKSPACES = 100;
export const MAX_PROJECT_MEMORY_ENTRIES = 40;
export const MAX_PROJECT_MEMORY_ENTRY_CHARS = 300;
export const MAX_PROJECT_MEMORY_TOTAL_CHARS = 4000;
export const MAX_MEMORY_PROPOSALS = 10;

const CATEGORY_SET = new Set<string>(PROJECT_MEMORY_CATEGORIES);

const SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
  { label: 'API key', re: /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{25,})\b/ },
  { label: 'bearer token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
  {
    label: 'credential assignment',
    re: /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{12,}/i,
  },
];

export function isValidProjectMemoryCategory(value: unknown): value is ProjectMemoryCategory {
  return typeof value === 'string' && CATEGORY_SET.has(value.trim());
}

export function normalizeProjectMemoryCategory(value: unknown): ProjectMemoryCategory | null {
  if (typeof value !== 'string') return null;
  const norm = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (norm === 'requirement' || norm === 'requirements') return 'requirement';
  if (norm === 'decision' || norm === 'decisions' || norm === 'architecture_decision') {
    return 'decision';
  }
  if (norm === 'convention' || norm === 'conventions') return 'convention';
  if (
    norm === 'verification_command' ||
    norm === 'verification_commands' ||
    norm === 'verification' ||
    norm === 'command' ||
    norm === 'commands'
  ) {
    return 'verification_command';
  }
  return null;
}

/**
 * Resolves a canonical workspace path matching AgentBridge's existing convention:
 * `path.resolve()` + `fs.realpathSync()` when the path exists on disk.
 * Returns null if the workspace identity is missing/unresolved.
 */
export function canonicalizeWorkspacePath(workspacePath: string | null | undefined): string | null {
  if (typeof workspacePath !== 'string') return null;
  const trimmed = workspacePath.trim();
  if (!trimmed) return null;
  try {
    let resolved = path.resolve(trimmed);
    if (fs.existsSync(resolved)) {
      try {
        resolved = fs.realpathSync(resolved);
      } catch {
        // Keep path.resolve() output if realpath fails (e.g., transient permissions)
      }
    }
    if (process.platform === 'win32') {
      resolved = resolved.replace(/^[A-Z]:/, (m) => m.toLowerCase());
    }
    return resolved;
  } catch {
    return null;
  }
}

export function computeWorkspaceMemoryKey(canonicalPath: string): string {
  return crypto.createHash('sha256').update(canonicalPath).digest('hex').slice(0, 24);
}

export function detectSecretLikeText(text: string): string | null {
  if (!text) return null;
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(text)) {
      return pat.label;
    }
  }
  return null;
}

function cleanEntryText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const singleLined = raw.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!singleLined) return '';
  if (singleLined.length <= MAX_PROJECT_MEMORY_ENTRY_CHARS) return singleLined;
  return `${singleLined.slice(0, MAX_PROJECT_MEMORY_ENTRY_CHARS - 3).trimEnd()}...`;
}

function normalizeEntry(raw: unknown): ProjectMemoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const category = normalizeProjectMemoryCategory(obj.category);
  const text = cleanEntryText(obj.text);
  if (!category || !text) return null;
  if (detectSecretLikeText(text)) return null;
  const id =
    typeof obj.id === 'string' && obj.id.trim()
      ? obj.id.trim().slice(0, 64)
      : crypto.randomUUID().slice(0, 12);
  const source =
    obj.source === 'proposal_confirmed' || obj.source === 'user' ? obj.source : 'user';
  const nowIso = new Date().toISOString();
  const createdAt =
    typeof obj.createdAt === 'string' && Number.isFinite(Date.parse(obj.createdAt))
      ? obj.createdAt
      : nowIso;
  const updatedAt =
    typeof obj.updatedAt === 'string' && Number.isFinite(Date.parse(obj.updatedAt))
      ? obj.updatedAt
      : createdAt;
  return { id, category, text, source, createdAt, updatedAt };
}

function enforceEntryBounds(entries: ProjectMemoryEntry[]): ProjectMemoryEntry[] {
  const deduped: ProjectMemoryEntry[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const sig = `${e.category}::${e.text.toLowerCase()}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    deduped.push(e);
  }
  const cappedCount = deduped.slice(-MAX_PROJECT_MEMORY_ENTRIES);
  const result: ProjectMemoryEntry[] = [];
  let totalChars = 0;
  // Prefer most recently updated entries when trimming for total size
  const ordered = [...cappedCount].reverse();
  for (const e of ordered) {
    if (totalChars + e.text.length > MAX_PROJECT_MEMORY_TOTAL_CHARS && result.length > 0) {
      break;
    }
    result.push(e);
    totalChars += e.text.length;
  }
  return result.reverse();
}

export interface ParsedMemoryProposal {
  action: 'add' | 'replace';
  category: ProjectMemoryCategory;
  text: string;
  targetEntryId?: string;
  reason?: string;
}

const MEMORY_BLOCK_RE = /```agentbridge-memory[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;

/**
 * Extracts optional structured memory update proposals from an agent's markdown output.
 * Proposals are strictly validated, deduplicated, length-bounded, and rejected if they
 * look like secrets. They are NEVER auto-promoted into durable memory.
 */
export function extractMemoryProposals(text: string): {
  proposals: ParsedMemoryProposal[];
  rejectedCount: number;
  cleanedText: string;
} {
  if (typeof text !== 'string' || !text.includes('agentbridge-memory')) {
    return { proposals: [], rejectedCount: 0, cleanedText: text || '' };
  }

  const proposals: ParsedMemoryProposal[] = [];
  let rejectedCount = 0;
  const seen = new Set<string>();

  const cleanedText = text
    .replace(MEMORY_BLOCK_RE, (_fullMatch, jsonBody: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonBody.trim());
      } catch {
        rejectedCount += 1;
        return '';
      }
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as any).updates)
          ? (parsed as any).updates
          : parsed && typeof parsed === 'object'
            ? [parsed]
            : null;
      if (!list) {
        rejectedCount += 1;
        return '';
      }
      for (const item of list) {
        if (proposals.length >= MAX_MEMORY_PROPOSALS) {
          rejectedCount += 1;
          continue;
        }
        if (!item || typeof item !== 'object') {
          rejectedCount += 1;
          continue;
        }
        const obj = item as Record<string, unknown>;
        const category = normalizeProjectMemoryCategory(obj.category);
        const cleanText = cleanEntryText(obj.text);
        if (!category || !cleanText) {
          rejectedCount += 1;
          continue;
        }
        if (detectSecretLikeText(cleanText)) {
          rejectedCount += 1;
          continue;
        }
        const rawAction = typeof obj.action === 'string' ? obj.action.trim().toLowerCase() : 'add';
        const action: 'add' | 'replace' = rawAction === 'replace' ? 'replace' : 'add';
        const targetEntryId =
          typeof obj.target_id === 'string' && obj.target_id.trim()
            ? obj.target_id.trim().slice(0, 64)
            : typeof obj.targetEntryId === 'string' && obj.targetEntryId.trim()
              ? obj.targetEntryId.trim().slice(0, 64)
              : undefined;
        const reason =
          typeof obj.reason === 'string' && obj.reason.trim()
            ? obj.reason.trim().slice(0, 160)
            : undefined;
        const sig = `${action}::${category}::${cleanText.toLowerCase()}::${targetEntryId || ''}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        proposals.push({ action, category, text: cleanText, targetEntryId, reason });
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { proposals, rejectedCount, cleanedText };
}

/**
 * Persists bounded, user-confirmed durable project memory keyed by canonical workspace root
 * in `<storageDir>/project-memory.json`.
 */
export class ProjectMemoryStore {
  private filePath: string;
  private workspaces = new Map<string, ProjectMemoryWorkspaceRecord>();

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, 'project-memory.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workspaces)) {
        return;
      }
      for (const ws of parsed.workspaces) {
        if (!ws || typeof ws !== 'object') continue;
        const rawPath = typeof ws.workspacePath === 'string' ? ws.workspacePath : '';
        const canonical = canonicalizeWorkspacePath(rawPath);
        if (!canonical) continue;
        const key = computeWorkspaceMemoryKey(canonical);
        const rawEntries = Array.isArray(ws.entries) ? ws.entries : [];
        const entries = enforceEntryBounds(
          rawEntries.map(normalizeEntry).filter((e: ProjectMemoryEntry | null): e is ProjectMemoryEntry => Boolean(e))
        );
        if (entries.length === 0) continue;
        const updatedAt =
          typeof ws.updatedAt === 'string' && Number.isFinite(Date.parse(ws.updatedAt))
            ? ws.updatedAt
            : new Date().toISOString();
        this.workspaces.set(key, {
          workspaceKey: key,
          workspacePath: canonical,
          entries,
          updatedAt,
        });
      }
    } catch {
      // Ignore corrupted file and start clean
      this.workspaces.clear();
    }
  }

  private saveToDisk(): void {
    const sorted = [...this.workspaces.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MAX_PROJECT_MEMORY_WORKSPACES);
    this.workspaces = new Map(sorted.map((w) => [w.workspaceKey, w]));
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, workspaces: sorted }, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  public getForWorkspace(workspacePath: string | null | undefined): ProjectMemoryWorkspaceRecord | null {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) return null;
    const key = computeWorkspaceMemoryKey(canonical);
    const existing = this.workspaces.get(key);
    if (!existing) return null;
    return {
      ...existing,
      entries: existing.entries.map((e) => ({ ...e })),
    };
  }

  public getEntries(workspacePath: string | null | undefined): ProjectMemoryEntry[] {
    return this.getForWorkspace(workspacePath)?.entries ?? [];
  }

  public addEntry(
    workspacePath: string | null | undefined,
    input: {
      category: ProjectMemoryCategory;
      text: string;
      source?: 'user' | 'proposal_confirmed';
    }
  ): { ok: true; entry: ProjectMemoryEntry } | { ok: false; error: string } {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) {
      return { ok: false, error: 'Workspace identity is unresolved; cannot save project memory.' };
    }
    const category = normalizeProjectMemoryCategory(input.category);
    if (!category) {
      return { ok: false, error: 'Invalid memory category.' };
    }
    const text = cleanEntryText(input.text);
    if (!text) {
      return { ok: false, error: 'Memory entry cannot be empty.' };
    }
    const secretHit = detectSecretLikeText(text);
    if (secretHit) {
      return { ok: false, error: `Refused to store possible secret (${secretHit}) in project memory.` };
    }
    const key = computeWorkspaceMemoryKey(canonical);
    const nowIso = new Date().toISOString();
    const existing = this.workspaces.get(key);
    const entry: ProjectMemoryEntry = {
      id: crypto.randomUUID().slice(0, 12),
      category,
      text,
      source: input.source === 'proposal_confirmed' ? 'proposal_confirmed' : 'user',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const nextEntries = enforceEntryBounds([...(existing?.entries ?? []), entry]);
    this.workspaces.set(key, {
      workspaceKey: key,
      workspacePath: canonical,
      entries: nextEntries,
      updatedAt: nowIso,
    });
    this.saveToDisk();
    return { ok: true, entry };
  }

  public updateEntry(
    workspacePath: string | null | undefined,
    entryId: string,
    input: { category?: ProjectMemoryCategory; text: string }
  ): { ok: true; entry: ProjectMemoryEntry } | { ok: false; error: string } {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) {
      return { ok: false, error: 'Workspace identity is unresolved.' };
    }
    const key = computeWorkspaceMemoryKey(canonical);
    const existing = this.workspaces.get(key);
    if (!existing) {
      return { ok: false, error: 'No project memory exists for this workspace.' };
    }
    const idx = existing.entries.findIndex((e) => e.id === entryId);
    if (idx < 0) {
      return { ok: false, error: 'Memory entry not found.' };
    }
    const text = cleanEntryText(input.text);
    if (!text) {
      return { ok: false, error: 'Memory entry cannot be empty.' };
    }
    const secretHit = detectSecretLikeText(text);
    if (secretHit) {
      return { ok: false, error: `Refused to store possible secret (${secretHit}) in project memory.` };
    }
    const nextCategory = input.category
      ? normalizeProjectMemoryCategory(input.category)
      : existing.entries[idx].category;
    if (!nextCategory) {
      return { ok: false, error: 'Invalid memory category.' };
    }
    const nowIso = new Date().toISOString();
    const updated: ProjectMemoryEntry = {
      ...existing.entries[idx],
      category: nextCategory,
      text,
      updatedAt: nowIso,
    };
    const copied = [...existing.entries];
    copied[idx] = updated;
    this.workspaces.set(key, {
      ...existing,
      entries: enforceEntryBounds(copied),
      updatedAt: nowIso,
    });
    this.saveToDisk();
    return { ok: true, entry: updated };
  }

  public deleteEntry(workspacePath: string | null | undefined, entryId: string): boolean {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) return false;
    const key = computeWorkspaceMemoryKey(canonical);
    const existing = this.workspaces.get(key);
    if (!existing) return false;
    const filtered = existing.entries.filter((e) => e.id !== entryId);
    if (filtered.length === existing.entries.length) return false;
    if (filtered.length === 0) {
      this.workspaces.delete(key);
    } else {
      this.workspaces.set(key, {
        ...existing,
        entries: filtered,
        updatedAt: new Date().toISOString(),
      });
    }
    this.saveToDisk();
    return true;
  }

  public clearWorkspace(workspacePath: string | null | undefined): boolean {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) return false;
    const key = computeWorkspaceMemoryKey(canonical);
    const deleted = this.workspaces.delete(key);
    if (deleted) {
      this.saveToDisk();
    }
    return deleted;
  }

  public applyProposal(
    workspacePath: string | null | undefined,
    proposal: {
      action: 'add' | 'replace';
      category: ProjectMemoryCategory;
      text: string;
      targetEntryId?: string;
    }
  ): { ok: true; entry: ProjectMemoryEntry } | { ok: false; error: string } {
    if (proposal.action === 'replace' && proposal.targetEntryId) {
      const updated = this.updateEntry(workspacePath, proposal.targetEntryId, {
        category: proposal.category,
        text: proposal.text,
      });
      if (updated.ok) return updated;
    }
    return this.addEntry(workspacePath, {
      category: proposal.category,
      text: proposal.text,
      source: 'proposal_confirmed',
    });
  }

  /**
   * Formats confirmed durable project memory as a bounded quoted reference block.
   * Returns null if workspace identity is unresolved or no memory entries exist.
   */
  public formatForPrompt(
    workspacePath: string | null | undefined,
    maxChars = 2200
  ): string | null {
    const canonical = canonicalizeWorkspacePath(workspacePath);
    if (!canonical) return null;
    const record = this.workspaces.get(computeWorkspaceMemoryKey(canonical));
    if (!record || record.entries.length === 0) return null;

    const lines: string[] = [
      `Confirmed project memory (workspace: ${path.basename(canonical)}):`,
    ];
    let usedChars = lines[0].length;
    for (const category of PROJECT_MEMORY_CATEGORIES) {
      const items = record.entries.filter((e) => e.category === category);
      if (items.length === 0) continue;
      const heading = `- ${PROJECT_MEMORY_CATEGORY_LABELS[category]}s:`;
      if (usedChars + heading.length > maxChars) break;
      lines.push(heading);
      usedChars += heading.length + 1;
      for (const item of items) {
        const line = `  - [${item.id}] ${item.text}`;
        if (usedChars + line.length + 1 > maxChars) break;
        lines.push(line);
        usedChars += line.length + 1;
      }
    }
    return lines.length > 1 ? lines.join('\n') : null;
  }
}
