import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Plot, PlotCheckStatus, RunStatus, Study } from "../shared/contracts.js";
import type { Draft, Run } from "./engine.js";

export type Quote = {
  quote_id: string;
  draft: Draft;
  plot: Plot;
  status: PlotCheckStatus;
  credits: number | null;
  created_at: number;
};

type QuoteRow = Omit<Quote, "plot" | "draft"> & { plot: string; draft: string };

export type StoredStudy = {
  study_key: string;
  study_id: string;
  quote_id: string;
  preparation_attempt: number;
  pending_credits: number | null;
};

type LaunchedStudy = StoredStudy & Study & { finished_at: string | null };

export type AttemptOutcome =
  | "refused_input" | "refused_quote" | "refused_price" | "refused_limit" | "refused_changed"
  | "refused_unavailable" | "retryable" | "launched" | "returned_existing";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function localDay(time: number): string {
  const date = new Date(time);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function finishedAt(run: Run): string | null {
  return run.completed_at ?? run.failed_at ?? run.cancelled_at ?? null;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "plugin.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS quotes (
        quote_id TEXT PRIMARY KEY,
        draft TEXT NOT NULL,
        plot TEXT NOT NULL,
        status TEXT NOT NULL,
        credits INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS studies (
        study_key TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        day TEXT NOT NULL,
        study_id TEXT NOT NULL UNIQUE,
        quote_id TEXT NOT NULL REFERENCES quotes(quote_id),
        preparation_attempt INTEGER NOT NULL DEFAULT 1,
        pending_credits INTEGER,
        project_id INTEGER,
        run_id TEXT UNIQUE,
        status TEXT,
        launched_at TEXT,
        launched_day TEXT,
        free_cancel_until TEXT,
        credits_charged INTEGER,
        finished_at TEXT,
        run_updated_at TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS launch_attempts (
        id INTEGER PRIMARY KEY,
        quote_id TEXT,
        study_key TEXT,
        approved_credits INTEGER,
        attempted_at INTEGER NOT NULL,
        outcome TEXT NOT NULL DEFAULT 'received'
      ) STRICT;

      CREATE INDEX IF NOT EXISTS studies_scope ON studies(scope_key, day);
      CREATE INDEX IF NOT EXISTS study_attempts ON launch_attempts(study_key);
    `);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  saveQuote(quote: Quote): void {
    this.db.prepare("INSERT INTO quotes VALUES (?, ?, ?, ?, ?, ?)").run(
      quote.quote_id, JSON.stringify(quote.draft), JSON.stringify(quote.plot),
      quote.status, quote.credits, quote.created_at,
    );
  }

  quote(id: string): Quote | undefined {
    const record = this.db.prepare("SELECT * FROM quotes WHERE quote_id = ?").get(id) as QuoteRow | undefined;
    if (!record) return undefined;
    return { ...record, draft: JSON.parse(record.draft) as Draft, plot: JSON.parse(record.plot) as Plot };
  }

  hasAerial(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM quotes WHERE quote_id = ? AND plot ->> 'aerial_url' IS NOT NULL").get(id) !== undefined;
  }

  launchedToday(scopeKey: string, day: string): LaunchedStudy | undefined {
    return this.db.prepare(`
      SELECT * FROM studies WHERE scope_key = ? AND launched_day = ? AND run_id IS NOT NULL
    `).get(scopeKey, day) as LaunchedStudy | undefined;
  }

  reusableStudy(scopeKey: string, day: string, quoteId: string): StoredStudy | LaunchedStudy | undefined {
    return this.db.prepare(`
      SELECT * FROM studies WHERE scope_key = ? AND
        (day = ? OR launched_day = ? OR pending_credits IS NOT NULL OR (quote_id = ? AND run_id IS NOT NULL))
      ORDER BY CASE WHEN launched_day = ? THEN 0 WHEN pending_credits IS NOT NULL THEN 1
        WHEN run_id IS NOT NULL THEN 2 ELSE 3 END, day DESC LIMIT 1
    `).get(scopeKey, day, day, quoteId, day) as StoredStudy | LaunchedStudy | undefined;
  }

  lookupStudy({ study_id, run_id }: { study_id?: string; run_id?: string }): LaunchedStudy | undefined {
    return this.db.prepare(`
      SELECT * FROM studies WHERE run_id IS NOT NULL AND (study_id = ? OR run_id = ?)
    `).get(study_id ?? null, run_id ?? null) as LaunchedStudy | undefined;
  }

  launchedStudies(): LaunchedStudy[] {
    return this.db.prepare("SELECT * FROM studies WHERE run_id IS NOT NULL ORDER BY launched_at DESC, rowid DESC")
      .all() as LaunchedStudy[];
  }

  startAttempt(now: number, quoteId?: string, approved?: number): number {
    return Number(this.db.prepare(`
      INSERT INTO launch_attempts (quote_id, approved_credits, attempted_at) VALUES (?, ?, ?)
    `).run(quoteId && uuid.test(quoteId) ? quoteId : null, approved ?? null, now).lastInsertRowid);
  }

  linkAttempt(attemptId: number, studyKey: string): void {
    this.db.prepare("UPDATE launch_attempts SET study_key = ? WHERE id = ?").run(studyKey, attemptId);
  }

  finishAttempt(attemptId: number, outcome: AttemptOutcome): void {
    this.db.prepare("UPDATE launch_attempts SET outcome = ? WHERE id = ? AND outcome = 'received'").run(outcome, attemptId);
  }

  attemptCount(studyKey: string): number {
    const row = this.db.prepare("SELECT count(*) AS count FROM launch_attempts WHERE study_key = ?").get(studyKey);
    return Number(row?.count);
  }

  admit(study: StoredStudy | undefined, studyKey: string, scopeKey: string, quoteId: string, day: string, limit: number) {
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT count(*) AS count FROM studies WHERE study_key != ? AND (launched_day = ? OR pending_credits IS NOT NULL)
      `).get(studyKey, day);
      if (Number(row?.count) >= limit) return undefined;
      if (study) return study;
      const studyId = randomUUID();
      this.db.prepare("INSERT INTO studies (study_key, scope_key, day, study_id, quote_id) VALUES (?, ?, ?, ?, ?)")
        .run(studyKey, scopeKey, day, studyId, quoteId);
      return {
        study_key: studyKey, study_id: studyId, quote_id: quoteId, preparation_attempt: 1, pending_credits: null,
      };
    });
  }

  advancePreparation(study: StoredStudy, quoteId: string): StoredStudy {
    this.db.prepare(`
      UPDATE studies SET preparation_attempt = preparation_attempt + 1, quote_id = ?, pending_credits = NULL
      WHERE study_key = ? AND run_id IS NULL
    `).run(quoteId, study.study_key);
    return { ...study, quote_id: quoteId, preparation_attempt: study.preparation_attempt + 1, pending_credits: null };
  }

  markPending(studyKey: string, credits: number | null): void {
    this.db.prepare("UPDATE studies SET pending_credits = ? WHERE study_key = ? AND run_id IS NULL")
      .run(credits, studyKey);
  }

  saveLaunch(study: StoredStudy, run: Run, credits: number, freeCancelUntil: string | null, attemptId: number, replayed: boolean): Study {
    const record: Study = {
      study_id: study.study_id, project_id: run.project_id, run_id: run.run_uuid, status: run.status,
      launched_at: run.created_at, credits_charged: credits, free_cancel_until: freeCancelUntil,
    };
    this.transaction(() => {
      this.db.prepare(`
        UPDATE studies SET project_id = ?, run_id = ?, status = ?, launched_at = ?, launched_day = ?,
          free_cancel_until = ?, credits_charged = ?, finished_at = ?, run_updated_at = ?, pending_credits = NULL
        WHERE study_key = ?
      `).run(record.project_id, record.run_id, record.status, record.launched_at,
        localDay(Date.parse(record.launched_at)), freeCancelUntil, credits, finishedAt(run),
        run.updated_at ?? null, study.study_key);
      this.finishAttempt(attemptId, replayed ? "returned_existing" : "launched");
    });
    return record;
  }

  refreshRun(run: Run): void {
    const terminal: RunStatus[] = ["completed", "cancelled", "failed"];
    const timestamp = run.updated_at ?? run.created_at;
    this.db.prepare(`
      UPDATE studies SET status = ?, finished_at = ?, run_updated_at = ?
      WHERE run_id = ? AND (run_updated_at IS NULL OR run_updated_at <= ?)
        AND (status NOT IN ('completed', 'failed', 'cancelled') OR status = ?)
    `).run(run.status, terminal.includes(run.status) ? finishedAt(run) : null, timestamp, run.run_uuid, timestamp, run.status);
  }

  healthy(): boolean {
    return this.db.prepare("SELECT 1 AS ok").get()?.ok === 1;
  }

  close(): void {
    this.db.close();
  }
}
