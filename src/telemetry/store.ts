import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { Database } from 'sql.js';
import type {
  AstraDelegation,
  IssueCategory,
  IssueGravity,
  IssueSubcategory,
  LiveQuotaSnapshot,
  QuotaPoolId,
  ReviewerFamily,
  ReviewerRoutingDecision,
  ReviewSkipSource,
  RoutingDecisionLogRecord,
  SessionUsageRecord,
  SolVerdictOutput,
  TelemetrySummary,
} from '../types.js';
import { UsageJournal, type UsageJournalOptions } from './usageJournal.js';

export type FinalTaskStatus =
  | 'in_progress'
  | 'approved_first_pass'
  | 'approved_after_revisions'
  | 'overridden'
  | 'completed_no_review'
  | 'aborted';

function resolveWasmFile(fileName: string): string {
  const candidates = [
    path.join(__dirname, fileName),
    path.resolve(__dirname, '..', 'dist', fileName),
    path.resolve(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', fileName),
    path.resolve(process.cwd(), 'node_modules', 'sql.js', 'dist', fileName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return fileName;
}

export class TelemetryStore {
  private storageDir: string;
  private dbPath: string;
  private jsonlPath: string;
  private usageJournal: UsageJournal;
  private db: Database | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(storageDir: string, options?: { usageJournal?: UsageJournalOptions }) {
    this.storageDir = storageDir;
    this.dbPath = path.join(storageDir, 'agentbridge.sqlite');
    this.jsonlPath = path.join(storageDir, 'logs', 'audit.jsonl');
    this.usageJournal = new UsageJournal(storageDir, options?.usageJournal);
  }

  public getUsageJournal(): UsageJournal {
    return this.usageJournal;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.db) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.openDatabase();
    await this.initPromise;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    if (!this.db) return;
    const cols = this.queryAll(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => String(c.name) === column)) {
      this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private async openDatabase(): Promise<void> {
    fs.mkdirSync(path.join(this.storageDir, 'logs'), { recursive: true });
    const SQL = await initSqlJs({
      locateFile: (file) => resolveWasmFile(file),
    });

    if (fs.existsSync(this.dbPath)) {
      const existingBytes = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(existingBytes);
    } else {
      this.db = new SQL.Database();
    }

    this.db.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_path TEXT NOT NULL,
        started_at TEXT NOT NULL,
        last_active_at TEXT NOT NULL,
        prompt_count INTEGER NOT NULL DEFAULT 0,
        delegated_tasks_count INTEGER NOT NULL DEFAULT 0,
        codex_astra_turns INTEGER NOT NULL DEFAULT 0,
        helium_runs INTEGER NOT NULL DEFAULT 0,
        sonnet_reviews INTEGER NOT NULL DEFAULT 0,
        neon_reviews INTEGER NOT NULL DEFAULT 0,
        sol_reviews INTEGER NOT NULL DEFAULT 0,
        start_codex_5h_pct REAL,
        latest_codex_5h_pct REAL,
        dominant_bottleneck TEXT NOT NULL DEFAULT 'codex'
      );

      CREATE TABLE IF NOT EXISTS routing_decisions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_id TEXT,
        strategy TEXT NOT NULL,
        chosen_family TEXT NOT NULL,
        chosen_model TEXT NOT NULL,
        effort TEXT NOT NULL,
        reason TEXT NOT NULL,
        bottleneck_pool TEXT NOT NULL,
        codex_5h_pct REAL NOT NULL,
        codex_weekly_pct REAL NOT NULL,
        claude_5h_pct REAL NOT NULL,
        claude_weekly_pct REAL NOT NULL,
        gemini_5h_pct REAL NOT NULL,
        gemini_weekly_pct REAL NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quota_snapshots (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        codex_5h_pct REAL NOT NULL,
        codex_weekly_pct REAL NOT NULL,
        claude_5h_pct REAL NOT NULL,
        claude_weekly_pct REAL NOT NULL,
        gemini_5h_pct REAL NOT NULL,
        gemini_weekly_pct REAL NOT NULL,
        bottleneck_pool TEXT NOT NULL,
        bottleneck_window TEXT NOT NULL,
        bottleneck_summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        workspace_path TEXT NOT NULL,
        task_title TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        astra_delegation_json TEXT NOT NULL,
        sol_effort_requested TEXT NOT NULL,
        status TEXT NOT NULL,
        revision_count INTEGER NOT NULL DEFAULT 0,
        review_skipped INTEGER NOT NULL DEFAULT 0,
        review_skip_source TEXT,
        review_skip_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS helium_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        conversation_id TEXT,
        status TEXT NOT NULL,
        duration_seconds REAL NOT NULL,
        changed_files_count INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sol_reviews (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        reviewer_family TEXT NOT NULL DEFAULT 'sol',
        sol_model_id TEXT NOT NULL,
        effort_used TEXT NOT NULL,
        approved INTEGER NOT NULL,
        max_gravity TEXT NOT NULL,
        caught_issues_count INTEGER NOT NULL,
        user_overrode INTEGER NOT NULL DEFAULT 0,
        rejection_headline TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sol_issues (
        id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        gravity TEXT NOT NULL,
        category TEXT NOT NULL,
        subcategory TEXT NOT NULL,
        file_path TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        why_it_matters TEXT NOT NULL,
        suggested_fix TEXT NOT NULL,
        blocking INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS successful_prompts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE,
        workspace_path TEXT NOT NULL,
        task_title TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        helium_objective TEXT NOT NULL,
        sol_effort TEXT NOT NULL,
        reviewer_model TEXT NOT NULL DEFAULT 'gpt-6.2-sol',
        passed_first_try INTEGER NOT NULL,
        revisions_needed INTEGER NOT NULL,
        approved_summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_id TEXT,
        stage TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        effort TEXT,
        used_fallback INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Forward migrations for any pre-existing DB
    this.ensureColumn('tasks', 'session_id', 'TEXT');
    this.ensureColumn('tasks', 'review_skipped', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('tasks', 'review_skip_source', 'TEXT');
    this.ensureColumn('tasks', 'review_skip_reason', 'TEXT');
    this.ensureColumn('sol_reviews', 'reviewer_family', "TEXT NOT NULL DEFAULT 'sol'");
    this.ensureColumn('successful_prompts', 'reviewer_model', "TEXT NOT NULL DEFAULT 'gpt-6.2-sol'");

    this.persistToDisk();
  }

  private persistToDisk(): void {
    if (!this.db) return;
    const data = this.db.export();
    const tmpPath = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, this.dbPath);
  }

  private appendAuditLog(eventType: string, payload: Record<string, unknown>): void {
    try {
      const entry = JSON.stringify({
        timestamp: new Date().toISOString(),
        event: eventType,
        ...payload,
      });
      fs.appendFileSync(this.jsonlPath, entry + '\n', 'utf8');
    } catch {
      // non-fatal
    }
  }

  private queryAll(sql: string, params: any[] = []): Record<string, any>[] {
    if (!this.db) throw new Error('TelemetryStore not initialized');
    const stmt = this.db.prepare(sql);
    const rows: Record<string, any>[] = [];
    try {
      if (params.length > 0) stmt.bind(params);
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  public async ensureSession(params: {
    sessionId: string;
    workspacePath: string;
    codex5hPct?: number | null;
    bottleneckPool?: QuotaPoolId;
  }): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    const existing = this.queryAll(`SELECT id, start_codex_5h_pct FROM sessions WHERE id = ?`, [
      params.sessionId,
    ]);

    if (existing.length === 0) {
      this.db!.run(
        `INSERT INTO sessions (id, workspace_path, started_at, last_active_at, start_codex_5h_pct, latest_codex_5h_pct, dominant_bottleneck)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          params.sessionId,
          params.workspacePath,
          now,
          now,
          params.codex5hPct ?? null,
          params.codex5hPct ?? null,
          params.bottleneckPool ?? 'codex',
        ]
      );
      this.appendAuditLog('session_started', {
        sessionId: params.sessionId,
        workspacePath: params.workspacePath,
        codex5hPct: params.codex5hPct ?? null,
      });
    } else {
      const startVal =
        existing[0].start_codex_5h_pct !== null && existing[0].start_codex_5h_pct !== undefined
          ? existing[0].start_codex_5h_pct
          : (params.codex5hPct ?? null);
      this.db!.run(
        `UPDATE sessions
         SET last_active_at = ?,
             start_codex_5h_pct = ?,
             latest_codex_5h_pct = COALESCE(?, latest_codex_5h_pct),
             dominant_bottleneck = COALESCE(?, dominant_bottleneck)
         WHERE id = ?`,
        [
          now,
          startVal,
          params.codex5hPct ?? null,
          params.bottleneckPool ?? null,
          params.sessionId,
        ]
      );
    }
    this.persistToDisk();
  }

  public async incrementSessionCounter(
    sessionId: string,
    field:
      | 'prompt_count'
      | 'delegated_tasks_count'
      | 'codex_astra_turns'
      | 'helium_runs'
      | 'sonnet_reviews'
      | 'neon_reviews'
      | 'sol_reviews'
  ): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    this.db!.run(
      `UPDATE sessions SET ${field} = ${field} + 1, last_active_at = ? WHERE id = ?`,
      [now, sessionId]
    );
    this.persistToDisk();
  }

  public async recordQuotaSnapshot(
    snapshot: LiveQuotaSnapshot,
    sessionId?: string | null
  ): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    this.db!.run(
      `INSERT INTO quota_snapshots (id, session_id, codex_5h_pct, codex_weekly_pct, claude_5h_pct, claude_weekly_pct, gemini_5h_pct, gemini_weekly_pct, bottleneck_pool, bottleneck_window, bottleneck_summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        sessionId ?? null,
        snapshot.codex.fiveHour.remainingPct,
        snapshot.codex.weekly.remainingPct,
        snapshot.claude.fiveHour.remainingPct,
        snapshot.claude.weekly.remainingPct,
        snapshot.gemini.fiveHour.remainingPct,
        snapshot.gemini.weekly.remainingPct,
        snapshot.bottleneckPool,
        snapshot.bottleneckWindow,
        snapshot.bottleneckSummary,
        now,
      ]
    );

    if (sessionId) {
      this.db!.run(
        `UPDATE sessions SET latest_codex_5h_pct = ?, dominant_bottleneck = ?, last_active_at = ? WHERE id = ?`,
        [snapshot.codex.fiveHour.remainingPct, snapshot.bottleneckPool, now, sessionId]
      );
    }

    this.persistToDisk();
  }

  public async recordRoutingDecision(params: {
    sessionId: string;
    taskId?: string | null;
    decision: ReviewerRoutingDecision;
    effortUsed?: string;
  }): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    const d = params.decision;
    const effortToStore = params.effortUsed ?? d.effort;
    this.db!.run(
      `INSERT INTO routing_decisions (id, session_id, task_id, strategy, chosen_family, chosen_model, effort, reason, bottleneck_pool, codex_5h_pct, codex_weekly_pct, claude_5h_pct, claude_weekly_pct, gemini_5h_pct, gemini_weekly_pct, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        params.sessionId,
        params.taskId ?? null,
        d.strategy,
        d.family,
        d.modelId,
        effortToStore,
        d.reason,
        d.bottleneckPool,
        d.quotaAtDecision.codex5h,
        d.quotaAtDecision.codexWeekly,
        d.quotaAtDecision.claude5h,
        d.quotaAtDecision.claudeWeekly,
        d.quotaAtDecision.gemini5h,
        d.quotaAtDecision.geminiWeekly,
        now,
      ]
    );
    this.persistToDisk();
    this.appendAuditLog('reviewer_routed', {
      sessionId: params.sessionId,
      taskId: params.taskId ?? null,
      ...d,
      effortUsed: effortToStore,
    });
  }

  public async createTask(params: {
    taskId: string;
    sessionId?: string;
    workspacePath: string;
    userPrompt: string;
    delegation: AstraDelegation;
    solEffortRequested?: string;
  }): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    const effortRequested =
      params.solEffortRequested ?? params.delegation.sol_verification.effort ?? 'medium';
    this.db!.run(
      `INSERT INTO tasks (id, session_id, workspace_path, task_title, user_prompt, astra_delegation_json, sol_effort_requested, status, revision_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', 0, ?, ?)`,
      [
        params.taskId,
        params.sessionId ?? null,
        params.workspacePath,
        params.delegation.task_title,
        params.userPrompt,
        JSON.stringify(params.delegation),
        effortRequested,
        now,
        now,
      ]
    );
    this.persistToDisk();
    this.appendAuditLog('task_created', {
      taskId: params.taskId,
      sessionId: params.sessionId,
      taskTitle: params.delegation.task_title,
      solEffort: effortRequested,
      userPrompt: params.userPrompt,
    });
  }

  public async updateTaskDelegation(
    taskId: string,
    delegation: AstraDelegation,
    solEffortRequested?: string
  ): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    const effortRequested =
      solEffortRequested ?? delegation.sol_verification.effort ?? 'medium';
    this.db!.run(
      `UPDATE tasks SET task_title = ?, astra_delegation_json = ?, sol_effort_requested = ?, updated_at = ? WHERE id = ?`,
      [
        delegation.task_title,
        JSON.stringify(delegation),
        effortRequested,
        now,
        taskId,
      ]
    );
    this.persistToDisk();
  }

  public async recordHeliumRun(params: {
    taskId: string;
    attemptNumber: number;
    modelId: string;
    conversationId: string | null;
    status: string;
    durationSeconds: number;
    changedFilesCount: number;
  }): Promise<string> {
    await this.ensureInitialized();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db!.run(
      `INSERT INTO helium_runs (id, task_id, attempt_number, model_id, conversation_id, status, duration_seconds, changed_files_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.taskId,
        params.attemptNumber,
        params.modelId,
        params.conversationId,
        params.status,
        params.durationSeconds,
        params.changedFilesCount,
        now,
      ]
    );
    this.persistToDisk();
    this.appendAuditLog('helium_completed', { ...params, runId: id });
    return id;
  }

  public async recordSolReview(params: {
    taskId: string;
    attemptNumber: number;
    reviewerFamily?: ReviewerFamily;
    modelId: string;
    effortUsed: string;
    verdict: SolVerdictOutput;
  }): Promise<string> {
    await this.ensureInitialized();
    const reviewId = crypto.randomUUID();
    const now = new Date().toISOString();
    const family = params.reviewerFamily ?? 'sol';
    const blockingIssues = params.verdict.approved ? [] : params.verdict.issues;

    this.db!.run(
      `INSERT INTO sol_reviews (id, task_id, attempt_number, reviewer_family, sol_model_id, effort_used, approved, max_gravity, caught_issues_count, user_overrode, rejection_headline, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        reviewId,
        params.taskId,
        params.attemptNumber,
        family,
        params.modelId,
        params.effortUsed,
        params.verdict.approved ? 1 : 0,
        params.verdict.max_gravity,
        blockingIssues.length,
        params.verdict.rejection_headline,
        now,
      ]
    );

    for (const issue of params.verdict.issues) {
      this.db!.run(
        `INSERT INTO sol_issues (id, review_id, task_id, gravity, category, subcategory, file_path, start_line, end_line, why_it_matters, suggested_fix, blocking, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          crypto.randomUUID(),
          reviewId,
          params.taskId,
          issue.gravity,
          issue.category,
          issue.subcategory,
          issue.file,
          issue.start_line,
          issue.end_line,
          issue.why_it_matters,
          issue.suggested_fix,
          params.verdict.approved ? 0 : 1,
          now,
        ]
      );
    }

    for (const lowNote of params.verdict.optional_low_notes || []) {
      if (!lowNote.trim()) continue;
      this.db!.run(
        `INSERT INTO sol_issues (id, review_id, task_id, gravity, category, subcategory, file_path, start_line, end_line, why_it_matters, suggested_fix, blocking, created_at)
         VALUES (?, ?, ?, 'low', 'future_landmine', 'style_or_nit', '(note)', 1, 1, ?, '', 0, ?)`,
        [crypto.randomUUID(), reviewId, params.taskId, lowNote.trim(), now]
      );
    }

    this.persistToDisk();
    this.appendAuditLog('review_completed', {
      reviewId,
      taskId: params.taskId,
      attemptNumber: params.attemptNumber,
      reviewerFamily: family,
      reviewerModel: params.modelId,
      effortUsed: params.effortUsed,
      approved: params.verdict.approved,
      maxGravity: params.verdict.max_gravity,
      issueCount: params.verdict.issues.length,
      rejectionHeadline: params.verdict.rejection_headline,
    });

    return reviewId;
  }

  public async finalizeTask(params: {
    taskId: string;
    status: FinalTaskStatus;
    revisionCount: number;
    reviewerModel?: string;
    approvedSummary?: string;
    overriddenReviewId?: string | null;
    reviewSkipped?: boolean;
    reviewSkipSource?: ReviewSkipSource | null;
    reviewSkipReason?: string | null;
  }): Promise<void> {
    await this.ensureInitialized();
    const now = new Date().toISOString();
    const isSkipped = params.status === 'completed_no_review' || Boolean(params.reviewSkipped);

    this.db!.run(
      `UPDATE tasks
       SET status = ?, revision_count = ?, review_skipped = ?, review_skip_source = ?, review_skip_reason = ?, updated_at = ?
       WHERE id = ?`,
      [
        params.status,
        params.revisionCount,
        isSkipped ? 1 : 0,
        isSkipped ? (params.reviewSkipSource ?? null) : null,
        isSkipped ? (params.reviewSkipReason ?? null) : null,
        now,
        params.taskId,
      ]
    );

    if (params.overriddenReviewId) {
      this.db!.run(`UPDATE sol_reviews SET user_overrode = 1 WHERE id = ?`, [
        params.overriddenReviewId,
      ]);
    }

    if (
      params.status === 'approved_first_pass' ||
      params.status === 'approved_after_revisions' ||
      params.status === 'overridden'
    ) {
      const taskRows = this.queryAll(`SELECT * FROM tasks WHERE id = ?`, [params.taskId]);
      if (taskRows.length > 0) {
        const t = taskRows[0];
        let heliumObjective = '';
        try {
          const del = JSON.parse(String(t.astra_delegation_json)) as AstraDelegation;
          heliumObjective = del.helium_instructions.objective;
        } catch {
          heliumObjective = '';
        }

        this.db!.run(
          `INSERT OR REPLACE INTO successful_prompts (id, task_id, workspace_path, task_title, user_prompt, helium_objective, sol_effort, reviewer_model, passed_first_try, revisions_needed, approved_summary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            params.taskId,
            String(t.workspace_path),
            String(t.task_title),
            String(t.user_prompt),
            heliumObjective,
            String(t.sol_effort_requested),
            params.reviewerModel ?? 'gpt-6.2-sol',
            params.revisionCount === 0 && params.status === 'approved_first_pass' ? 1 : 0,
            params.revisionCount,
            params.approvedSummary ?? '',
            now,
          ]
        );
      }
    }

    this.persistToDisk();
    this.appendAuditLog('task_finalized', { ...params });
  }

  public async getSummary(): Promise<TelemetrySummary> {
    await this.ensureInitialized();

    const taskCounts = this.queryAll(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'approved_first_pass' THEN 1 ELSE 0 END) AS first_pass,
        SUM(CASE WHEN status = 'approved_after_revisions' THEN 1 ELSE 0 END) AS after_rev,
        SUM(CASE WHEN status = 'overridden' THEN 1 ELSE 0 END) AS overridden,
        SUM(CASE WHEN status = 'completed_no_review' THEN 1 ELSE 0 END) AS completed_no_review,
        SUM(CASE WHEN status = 'completed_no_review' AND review_skip_source = 'setting' THEN 1 ELSE 0 END) AS skipped_by_setting,
        SUM(CASE WHEN status = 'completed_no_review' AND review_skip_source = 'astra' THEN 1 ELSE 0 END) AS skipped_by_astra
      FROM tasks
      WHERE status != 'in_progress'
    `)[0] || {
      total: 0,
      first_pass: 0,
      after_rev: 0,
      overridden: 0,
      completed_no_review: 0,
      skipped_by_setting: 0,
      skipped_by_astra: 0,
    };

    const reviewCounts = this.queryAll(`
      SELECT
        COUNT(*) AS total_reviews,
        SUM(CASE WHEN approved = 0 THEN 1 ELSE 0 END) AS rejected_reviews,
        SUM(CASE WHEN user_overrode = 1 THEN 1 ELSE 0 END) AS overridden_reviews,
        SUM(CASE WHEN reviewer_family != 'sol' THEN 1 ELSE 0 END) AS offloaded_reviews
      FROM sol_reviews
    `)[0] || {
      total_reviews: 0,
      rejected_reviews: 0,
      overridden_reviews: 0,
      offloaded_reviews: 0,
    };

    const totalTasks = Number(taskCounts.total || 0);
    const approvedFirstPass = Number(taskCounts.first_pass || 0);
    const approvedAfterRevisions = Number(taskCounts.after_rev || 0);
    const overriddenByUser = Number(taskCounts.overridden || 0);
    const completedWithoutReview = Number(taskCounts.completed_no_review || 0);
    const skippedBySetting = Number(taskCounts.skipped_by_setting || 0);
    const skippedByAstra = Number(taskCounts.skipped_by_astra || 0);
    const reviewedTaskTotal = approvedFirstPass + approvedAfterRevisions + overriddenByUser;

    const totalSolReviews = Number(reviewCounts.total_reviews || 0);
    const reviewsWithCaughtIssues = Number(reviewCounts.rejected_reviews || 0);
    const overriddenReviews = Number(reviewCounts.overridden_reviews || 0);
    const codexReviewsOffloadedCount = Number(reviewCounts.offloaded_reviews || 0);

    const solCatchRatePct =
      totalSolReviews > 0 ? Math.round((reviewsWithCaughtIssues / totalSolReviews) * 1000) / 10 : 0;
    const firstPassApprovalRatePct =
      reviewedTaskTotal > 0 ? Math.round((approvedFirstPass / reviewedTaskTotal) * 1000) / 10 : 0;
    const overrideFalsePositivePct =
      reviewsWithCaughtIssues > 0
        ? Math.round((overriddenReviews / reviewsWithCaughtIssues) * 1000) / 10
        : 0;

    const reviewerFamilyBreakdown = this.queryAll(`
      SELECT
        reviewer_family AS family,
        COUNT(*) AS reviews,
        SUM(CASE WHEN approved = 0 THEN 1 ELSE 0 END) AS caught
      FROM sol_reviews
      GROUP BY reviewer_family
      ORDER BY reviews DESC
    `).map((r) => ({
      family: String(r.family),
      reviews: Number(r.reviews || 0),
      caught: Number(r.caught || 0),
    }));

    const bnRows = this.queryAll(`
      SELECT bottleneck_pool AS pool, COUNT(*) AS cnt
      FROM quota_snapshots
      GROUP BY bottleneck_pool
      ORDER BY cnt DESC
    `);
    const totalBn = bnRows.reduce((acc, r) => acc + Number(r.cnt || 0), 0);
    const bottleneckBreakdown = bnRows.map((r) => {
      const occ = Number(r.cnt || 0);
      return {
        pool: String(r.pool),
        occurrences: occ,
        sharePct: totalBn > 0 ? Math.round((occ / totalBn) * 1000) / 10 : 0,
      };
    });

    const gravityCounts: Record<IssueGravity, number> = {
      low: 0,
      medium: 0,
      high: 0,
      critical: 0,
    };
    for (const row of this.queryAll(
      `SELECT gravity, COUNT(*) AS cnt FROM sol_issues GROUP BY gravity`
    )) {
      const g = String(row.gravity) as IssueGravity;
      if (g in gravityCounts) {
        gravityCounts[g] = Number(row.cnt || 0);
      }
    }

    const categoryCounts: Record<IssueCategory, number> = {
      task_inconsistency: 0,
      future_landmine: 0,
    };
    for (const row of this.queryAll(
      `SELECT category, COUNT(*) AS cnt FROM sol_issues WHERE blocking = 1 GROUP BY category`
    )) {
      const c = String(row.category) as IssueCategory;
      if (c in categoryCounts) {
        categoryCounts[c] = Number(row.cnt || 0);
      }
    }

    const effortStats = this.queryAll(`
      SELECT
        effort_used AS effort,
        COUNT(*) AS reviews,
        SUM(CASE WHEN approved = 0 THEN 1 ELSE 0 END) AS caught
      FROM sol_reviews
      GROUP BY effort_used
      ORDER BY reviews DESC
    `).map((r) => ({
      effort: String(r.effort),
      reviews: Number(r.reviews || 0),
      caught: Number(r.caught || 0),
    }));

    const recentSessions: SessionUsageRecord[] = this.queryAll(`
      SELECT * FROM sessions
      ORDER BY last_active_at DESC
      LIMIT 25
    `).map((r) => {
      const sonnet = Number(r.sonnet_reviews || 0);
      const neon = Number(r.neon_reviews || 0);
      return {
        id: String(r.id),
        workspacePath: String(r.workspace_path),
        startedAt: String(r.started_at),
        lastActiveAt: String(r.last_active_at),
        promptCount: Number(r.prompt_count || 0),
        delegatedTasksCount: Number(r.delegated_tasks_count || 0),
        codexAstraTurns: Number(r.codex_astra_turns || 0),
        heliumRuns: Number(r.helium_runs || 0),
        sonnetReviews: sonnet,
        neonReviews: neon,
        solReviews: Number(r.sol_reviews || 0),
        codexReviewsOffloaded: sonnet + neon,
        startCodex5hPct:
          r.start_codex_5h_pct !== null && r.start_codex_5h_pct !== undefined
            ? Number(r.start_codex_5h_pct)
            : null,
        latestCodex5hPct:
          r.latest_codex_5h_pct !== null && r.latest_codex_5h_pct !== undefined
            ? Number(r.latest_codex_5h_pct)
            : null,
        dominantBottleneck: String(r.dominant_bottleneck || 'codex'),
      };
    });

    const recentRoutingDecisions: RoutingDecisionLogRecord[] = this.queryAll(`
      SELECT * FROM routing_decisions
      ORDER BY created_at DESC
      LIMIT 35
    `).map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      taskId: r.task_id ? String(r.task_id) : null,
      createdAt: String(r.created_at),
      strategy: String(r.strategy),
      chosenFamily: String(r.chosen_family) as ReviewerFamily,
      chosenModel: String(r.chosen_model),
      effort: String(r.effort),
      reason: String(r.reason),
      bottleneckPool: String(r.bottleneck_pool) as QuotaPoolId,
      codex5hPct: Number(r.codex_5h_pct || 0),
      codexWeeklyPct: Number(r.codex_weekly_pct || 0),
      claude5hPct: Number(r.claude_5h_pct || 0),
      claudeWeeklyPct: Number(r.claude_weekly_pct || 0),
      gemini5hPct: Number(r.gemini_5h_pct || 0),
      geminiWeeklyPct: Number(r.gemini_weekly_pct || 0),
    }));

    const recentSuccessfulPrompts = this.queryAll(`
      SELECT * FROM successful_prompts
      ORDER BY created_at DESC
      LIMIT 30
    `).map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      createdAt: String(r.created_at),
      userPrompt: String(r.user_prompt),
      taskTitle: String(r.task_title),
      heliumObjective: String(r.helium_objective),
      solEffort: String(r.sol_effort),
      reviewerModel: String(r.reviewer_model || 'gpt-6.2-sol'),
      passedFirstTry: Boolean(r.passed_first_try),
      revisionsNeeded: Number(r.revisions_needed || 0),
      approvedSummary: String(r.approved_summary),
    }));

    const recentCaughtIssues = this.queryAll(`
      SELECT
        i.*,
        t.task_title,
        r.user_overrode,
        r.sol_model_id
      FROM sol_issues i
      JOIN sol_reviews r ON r.id = i.review_id
      JOIN tasks t ON t.id = i.task_id
      ORDER BY i.created_at DESC
      LIMIT 40
    `).map((r) => ({
      id: String(r.id),
      taskId: String(r.task_id),
      createdAt: String(r.created_at),
      taskTitle: String(r.task_title),
      reviewerModel: String(r.sol_model_id || 'gpt-6.2-sol'),
      gravity: String(r.gravity) as IssueGravity,
      category: String(r.category) as IssueCategory,
      subcategory: String(r.subcategory) as IssueSubcategory,
      file: String(r.file_path),
      startLine: Number(r.start_line || 1),
      whyItMatters: String(r.why_it_matters),
      userOverrode: Boolean(r.user_overrode),
    }));

    return {
      totalTasks,
      approvedFirstPass,
      approvedAfterRevisions,
      overriddenByUser,
      completedWithoutReview,
      skippedBySetting,
      skippedByAstra,
      totalSolReviews,
      reviewsWithCaughtIssues,
      solCatchRatePct,
      firstPassApprovalRatePct,
      overrideFalsePositivePct,
      codexReviewsOffloadedCount,
      reviewerFamilyBreakdown,
      bottleneckBreakdown,
      gravityCounts,
      categoryCounts,
      effortStats,
      recentSessions,
      recentRoutingDecisions,
      recentSuccessfulPrompts,
      recentCaughtIssues,
      modelQuotaUsage: this.usageJournal.getSummary(),
    };
  }

  public async recordAgentTurn(params: {
    sessionId: string;
    taskId?: string | null;
    stage: 'astra_planning' | 'astra_escalation' | 'sol_followup';
    provider: 'codex' | 'antigravity';
    modelId: string;
    effort?: string | null;
    usedFallback: boolean;
    outcome: string;
  }): Promise<void> {
    await this.ensureInitialized();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db!.run(
      `INSERT INTO agent_turns (id, session_id, task_id, stage, provider, model_id, effort, used_fallback, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        params.sessionId,
        params.taskId ?? null,
        params.stage,
        params.provider,
        params.modelId,
        params.effort ?? null,
        params.usedFallback ? 1 : 0,
        params.outcome,
        now,
      ]
    );
    this.persistToDisk();
    this.appendAuditLog('agent_turn', {
      id,
      sessionId: params.sessionId,
      taskId: params.taskId ?? null,
      stage: params.stage,
      provider: params.provider,
      modelId: params.modelId,
      effort: params.effort ?? null,
      usedFallback: params.usedFallback,
      outcome: params.outcome,
    });
  }

  public async exportBundle(): Promise<Record<string, unknown>> {
    await this.ensureInitialized();
    return {
      exportedAt: new Date().toISOString(),
      databasePath: this.dbPath,
      auditLogPath: this.jsonlPath,
      summary: await this.getSummary(),
      sessions: this.queryAll(`SELECT * FROM sessions ORDER BY last_active_at DESC`),
      routingDecisions: this.queryAll(`SELECT * FROM routing_decisions ORDER BY created_at DESC`),
      quotaSnapshots: this.queryAll(`SELECT * FROM quota_snapshots ORDER BY created_at DESC LIMIT 200`),
      tasks: this.queryAll(`SELECT * FROM tasks ORDER BY created_at DESC`),
      solReviews: this.queryAll(`SELECT * FROM sol_reviews ORDER BY created_at DESC`),
      solIssues: this.queryAll(`SELECT * FROM sol_issues ORDER BY created_at DESC`),
      agentTurns: this.queryAll(`SELECT * FROM agent_turns ORDER BY created_at DESC`),
      successfulPrompts: this.queryAll(`SELECT * FROM successful_prompts ORDER BY created_at DESC`),
      modelQuotaUsage: {
        metadataOnly: true,
        summary: this.usageJournal.getSummary(),
        recentRecords: this.usageJournal.getMetadataRecords(500),
      },
    };
  }

  public dispose(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.initPromise = null;
  }
}
