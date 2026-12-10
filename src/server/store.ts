import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Plot, PlotCheckStatus, RunStatus, Study } from "../shared/contracts.js";
import type { Draft, Run } from "./engine.js";
import type { StudyEventName } from "./events/definitions.js";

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

export type EventSubscription = {
  id: string;
  principal: string;
  url: string;
  name: StudyEventName;
  run_id: string | null;
  secret: string;
  expires_at: number;
};

export type StoredEvent = {
  event_id: string;
  run_id: string;
  name: StudyEventName;
  body: Uint8Array;
  report_asset_id: number | null;
};

type DeliveryAttempt = { event_id: string; subscription_id: string; attempt: number };

export type ClaimedDelivery = DeliveryAttempt & Pick<EventSubscription, "url" | "secret">
  & Pick<StoredEvent, "name" | "run_id" | "body"> & {
  previous_secret: string | null;
  rotation_until: number | null;
};

const maxDeliveryAttempts = 5;
const deliveryLeaseMs = 30_000;
const retryBaseMs = 15_000;
const secretRotationMs = 5 * 60_000;

export type AttemptOutcome =
  | "refused_input" | "refused_quote" | "refused_price" | "refused_limit" | "refused_changed"
  | "refused_credits" | "refused_unavailable" | "retryable" | "launched" | "returned_existing";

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

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        principal TEXT NOT NULL,
        url TEXT NOT NULL,
        name TEXT NOT NULL,
        run_id TEXT REFERENCES studies(run_id),
        secret TEXT NOT NULL,
        previous_secret TEXT,
        rotation_until INTEGER,
        expires_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      ) STRICT;

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE REFERENCES studies(run_id),
        name TEXT NOT NULL,
        body BLOB NOT NULL,
        report_asset_id INTEGER
      ) STRICT;

      CREATE TABLE IF NOT EXISTS event_queue (
        event_id TEXT NOT NULL REFERENCES events(event_id),
        subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
        state TEXT NOT NULL DEFAULT 'queued',
        attempts INTEGER NOT NULL DEFAULT 0,
        ready_at INTEGER NOT NULL,
        PRIMARY KEY (event_id, subscription_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS deliveries (
        event_id TEXT NOT NULL,
        subscription_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        http_status INTEGER,
        result TEXT,
        PRIMARY KEY (event_id, subscription_id, attempt),
        FOREIGN KEY (event_id, subscription_id) REFERENCES event_queue(event_id, subscription_id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS event_queue_ready ON event_queue(state, ready_at);
    `);
    this.migrateSettings();
  }

  private migrateSettings(): void {
    this.transaction(() => {
      if (this.db.prepare("PRAGMA user_version").get()?.user_version !== 0) return;
      const existing = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'settings'").get();
      if (existing) this.db.exec("ALTER TABLE settings RENAME TO previous_settings");
      this.db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY CHECK (key = 'dailyStudyLimit'),
          value INTEGER NOT NULL CHECK (value >= 0)
        ) STRICT
      `);
      if (existing) {
        this.db.exec(`
          INSERT INTO settings (key, value) SELECT key, value FROM previous_settings;
          DROP TABLE previous_settings;
        `);
      }
      this.db.exec("PRAGMA user_version = 1");
    });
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

  studiesWithoutEvents(): LaunchedStudy[] {
    return this.db.prepare(`
      SELECT studies.* FROM studies WHERE run_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM events WHERE events.run_id = studies.run_id)
    `).all() as LaunchedStudy[];
  }

  saveSubscription(subscription: EventSubscription, now: number): void {
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO subscriptions (id, principal, url, name, run_id, secret, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET active = 1, expires_at = excluded.expires_at, secret = excluded.secret,
          previous_secret = CASE WHEN subscriptions.secret <> excluded.secret
            THEN subscriptions.secret ELSE subscriptions.previous_secret END,
          rotation_until = CASE WHEN subscriptions.secret <> excluded.secret
            THEN ? ELSE subscriptions.rotation_until END
      `).run(subscription.id, subscription.principal, subscription.url, subscription.name, subscription.run_id,
        subscription.secret, subscription.expires_at, now + secretRotationMs);

      if (subscription.run_id !== null) {
        this.db.prepare(`
          INSERT OR IGNORE INTO event_queue (event_id, subscription_id, ready_at)
          SELECT event_id, ?, ? FROM events WHERE run_id = ? AND name = ?
        `).run(subscription.id, now, subscription.run_id, subscription.name);
      }
    });
  }

  deactivateSubscription(id: string, principal: string): void {
    this.db.prepare("UPDATE subscriptions SET active = 0 WHERE id = ? AND principal = ?").run(id, principal);
  }

  eventForRun(runId: string): StoredEvent | undefined {
    return this.db.prepare("SELECT * FROM events WHERE run_id = ?").get(runId) as StoredEvent | undefined;
  }

  recordEvent(event: StoredEvent, now: number): StoredEvent {
    return this.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT INTO events (event_id, run_id, name, body, report_asset_id) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO NOTHING
      `).run(event.event_id, event.run_id, event.name, event.body, event.report_asset_id);
      if (inserted.changes === 0) return this.eventForRun(event.run_id)!;

      this.db.prepare(`
        INSERT INTO event_queue (event_id, subscription_id, ready_at)
        SELECT ?, id, ? FROM subscriptions WHERE name = ? AND active = 1 AND expires_at > ?
          AND (run_id = ? OR run_id IS NULL)
      `).run(event.event_id, now, event.name, now, event.run_id);
      return event;
    });
  }

  eventReportAsset(eventId: string): number | null {
    const row = this.db.prepare("SELECT report_asset_id FROM events WHERE event_id = ?").get(eventId);
    return typeof row?.report_asset_id === "number" ? row.report_asset_id : null;
  }

  claimDeliveries(now: number, eventId?: string): ClaimedDelivery[] {
    return this.transaction(() => {
      this.db.prepare(`
        UPDATE subscriptions SET previous_secret = NULL, rotation_until = NULL WHERE rotation_until <= ?
      `).run(now);

      // A crash can leave a request with no recorded response. Count that attempt and retry with the stored body.
      const expired = this.db.prepare(`
        SELECT event_id, subscription_id, attempts AS attempt FROM event_queue
        WHERE state = 'sending' AND ready_at <= ?
      `).all(now) as DeliveryAttempt[];
      for (const attempt of expired) this.settleDelivery(attempt, now, null, true, true);

      const jobs = this.db.prepare(`
        SELECT q.event_id, q.subscription_id, q.attempts + 1 AS attempt, e.name, e.run_id, e.body,
          s.url, s.secret, s.previous_secret, s.rotation_until
        FROM event_queue q JOIN subscriptions s ON s.id = q.subscription_id JOIN events e USING (event_id)
        WHERE q.state = 'queued' AND q.ready_at <= ? AND s.active = 1 AND s.expires_at > ?
          AND (? IS NULL OR q.event_id = ?)
      `).all(now, now, eventId ?? null, eventId ?? null) as ClaimedDelivery[];

      const claim = this.db.prepare(`
        UPDATE event_queue SET state = 'sending', attempts = ?, ready_at = ? WHERE event_id = ? AND subscription_id = ?
      `);
      const start = this.db.prepare(`
        INSERT INTO deliveries (event_id, subscription_id, attempt, started_at) VALUES (?, ?, ?, ?)
      `);
      for (const job of jobs) {
        claim.run(job.attempt, now + deliveryLeaseMs, job.event_id, job.subscription_id);
        start.run(job.event_id, job.subscription_id, job.attempt, now);
      }
      return jobs;
    });
  }

  finishDelivery(job: DeliveryAttempt, now: number, status: number | null, retryable: boolean): boolean {
    return this.transaction(() => this.settleDelivery(job, now, status, retryable));
  }

  private settleDelivery(job: DeliveryAttempt, now: number, status: number | null, retryable: boolean, interrupted = false): boolean {
    const delivered = status !== null && status >= 200 && status < 300;
    const retry = retryable && job.attempt < maxDeliveryAttempts;
    const state = delivered ? "delivered" : retry ? "queued" : "failed";
    const readyAt = retry ? now + retryBaseMs * 2 ** (job.attempt - 1) : now;
    const update = this.db.prepare(`
      UPDATE event_queue SET state = ?, ready_at = ?
      WHERE event_id = ? AND subscription_id = ? AND attempts = ? AND state = 'sending'
    `).run(state, readyAt, job.event_id, job.subscription_id, job.attempt);
    if (update.changes === 0) return false;

    const result = interrupted ? "interrupted" : retry ? "retry" : state;
    this.db.prepare(`
      UPDATE deliveries SET finished_at = ?, http_status = ?, result = ?
      WHERE event_id = ? AND subscription_id = ? AND attempt = ?
    `).run(now, status, result, job.event_id, job.subscription_id, job.attempt);
    if (status === 410) this.db.prepare("UPDATE subscriptions SET active = 0 WHERE id = ?").run(job.subscription_id);
    return delivered;
  }

  eventDeliveryCounts(eventId: string, now: number): { delivered: number; pending: number; failed: number } {
    const row = this.db.prepare(`
      SELECT count(*) FILTER (WHERE q.state = 'delivered') AS delivered,
        count(*) FILTER (WHERE q.state IN ('queued', 'sending') AND s.active = 1 AND s.expires_at > ?) AS pending,
        count(*) FILTER (WHERE q.state = 'failed') AS failed
      FROM event_queue q JOIN subscriptions s ON s.id = q.subscription_id WHERE q.event_id = ?
    `).get(now, eventId);
    return { delivered: Number(row?.delivered), pending: Number(row?.pending), failed: Number(row?.failed) };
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

  dailyStudyLimit(): number | undefined {
    const setting = this.db.prepare("SELECT value FROM settings WHERE key = 'dailyStudyLimit'").get();
    return setting ? Number(setting.value) : undefined;
  }

  setDailyStudyLimit(limit: number | undefined): void {
    if (limit === undefined) {
      this.db.prepare("DELETE FROM settings WHERE key = 'dailyStudyLimit'").run();
      return;
    }
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES ('dailyStudyLimit', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(limit);
  }

  private reachedDailyLimit(studyKey: string, day: string): number | undefined {
    const limit = this.dailyStudyLimit();
    if (limit === undefined) return undefined;
    const row = this.db.prepare(`
      SELECT count(*) AS count FROM studies WHERE study_key != ? AND (launched_day = ? OR pending_credits IS NOT NULL)
    `).get(studyKey, day);
    return Number(row?.count) >= limit ? limit : undefined;
  }

  admit(
    study: StoredStudy | undefined, studyKey: string, scopeKey: string, quoteId: string, day: string,
  ): { study: StoredStudy } | { limit: number } {
    return this.transaction(() => {
      const limit = this.reachedDailyLimit(studyKey, day);
      if (limit !== undefined) return { limit };
      if (study) return { study };
      const studyId = randomUUID();
      this.db.prepare("INSERT INTO studies (study_key, scope_key, day, study_id, quote_id) VALUES (?, ?, ?, ?, ?)")
        .run(studyKey, scopeKey, day, studyId, quoteId);
      return { study: {
        study_key: studyKey, study_id: studyId, quote_id: quoteId, preparation_attempt: 1, pending_credits: null,
      } };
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

  reserveRun(studyKey: string, credits: number, day: string): number | undefined {
    return this.transaction(() => {
      const limit = this.reachedDailyLimit(studyKey, day);
      if (limit === undefined) this.markPending(studyKey, credits);
      return limit;
    });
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
