import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  permissionNote, type CheckPlot, type CheckPlotInput, type LaunchStudy, type LaunchStudyInput,
  type ListStudies, type Plot, type PlotCheckStatus, type Study, type StudyLookup, type StudyStatus,
} from "../shared/contracts.js";
import type { Config } from "./config.js";
import { EngineClient, EngineError, type Draft, type Preparation, type Run } from "./engine.js";
import { ToolError } from "./errors.js";
import { Geography } from "./geography.js";
import { localDay, Store, type AttemptOutcome, type Quote, type StoredStudy } from "./store.js";

const quoteTtlMs = 30 * 60_000;
const launchNext = "Subscribe to study.completed and study.failed for this run_id; the study takes about an hour.";
const checkStatusText: Record<PlotCheckStatus, string> = {
  studyable: "A study is available.",
  contact: "Contact Faisabilis for a study covering this many planning zones.",
  not_studyable: "Faisabilis could not identify a planning regime for this plot.",
  unpriced: "The Faisabilis engine could not price a study for this plot.",
  unavailable: "A planning source is temporarily unavailable. Check the plot again later.",
  site_unresolved: "The Faisabilis engine could not confirm the plot. Verify the cadastral ID and check again.",
};

const stepLabels: Record<string, string> = {
  queued: "Waiting to start",
  site_resolution: "Locating the plot",
  source_resolution: "Finding planning documents",
  faisabilis_agent_study: "Reviewing the plot",
  "faisabilis_agent_study:documents": "Gathering planning documents",
  "faisabilis_agent_study:rulebook": "Reading the planning regulation",
  "faisabilis_agent_study:dossiers": "Checking plot and programme details",
  "faisabilis_agent_study:etude": "Studying the plot",
  "faisabilis_agent_study:verification": "Checking citations and calculations",
  "faisabilis_agent_study:pdf": "Preparing the report",
  "faisabilis_agent_study:capacite": "Checking planning capacity",
  "faisabilis_agent_study:reprise_connexion": "Reconnecting",
  "faisabilis_agent_study:nouvelle_tentative": "Resuming the planning review",
  "python_study:reading": "Reading applicable rules",
  "python_study:calculating": "Calculating capacity and obligations",
  "python_study:layout": "Preparing the site layout",
  "python_study:finalizing": "Finalizing study results",
  vector_plan_rendering: "Finalizing the site plan",
  presentation_rendering: "Preparing study images",
  report_generation: "Preparing the report",
  buildable_envelope: "Checking the building envelope",
  scenario_generation: "Preparing study options",
};

class LaunchRefusal extends ToolError {
  constructor(readonly outcome: AttemptOutcome, message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

function digest(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function scope(parcelIds: string[], draft: Draft) {
  return {
    parcel_ids: [...new Set(parcelIds)].sort(),
    programme: { target_it_mw: draft.program.activity.data_center.it_power_mw ?? null },
  };
}

function sameParcels(left: string[], right: string[]): boolean {
  return JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());
}

function publicStudy(study: Study): Study {
  const { study_id, project_id, run_id, status, launched_at, credits_charged, free_cancel_until } = study;
  return { study_id, project_id, run_id, status, launched_at, credits_charged, free_cancel_until };
}

function requestId(study: StoredStudy): string {
  return `cgpt-${study.study_key.slice(0, 32)}-${String(study.preparation_attempt).padStart(2, "0")}`;
}

function cancelDeadline(run: Run, preparation: Preparation): string | null {
  if (run.cancellable_until) return run.cancellable_until;
  if (preparation.free_cancel_seconds == null) return null;
  return new Date(Date.parse(run.created_at) + preparation.free_cancel_seconds * 1_000).toISOString();
}

export class Studies {
  private launchQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly engine: EngineClient,
    private readonly geography: Geography,
    private readonly now = Date.now,
  ) {}

  async checkPlot(input: CheckPlotInput): Promise<{ data: CheckPlot; text: string; image?: Buffer }> {
    const parcel = await this.geography.parcel(input);
    const number = String(Number(parcel.id.slice(10)));
    const section = parcel.id.slice(8, 10);
    const draft: Draft = {
      name: `Centre de données - ${parcel.commune} ${section} ${number}`,
      site_input: {
        mode: "parcel_reference", commune_insee: parcel.insee, section, parcel_number: number,
        prefixe: parcel.id.slice(5, 8), parcel_id: parcel.id,
      },
      program: {
        construction_type: "activity_zone",
        activity: {
          kind: "data_center",
          data_center: input.target_it_mw === undefined ? {} : { it_power_mw: input.target_it_mw },
        },
        presentation_style: "faisabilis_feasibility_report",
      },
    };
    const cadastral_ids = [parcel.id];
    const scopeKey = digest(scope(cadastral_ids, draft));
    const previous = this.store.launchedToday(scopeKey, localDay(this.now()));
    const [priced, zone, image, liveRun] = await Promise.all([
      this.engine.plotCheck(draft),
      this.engine.zone(parcel.lon, parcel.lat).catch(() => undefined),
      this.geography.aerial(parcel.bbox),
      previous && this.engine.run(previous.run_id).catch(() => undefined),
    ]);
    if (liveRun) this.store.refreshRun(liveRun);
    if (priced.status === "studyable" && !sameParcels(cadastral_ids, priced.parcel_ids)) {
      throw new ToolError("The cadastre and the Faisabilis engine resolved different parcels. Check again using the full cadastral ID.");
    }

    const quote_id = randomUUID();
    const map = new URL("https://www.geoportail-urbanisme.gouv.fr/map/");
    map.hash = new URLSearchParams({ lon: String(parcel.lon), lat: String(parcel.lat), zoom: "18" }).toString();
    const plot: Plot = {
      commune: parcel.commune, insee: parcel.insee, department: parcel.department,
      cadastral_ids, area_m2: parcel.area, map_url: map.href,
    };
    if (zone?.zone) {
      const document = zone.zones?.find((row) => row.zone === zone.zone)?.document;
      plot.zone = {
        label: zone.zone,
        description: zone.description ?? undefined,
        regulation_document: document ?? undefined,
      };
    }
    if (image) {
      await mkdir(join(this.config.dataDir, "aerial"), { recursive: true });
      await writeFile(join(this.config.dataDir, "aerial", `${quote_id}.jpg`), image);
      plot.aerial_url = new URL(`/files/aerial/${quote_id}.jpg`, this.config.publicUrl).href;
    }
    const credits = priced.status === "studyable" ? priced.credits_required : null;
    const created_at = this.now();
    this.store.saveQuote({ quote_id, draft, plot, status: priced.status, credits, created_at });
    const existing = this.store.launchedToday(scopeKey, localDay(created_at));
    const data: CheckPlot = {
      quote_id, plot,
      study: { status: priced.status, credits_required: credits ?? undefined, duration_note: "about one hour" },
      already_studied: existing ? publicStudy(existing) : null,
      permission_note: permissionNote,
    };
    const text = [
      `${parcel.commune} · ${section} ${number}${parcel.area !== undefined ? ` · ${parcel.area} m²` : ""}${plot.zone ? ` · zone ${plot.zone.label}` : ""}.`,
      credits === null ? checkStatusText[priced.status] : `A study costs ${credits} credits and takes about one hour.`,
      plot.aerial_url ? `[IGN aerial photo](${plot.aerial_url})` : "The aerial photo is currently unavailable.",
      permissionNote,
    ].join(" ");
    return { data, text, image };
  }

  recordInvalidLaunch(): void {
    this.store.finishAttempt(this.store.startAttempt(this.now()), "refused_input");
  }

  async launch(input: LaunchStudyInput): Promise<LaunchStudy> {
    const attemptId = this.store.startAttempt(this.now(), input.quote_id, input.approved_credits);
    // Serialize paid admissions against the one local ledger. Record the call before it waits in line.
    const launch = this.launchQueue.then(() => this.processLaunch(input, attemptId));
    this.launchQueue = launch.then(() => undefined, () => undefined);
    try {
      return await launch;
    } catch (error) {
      this.store.finishAttempt(attemptId, error instanceof LaunchRefusal ? error.outcome : "retryable");
      if (error instanceof EngineError) {
        if (error.status === 429) {
          throw new ToolError("The Faisabilis engine could not reserve the credits. Check the credit balance and retry this approved quote.");
        }
        throw new ToolError("The Faisabilis engine did not confirm the launch. Retry with the same quote and approved credits while the quote is valid.");
      }
      throw error;
    }
  }

  private async processLaunch(input: LaunchStudyInput, attemptId: number): Promise<LaunchStudy> {
    const quote = this.store.quote(input.quote_id);
    if (!quote) throw new LaunchRefusal("refused_quote", "Quote not found. Check the plot again to get a new quote.");
    const day = localDay(this.now());
    const scopeData = scope(quote.plot.cadastral_ids, quote.draft);
    const scopeKey = digest(scopeData);
    const existing = this.store.reusableStudy(scopeKey, day, quote.quote_id);
    const studyKey = existing?.study_key ?? digest({ day, ...scopeData });
    this.store.linkAttempt(attemptId, studyKey);
    if (this.now() - quote.created_at >= quoteTtlMs) {
      throw new LaunchRefusal("refused_quote", "The quote expired after 30 minutes. Check the plot again to get a new quote.");
    }
    if (quote.status !== "studyable" || quote.credits === null) {
      throw new LaunchRefusal("refused_unavailable", "This quote has no available study price. Check the plot again before launching.");
    }
    if (input.approved_credits !== quote.credits) {
      throw new LaunchRefusal("refused_price", `The quote shows ${quote.credits} credits. Ask the user to approve that exact price before launching.`);
    }
    if (existing && "run_id" in existing && existing.run_id) {
      this.store.finishAttempt(attemptId, "returned_existing");
      return this.launchResult(studyKey, publicStudy(existing), true);
    }

    let preparation: Preparation | undefined;
    if (existing?.pending_credits != null) {
      // The run POST may already have been accepted. Recover it even when admissions are closed.
      preparation = await this.engine.preparationByRequest(requestId(existing));
      if (!preparation) {
        throw new LaunchRefusal("retryable", "The engine has not confirmed the previous launch. Retry the same approved quote later.");
      }
      if (preparation.status === "consumed") {
        return this.saveRun(existing, preparation, existing.pending_credits, attemptId, true);
      }
      if (preparation.status === "expired" || preparation.status === "released") {
        this.store.markPending(studyKey, null);
      }
    }

    const limit = this.config.dailyStudyLimit;
    let study = this.store.admit(existing, studyKey, scopeKey, quote.quote_id, day, limit);
    if (!study) {
      throw new LaunchRefusal("refused_limit",
        `The daily limit is ${limit} ${limit === 1 ? "study" : "studies"}. Try tomorrow or ask the server operator to change DAILY_STUDY_LIMIT.`);
    }
    if (existing && !preparation) preparation = await this.engine.preparationByRequest(requestId(study));
    if (preparation?.status === "expired" || preparation?.status === "released") {
      if (study.preparation_attempt >= 99) {
        throw new LaunchRefusal("refused_unavailable", "This plot has reached its preparation limit for today. Check it again tomorrow.");
      }
      study = this.store.advancePreparation(study, quote.quote_id);
      preparation = undefined;
    }
    if (!preparation) {
      const originalQuote = this.store.quote(study.quote_id);
      if (!originalQuote) throw new Error("A study preparation lost its stored draft.");
      preparation = await this.engine.prepare(originalQuote.draft, requestId(study));
    }
    if (preparation.status === "preparing") {
      throw new LaunchRefusal("retryable", "The engine is still getting the quote ready. Retry the same approved quote shortly.");
    }
    if (preparation.status !== "ready" && preparation.status !== "consumed") {
      throw new LaunchRefusal("refused_changed", "The engine could no longer prepare this plot. Check the plot again before launching.");
    }
    await this.recheck(study, quote, preparation, input.approved_credits);
    return this.saveRun(study, preparation, input.approved_credits, attemptId, preparation.status === "consumed");
  }

  private async recheck(study: StoredStudy, quote: Quote, preparation: Preparation, approved: number): Promise<void> {
    const currentParcels = preparation.preview?.site_resolution?.parcels?.map(({ id }) => id);
    const parcelChanged = !currentParcels || !sameParcels(quote.plot.cadastral_ids, currentParcels);
    const priceChanged = preparation.credits_required !== approved;
    if (!parcelChanged && !priceChanged) return;

    let releaseNote = "";
    if (preparation.status === "ready") {
      const released = await this.engine.release(preparation.preparation_id).catch(() => undefined);
      if (released?.status === "released" || released?.status === "expired") {
        this.store.markPending(study.study_key, null);
      } else if (!released) {
        releaseNote = " The engine did not confirm that it released the preparation.";
      }
    }
    const changes = [
      priceChanged && (preparation.credits_required == null
        ? "The engine could no longer confirm the price."
        : `The price changed from ${approved} to ${preparation.credits_required} credits.`),
      parcelChanged && "The engine returned a different parcel or could not confirm the quoted parcel.",
    ].filter(Boolean).join(" ");
    throw new LaunchRefusal("refused_changed", `${changes}${releaseNote} Check the plot again and approve the new quote.`, {
      approved_credits: approved, current_credits: preparation.credits_required ?? null,
      quoted_parcel_ids: quote.plot.cadastral_ids, ...(currentParcels && { current_parcel_ids: currentParcels }),
    });
  }

  private async saveRun(
    study: StoredStudy, preparation: Preparation, credits: number, attemptId: number, replayed: boolean,
  ): Promise<LaunchStudy> {
    if (!preparation.input_fingerprint) {
      throw new LaunchRefusal("retryable", "The engine omitted the preparation fingerprint. Retry this approved quote later.");
    }
    this.store.markPending(study.study_key, credits);
    let run: Run;
    try {
      const result = await this.engine.launch(preparation.preparation_id, preparation.input_fingerprint);
      run = result.run;
      if (result.project.id !== run.project_id) throw new EngineError("invalid_response");
    } catch (error) {
      if (error instanceof EngineError && !replayed) {
        if (error.code === "preparation_scope_changed" || error.code === "preparation_input_changed") {
          this.store.markPending(study.study_key, null);
          await this.engine.release(preparation.preparation_id).catch(() => undefined);
          throw new LaunchRefusal("refused_changed", "The Faisabilis engine detected a change before launch. Check the plot again and approve a new quote.");
        }
        if (error.code === "preparation_expired" || error.status === 429) {
          this.store.markPending(study.study_key, null);
        }
      }
      throw error;
    }
    const record = this.store.saveLaunch(study, run, credits, cancelDeadline(run, preparation), attemptId, replayed);
    return this.launchResult(study.study_key, record, replayed);
  }

  private launchResult(studyKey: string, study: Study, replayed: boolean): LaunchStudy {
    return { study, replayed, attempts_recorded: this.store.attemptCount(studyKey), next: launchNext };
  }

  private findStudy(input: StudyLookup) {
    if (Boolean(input.study_id) === Boolean(input.run_id)) {
      throw new ToolError("Provide either the study ID or the run ID from launch_study.");
    }
    const study = this.store.lookupStudy(input);
    if (!study) throw new ToolError("Study not found in Faisabilis for ChatGPT. Use list_studies to find its ID.");
    return study;
  }

  async status(input: StudyLookup): Promise<StudyStatus> {
    const study = this.findStudy(input);
    const [run, activity] = await Promise.all([this.engine.run(study.run_id), this.engine.activity(study.run_id)]);
    this.store.refreshRun(run);
    const status = run.status === "cancellation_requested" ? "running" : run.status;
    const end = run.completed_at ?? run.failed_at ?? run.cancelled_at;
    const elapsed = (end ? Date.parse(end) : this.now()) - Date.parse(run.created_at);
    const key = run.current_step ?? undefined;
    const baseKey = key?.replace(/#\d+\/\d+$/, "");
    let label = baseKey && Object.hasOwn(stepLabels, baseKey) ? stepLabels[baseKey] : undefined;
    if (baseKey?.includes("presentation")) label = stepLabels.presentation_rendering;
    if (baseKey?.startsWith("rule_compilation")) label = "Compiling planning rules";
    if (run.status === "cancellation_requested") label = "Cancellation requested";
    return {
      status, step: key ? { key, label: label ?? "Study in progress" } : undefined,
      progress_pct: run.progress_pct, elapsed_minutes: Math.max(0, Math.floor(elapsed / 60_000)),
      pages_read: activity.counters?.pages_lues ?? undefined,
      official_sources: activity.counters?.sources_officielles ?? undefined,
      current_document: activity.current_document?.title ?? undefined,
    };
  }

  async cancel(input: StudyLookup) {
    const study = this.findStudy(input);
    let run: Run;
    try {
      run = await this.engine.cancel(study.run_id);
    } catch (error) {
      if (error instanceof EngineError && error.status === 409) {
        throw new ToolError("The free cancellation window has closed. Use study_status to follow the study.");
      }
      throw error;
    }
    this.store.refreshRun(run);
    return {
      study_id: study.study_id, run_id: study.run_id, status: run.status,
      free_cancel_until: run.cancellable_until ?? study.free_cancel_until,
    };
  }

  async list(): Promise<ListStudies> {
    const studies = await Promise.all(this.store.launchedStudies().map(async (study) => {
      const run = await this.engine.run(study.run_id);
      this.store.refreshRun(run);
      let outcome: "buildable" | "no_capacity" | undefined;
      let best_it_power_mw: number | undefined;
      if (run.status === "completed" && run.progress_pct === 100) {
        const scenarios = await this.engine.scenarios(study.project_id);
        const powers = scenarios.map(({ metrics }) => metrics?.it_power_mw);
        for (const power of powers) {
          if (power != null && power > (best_it_power_mw ?? 0)) best_it_power_mw = power;
        }
        if (best_it_power_mw !== undefined) outcome = "buildable";
        else if (powers.length && powers.every((power) => power === 0)) {
          outcome = "no_capacity";
          best_it_power_mw = 0;
        }
      }
      const quote = this.store.quote(study.quote_id);
      if (!quote) throw new Error("A tracked study lost its stored plot.");
      return {
        study_id: study.study_id, run_id: study.run_id, plot: quote.plot, status: run.status,
        outcome, best_it_power_mw, launched_at: study.launched_at,
        finished_at: run.completed_at ?? run.failed_at ?? run.cancelled_at ?? null,
        attempts_recorded: this.store.attemptCount(study.study_key),
      };
    }));
    return { studies };
  }
}
