import fs from 'node:fs';
import path from 'node:path';
import type { ChatTimelineEntry, TaskRecord } from '../types.js';
import { normalizeImageAttachmentMetadataList } from '../chat/imageAttachments.js';
import { canonicalizeWorkspacePath } from './projectMemory.js';
import { normalizeTaskRecords } from './taskHistory.js';

export interface SavedChatSession {
  sessionId: string;
  title: string;
  workspacePath: string;
  astraThreadId: string | null;
  astraPromptHash: string | null;
  pendingAstraSyncNotes: string[];
  timeline: ChatTimelineEntry[];
  taskRecords?: TaskRecord[];
  activeTaskId?: string | null;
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
  taskCount?: number;
  hasInterruptedTask?: boolean;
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

  private normalizeSession(raw: unknown): SavedChatSession | null {
    if (!raw || typeof raw !== 'object') return null;
    const s = raw as Record<string, unknown>;
    if (typeof s.sessionId !== 'string' || !s.sessionId.trim()) return null;
    const nowIso = new Date().toISOString();
    const taskRecords = normalizeTaskRecords(s.taskRecords);
    const activeTaskId =
      typeof s.activeTaskId === 'string' &&
      s.activeTaskId.trim() &&
      taskRecords.some((r) => r.taskId === s.activeTaskId)
        ? s.activeTaskId.trim()
        : null;
    const timeline = Array.isArray(s.timeline)
      ? (s.timeline
          .filter((e) => e && typeof e === 'object')
          .map((e) => {
            const rawEntry = e as Record<string, unknown>;
            const safeAttachments = normalizeImageAttachmentMetadataList(rawEntry.attachments);
            const cleaned: Record<string, unknown> = { ...rawEntry };
            delete cleaned.base64Data;
            delete cleaned.dataUrl;
            if (safeAttachments) {
              cleaned.attachments = safeAttachments;
            } else {
              delete cleaned.attachments;
            }
            return cleaned as unknown as ChatTimelineEntry;
          })).slice(-MAX_TIMELINE_ENTRIES_PER_SESSION)
      : [];
    const pendingAstraSyncNotes = Array.isArray(s.pendingAstraSyncNotes)
      ? s.pendingAstraSyncNotes.filter((n): n is string => typeof n === 'string')
      : [];
    return {
      sessionId: s.sessionId,
      title: typeof s.title === 'string' && s.title.trim() ? s.title : 'Saved Chat',
      workspacePath: typeof s.workspacePath === 'string' ? s.workspacePath : '',
      astraThreadId:
        typeof s.astraThreadId === 'string' && s.astraThreadId.trim() ? s.astraThreadId : null,
      astraPromptHash:
        typeof s.astraPromptHash === 'string' && s.astraPromptHash.trim()
          ? s.astraPromptHash
          : null,
      pendingAstraSyncNotes,
      timeline,
      taskRecords,
      activeTaskId,
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : nowIso,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : nowIso,
    };
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.sessions)) {
        for (const s of parsed.sessions) {
          const norm = this.normalizeSession(s);
          if (norm) {
            this.sessions.set(norm.sessionId, norm);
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
    const normCurrent = canonicalizeWorkspacePath(currentWorkspacePath);
    return this.listAll().map((s) => {
      const normWs = canonicalizeWorkspacePath(s.workspacePath);
      const tasks = s.taskRecords ?? [];
      return {
        sessionId: s.sessionId,
        title: s.title,
        workspacePath: s.workspacePath,
        workspaceName: s.workspacePath ? path.basename(s.workspacePath) : '(no workspace)',
        isCurrentWorkspace: Boolean(normCurrent && normWs && normWs === normCurrent),
        hasAstraThread: Boolean(s.astraThreadId),
        messageCount: s.timeline.length,
        taskCount: tasks.length,
        hasInterruptedTask: tasks.some(
          (t) =>
            t.status === 'interrupted' ||
            t.status === 'planning' ||
            t.status === 'implementing' ||
            t.status === 'reviewing' ||
            t.status === 'awaiting_intervention'
        ),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });
  }

  public get(sessionId: string): SavedChatSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  public getLatestForWorkspace(workspacePath: string): SavedChatSession | null {
    const norm = canonicalizeWorkspacePath(workspacePath);
    if (!norm) return null;
    for (const s of this.listAll()) {
      const sNorm = canonicalizeWorkspacePath(s.workspacePath);
      if (sNorm && sNorm === norm) {
        return s;
      }
    }
    return null;
  }

  public upsert(session: SavedChatSession): void {
    const trimmedTimeline = (
      session.timeline.length > MAX_TIMELINE_ENTRIES_PER_SESSION
        ? session.timeline.slice(-MAX_TIMELINE_ENTRIES_PER_SESSION)
        : session.timeline
    ).map((entry) => {
      const safeAttachments = normalizeImageAttachmentMetadataList(entry.attachments);
      if (!safeAttachments && entry.attachments === undefined) return entry;
      const copy: ChatTimelineEntry = { ...entry };
      if (safeAttachments) {
        copy.attachments = safeAttachments;
      } else {
        delete copy.attachments;
      }
      return copy;
    });
    const normalizedTasks = normalizeTaskRecords(session.taskRecords);
    const activeTaskId =
      session.activeTaskId && normalizedTasks.some((r) => r.taskId === session.activeTaskId)
        ? session.activeTaskId
        : null;

    this.sessions.set(session.sessionId, {
      ...session,
      timeline: trimmedTimeline,
      taskRecords: normalizedTasks,
      activeTaskId,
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
