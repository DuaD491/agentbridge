import fs from 'node:fs';
import path from 'node:path';
import type { ChatTimelineEntry } from '../types.js';

export interface SavedChatSession {
  sessionId: string;
  title: string;
  workspacePath: string;
  astraThreadId: string | null;
  astraPromptHash: string | null;
  pendingAstraSyncNotes: string[];
  timeline: ChatTimelineEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface SavedSessionSummary {
  sessionId: string;
  title: string;
  workspacePath: string;
  workspaceName: string;
  isCurrentWorkspace: boolean;
  hasAstraThread: boolean;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

const MAX_STORED_SESSIONS = 100;
const MAX_TIMELINE_ENTRIES_PER_SESSION = 200;

/**
 * Persists Astra chat sessions across all workspaces in `<storageDir>/chat-sessions.json`
 * so users keep one persistent chat per repo across VS Code restarts while still being
 * able to browse and switch to sessions from any workspace.
 */
export class ChatSessionStore {
  private filePath: string;
  private sessions = new Map<string, SavedChatSession>();

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, 'chat-sessions.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.sessions)) {
        for (const s of parsed.sessions) {
          if (s && typeof s.sessionId === 'string') {
            this.sessions.set(s.sessionId, s as SavedChatSession);
          }
        }
      }
    } catch {
      // ignore corrupted file and start clean
    }
  }

  private saveToDisk(): void {
    const sorted = this.listAll().slice(0, MAX_STORED_SESSIONS);
    this.sessions = new Map(sorted.map((s) => [s.sessionId, s]));
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, sessions: sorted }, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  public listAll(): SavedChatSession[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public listSummaries(currentWorkspacePath: string | null): SavedSessionSummary[] {
    const normCurrent = currentWorkspacePath ? path.resolve(currentWorkspacePath) : null;
    return this.listAll().map((s) => {
      const normWs = s.workspacePath ? path.resolve(s.workspacePath) : '';
      return {
        sessionId: s.sessionId,
        title: s.title,
        workspacePath: s.workspacePath,
        workspaceName: s.workspacePath ? path.basename(s.workspacePath) : '(no workspace)',
        isCurrentWorkspace: Boolean(normCurrent && normWs === normCurrent),
        hasAstraThread: Boolean(s.astraThreadId),
        messageCount: s.timeline.length,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });
  }

  public get(sessionId: string): SavedChatSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  public getLatestForWorkspace(workspacePath: string): SavedChatSession | null {
    const norm = path.resolve(workspacePath);
    for (const s of this.listAll()) {
      if (s.workspacePath && path.resolve(s.workspacePath) === norm) {
        return s;
      }
    }
    return null;
  }

  public upsert(session: SavedChatSession): void {
    const trimmedTimeline =
      session.timeline.length > MAX_TIMELINE_ENTRIES_PER_SESSION
        ? session.timeline.slice(-MAX_TIMELINE_ENTRIES_PER_SESSION)
        : session.timeline;

    this.sessions.set(session.sessionId, {
      ...session,
      timeline: trimmedTimeline,
    });
    this.saveToDisk();
  }

  public delete(sessionId: string): boolean {
    const deleted = this.sessions.delete(sessionId);
    if (deleted) {
      this.saveToDisk();
    }
    return deleted;
  }
}
