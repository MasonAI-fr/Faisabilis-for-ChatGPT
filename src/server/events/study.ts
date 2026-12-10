import { createHash } from "node:crypto";
import { EngineError, type EngineClient, type Run } from "../engine.js";
import type { Quote, StoredEvent, Store } from "../store.js";
import type { CompletedPayload, FailedPayload, StudyEventName } from "./definitions.js";
import { maxWebhookBytes } from "./webhook.js";

type LaunchedStudy = NonNullable<ReturnType<Store["lookupStudy"]>>;

function plotSummary({ plot }: Quote) {
  return { commune: plot.commune, cadastral_ids: plot.cadastral_ids };
}

function bestOption(options: Awaited<ReturnType<EngineClient["scenarios"]>>): CompletedPayload["best_option"] {
  let best: CompletedPayload["best_option"];
  for (const { name, metrics } of options) {
    const power = metrics?.it_power_mw;
    if (power != null && power > (best?.it_power_mw ?? 0)) {
      best = {
        name: name ?? undefined, it_power_mw: power, total_power_mw: metrics?.total_power_mw ?? undefined,
        connection_voltage_kv: metrics?.connection_voltage_kv ?? undefined,
      };
    }
  }
  return best;
}

export async function buildTerminalEvent(
  run: Run, study: LaunchedStudy, quote: Quote, engine: EngineClient, publicUrl: URL, now: () => number,
): Promise<StoredEvent | undefined> {
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") return;

  const finishedAt = run.completed_at ?? run.failed_at ?? run.cancelled_at ?? null;
  const timestamp = finishedAt ?? run.updated_at ?? new Date(now()).toISOString();
  const completed = run.status === "completed" && run.progress_pct === 100;
  const name: StudyEventName = completed ? "study.completed" : "study.failed";
  const digest = createHash("sha256").update(`${study.run_id}:${name}`).digest("hex");
  const eventId = `evt_${digest.slice(0, 24)}`;
  const common = { run_id: study.run_id, project_id: study.project_id, plot: plotSummary(quote), finished_at: finishedAt };

  let data: CompletedPayload | FailedPayload;
  let reportAssetId: number | null = null;
  if (completed) {
    const [options, assetId] = await Promise.all([
      engine.scenarios(study.project_id),
      engine.eventReportAsset(study.project_id).catch((error: unknown) => {
        if (error instanceof EngineError) return null;
        throw error;
      }),
    ]);
    const best = bestOption(options);
    reportAssetId = assetId;
    data = {
      ...common, status: "completed", outcome: best ? "buildable" : "no_capacity", best_option: best,
      option_count: options.length, url: assetId === null ? undefined : new URL(`/files/event-reports/${eventId}.pdf`, publicUrl).href,
    };
  } else {
    const status = run.status === "cancelled" ? "cancelled" : "failed";
    const message = status === "cancelled" ? "The Faisabilis study was cancelled."
      : run.status === "completed" ? "The run ended before a full study was delivered."
      : "The Faisabilis study failed.";
    data = { ...common, status, message: run.error_message ?? message };
  }

  const body = Buffer.from(JSON.stringify({ eventId, name, timestamp, data, cursor: null }));
  if (body.byteLength > maxWebhookBytes) throw new EngineError("invalid_response");
  return { event_id: eventId, run_id: study.run_id, name, body, report_asset_id: reportAssetId };
}
