import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  permissionNote, standardPermissionNote, standardProgrammeLabels, type CheckPlot, type CheckPlotInput, type CreditBalance,
  type LaunchStudy, type LaunchStudyInput, type ListStudies, type Plot, type PlotCheckStatus, type StandardProgramme,
  type Study, type StudyLookup, type StudyStatus,
} from "../shared/contracts.js";
import type { StudyListRun } from "../shared/study-results.js";
import type { Config } from "./config.js";
import { dataCenterDraft, EngineClient, EngineError, isDataCenterDraft, standardDraft, type Draft, type Preparation, type Run } from "./engine.js";
import { ToolError } from "./errors.js";
import { Geography } from "./geography.js";
import { localDay, Store, type AttemptOutcome, type Quote, type StoredStudy } from "./store.js";

const quoteTtlMs = 30 * 60_000;
const launchNext = [
  "Confirm the launch once. For a launch-only request, offer once in one sentence. Ask ‘Would you like me to tell you in this chat when the study finishes?’",
  "If the user says yes or asks for an update, subscribe to study.completed and study.failed for this run_id. Confirm the notification after both subscriptions succeed.",
  "If setup fails, offer to try again. End the turn. Call study_status only when the user asks for progress. Do not poll or search the web.",
].join(" ");
const standardLaunchNext = "Confirm the launch once and end the turn. Call study_status only when the user asks for progress. Do not poll or search the web.";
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

function dailyLimitRefusal(limit: number, releaseNote = ""): LaunchRefusal {
  return new LaunchRefusal(
    "refused_limit",
    `The daily limit is ${limit} ${limit === 1 ? "study" : "studies"}. Change Daily study limit on the Faisabilis plugin details page or try tomorrow.${releaseNote}`,
  );
}

function creditAmount(amount: number): string {
  return `${amount} ${amount === 1 ? "credit" : "credits"}`;
}

function creditBalanceText(balance: CreditBalance): string {
  const reserved = `${creditAmount(balance.reserved_credits)} reserved.`;
  return balance.unlimited_credits
    ? `Unlimited credits available. ${reserved}`
    : `${creditAmount(balance.available_credits)} available and ${reserved}`;
}

function digest(value: object): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function scope(parcelIds: string[], draft: Draft) {
  return {
    parcel_ids: [...new Set(parcelIds)].sort(),
    // Preserve the data center key for studies and preparation requests created before standard programmes.
    programme: isDataCenterDraft(draft)
      ? { target_it_mw: draft.program.activity.data_center.it_power_mw ?? null }
      : { construction_type: draft.program.construction_type },
  };
}

function standardProgramme(draft: Draft): StandardProgramme | undefined {
  return isDataCenterDraft(draft) ? undefined : draft.program.construction_type;
}

function sameParcels(left: string[], right: string[]): boolean {
  return JSON.stringify([...new Set(left)].sort()) === JSON.stringify([...new Set(right)].sort());
}

function publicStudy(study: Study, programme?: StandardProgramme): Study {
  const { study_id, project_id, run_id, status, launched_at, credits_charged, free_cancel_until } = study;
  return { study_id, project_id, run_id, status, launched_at, credits_charged, free_cancel_until, ...(programme && { programme }) };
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

  dailyStudyLimit(): number | undefined {
    return this.store.dailyStudyLimit();
  }

  setDailyStudyLimit(limit: number | undefined): void {
    this.store.setDailyStudyLimit(limit);
  }

  async credits(): Promise<{ data: CreditBalance; text: string }> {
    const data = await this.engine.credits();
    return { data, text: creditBalanceText(data) };
  }

  async checkPlot(input: CheckPlotInput): Promise<{ data: CheckPlot; text: string; image?: Buffer }> {
    const parcel = await this.geography.parcel(input);
    const programme = input.programme === "data_center" ? undefined : input.programme;
    const draft = programme ? standardDraft(parcel, programme) : dataCenterDraft(parcel, input.target_it_mw);
    const { section, parcel_number: number } = draft.site_input;
    const displaySection = input.section?.trim() ? input.section : section;
    const cadastral_ids = [parcel.id];
    const scopeKey = digest(scope(cadastral_ids, draft));
    const previous = this.store.launchedToday(scopeKey, localDay(this.now()));
    const [priced, zone, image, liveRun, balance] = await Promise.all([
      this.engine.plotCheck(draft),
      this.engine.zone(parcel.lon, parcel.lat).catch(() => undefined),
      this.geography.aerial(parcel.bbox),
      previous && this.engine.run(previous.run_id).catch(() => undefined),
      this.engine.credits().catch(() => undefined),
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
    const already_studied = existing ? publicStudy(existing, programme) : null;
    const permission_note = programme ? standardPermissionNote : permissionNote;
    const data: CheckPlot = {
      quote_id, plot,
      study: {
        status: priced.status, credits_required: credits ?? undefined, duration_note: "about one hour",
        ...(programme && { programme }),
      },
      balance,
      already_studied,
      permission_note,
    };
    const insufficient = credits !== null && balance && !balance.unlimited_credits && balance.available_credits < credits;
    const newStudy = programme
      ? `A new standard feasibility study for ${standardProgrammeLabels[programme]} on this plot`
      : "A new data center study on this plot";
    const text = [
      `${parcel.commune} · ${displaySection} ${number}${parcel.area !== undefined ? ` · ${parcel.area} m²` : ""}${plot.zone ? ` · zone ${plot.zone.label}` : ""}.`,
      credits === null ? checkStatusText[priced.status] : `${newStudy} costs ${creditAmount(credits)} and takes about one hour.`,
      balance ? creditBalanceText(balance) : "The Faisabilis credit balance is temporarily unavailable.",
      ...(insufficient ? ["The available balance does not cover a new study for this plot."] : []),
      ...(credits !== null
        ? ["A standard feasibility study costs 1 credit. The standard data center study rate is 3 credits."]
        : []),
      ...(already_studied
        ? [`A study for this plot and programme was already launched today. Its status is ${already_studied.status.replaceAll("_", " ")}. Launching again returns the same study at no extra charge.`]
        : []),
      plot.aerial_url ? `[IGN aerial photo](${plot.aerial_url})` : "The aerial photo is currently unavailable.",
      permission_note,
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
      if (error instanceof EngineError && error.status === 429 && error.reason === "insufficient_credits") {
        this.store.finishAttempt(attemptId, "refused_credits");
        const message = "Insufficient Faisabilis credits to launch this study.";
        const balance = await this.engine.credits().catch(() => undefined);
        if (balance) throw new ToolError(`${message} ${creditBalanceText(balance)}`, { balance });
        if (error.creditsAvailable !== undefined) {
          throw new ToolError(`${message} ${creditAmount(error.creditsAvailable)} available.`, {
            available_credits: error.creditsAvailable,
          });
        }
        throw new ToolError(`${message} The current balance is unavailable.`);
      }
      this.store.finishAttempt(attemptId, error instanceof LaunchRefusal ? error.outcome : "retryable");
      if (error instanceof EngineError) {
        if (error.status === 429 && error.reason === "organization_quota_exceeded") {
          throw new ToolError("The Faisabilis workspace has reached its spending limit.");
        }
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
    const programme = standardProgramme(quote.draft);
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
      return this.launchResult(studyKey, existing, true, programme);
    }

    let preparation: Preparation | undefined;
    if (existing?.pending_credits != null) {
      // The run POST may already have been accepted. Recover it even when admissions are closed.
      preparation = await this.engine.preparationByRequest(requestId(existing));
      if (!preparation) {
        throw new LaunchRefusal("retryable", "The engine has not confirmed the previous launch. Retry the same approved quote later.");
      }
      if (preparation.status === "consumed") {
        return this.saveRun(existing, preparation, existing.pending_credits, attemptId, true, programme);
      }
      if (preparation.status === "expired" || preparation.status === "released") {
        this.store.markPending(studyKey, null);
      }
    }

    const admission = this.store.admit(existing, studyKey, scopeKey, quote.quote_id, day);
    if ("limit" in admission) throw dailyLimitRefusal(admission.limit);
    let { study } = admission;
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
    return this.saveRun(study, preparation, input.approved_credits, attemptId, preparation.status === "consumed", programme);
  }

  private async recheck(study: StoredStudy, quote: Quote, preparation: Preparation, approved: number): Promise<void> {
    const currentParcels = preparation.preview?.site_resolution?.parcels?.map(({ id }) => id);
    const parcelChanged = !currentParcels || !sameParcels(quote.plot.cadastral_ids, currentParcels);
    const priceChanged = preparation.credits_required !== approved;
    if (!parcelChanged && !priceChanged) return;

    const releaseNote = preparation.status === "ready" ? await this.releasePreparation(study, preparation) : "";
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

  private async releasePreparation(study: StoredStudy, preparation: Preparation): Promise<string> {
    const released = await this.engine.release(preparation.preparation_id).catch(() => undefined);
    if (released?.status === "released" || released?.status === "expired") {
      this.store.markPending(study.study_key, null);
      return "";
    }
    return " The engine did not confirm that it released the preparation.";
  }

  private async saveRun(
    study: StoredStudy, preparation: Preparation, credits: number, attemptId: number, replayed: boolean, programme?: StandardProgramme,
  ): Promise<LaunchStudy> {
    if (!preparation.input_fingerprint) {
      throw new LaunchRefusal("retryable", "The engine omitted the preparation fingerprint. Retry this approved quote later.");
    }
    if (replayed) {
      this.store.markPending(study.study_key, credits);
    } else {
      const limit = this.store.reserveRun(study.study_key, credits, localDay(this.now()));
      if (limit !== undefined) {
        throw dailyLimitRefusal(limit, await this.releasePreparation(study, preparation));
      }
    }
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
    return this.launchResult(study.study_key, record, replayed, programme);
  }

  private launchResult(studyKey: string, study: Study, replayed: boolean, programme?: StandardProgramme): LaunchStudy {
    return {
      study: publicStudy(study, programme), replayed, attempts_recorded: this.store.attemptCount(studyKey),
      next: programme ? standardLaunchNext : launchNext,
    };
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
    const quote = this.store.quote(study.quote_id);
    const programme = quote && standardProgramme(quote.draft);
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
      ...(programme && { programme }),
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

  async list(): Promise<(ListStudies["studies"][number] & StudyListRun)[]> {
    return Promise.all(this.store.launchedStudies().map(async (study) => {
      const run = await this.engine.run(study.run_id);
      this.store.refreshRun(run);
      const quote = this.store.quote(study.quote_id);
      if (!quote) throw new Error("A tracked study lost its stored plot.");
      const programme = standardProgramme(quote.draft);
      let outcome: "buildable" | "no_capacity" | undefined;
      let best_it_power_mw: number | undefined;
      if (!programme && run.status === "completed" && run.progress_pct === 100) {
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
      return {
        study_id: study.study_id, run_id: study.run_id, plot: quote.plot, status: run.status,
        ...(programme && { programme }),
        project_id: study.project_id, progress_pct: run.progress_pct, outcome, best_it_power_mw, launched_at: study.launched_at,
        finished_at: run.completed_at ?? run.failed_at ?? run.cancelled_at ?? null,
        attempts_recorded: this.store.attemptCount(study.study_key),
      };
    }));
  }
}
