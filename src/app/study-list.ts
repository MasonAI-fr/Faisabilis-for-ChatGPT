import type { App } from "@modelcontextprotocol/ext-apps";
import type { ListStudies, RunStatus } from "../shared/contracts.js";
import type { StudyListRun } from "../shared/study-results.js";
import { announce, element, parcelName, toolMessage } from "./dom.js";

type Row = ListStudies["studies"][number];
const unavailable = "The study list could not be loaded. Try Refresh.";
const statuses: Record<RunStatus, string> = {
  queued: "Queued", running: "Running", cancellation_requested: "Cancelling",
  completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium" });
const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

export function createStudyList(app: App, open: (projectId: number) => void) {
  const feedback = element("list-status");
  const list = element("choices");
  const refresh = element<HTMLButtonElement>("refresh-list");
  let request = 0;

  function card(row: Row, run?: StudyListRun): HTMLLIElement {
    const item = document.createElement("li");
    const header = document.createElement("div");
    header.className = "list-card-heading";
    const site = document.createElement("h2");
    const first = row.plot.cadastral_ids[0];
    site.textContent = first ? `${row.plot.commune} · ${parcelName(first)}` : row.plot.commune;
    const badge = document.createElement("span");
    badge.className = "run-status";
    badge.dataset.status = row.status;
    const incomplete = row.status === "completed" && run !== undefined && run.progress_pct < 100;
    badge.textContent = incomplete ? "Incomplete" : statuses[row.status];
    header.append(site, badge);
    item.append(header);

    const summary = document.createElement("p");
    summary.className = "list-card-detail";
    const power = run?.best_it_power_mw ?? row.best_it_power_mw;
    const launched = new Date(row.launched_at);
    summary.textContent = [
      Number.isFinite(launched.getTime()) ? `Launched ${date.format(launched)}` : undefined,
      row.outcome === "no_capacity" ? "No capacity under the current plan" : undefined,
      row.outcome !== "no_capacity" && power !== undefined ? `${number.format(power)} MW IT` : undefined,
    ].filter(Boolean).join(" · ");
    if (summary.textContent) item.append(summary);

    if (run && ["queued", "running", "cancellation_requested"].includes(row.status)) {
      const line = document.createElement("div");
      line.className = "list-progress";
      const progress = document.createElement("progress");
      progress.max = 100;
      progress.value = run.progress_pct;
      progress.setAttribute("aria-label", `Study progress for ${row.plot.commune}`);
      const amount = document.createElement("span");
      amount.textContent = `${run.progress_pct}%`;
      line.append(progress, amount);
      item.append(line);
    }
    if (run && row.status === "completed" && !incomplete) {
      const button = document.createElement("button");
      button.className = "btn btn-secondary cursor-interaction";
      button.type = "button";
      button.textContent = "Open study";
      button.setAttribute("aria-label", `Open study for ${site.textContent}`);
      button.onclick = () => open(run.project_id);
      item.append(button);
    }
    return item;
  }

  async function load() {
    const current = ++request;
    refresh.disabled = true;
    announce(feedback, "Loading studies…");
    try {
      const result = await app.callServerTool({ name: "list_studies", arguments: {} }, { timeout: 75_000 });
      if (current !== request) return;
      const data = result.structuredContent as ListStudies | undefined;
      if (result.isError || !Array.isArray(data?.studies)) {
        announce(feedback, result.isError ? toolMessage(result, unavailable) : unavailable);
        return;
      }
      const runs = result._meta?.runs as Record<string, StudyListRun> | undefined;
      list.replaceChildren(...data.studies.map((row) => card(row, runs?.[row.study_id])));
      announce(feedback, data.studies.length ? "" : "No studies have been launched in Faisabilis for ChatGPT.");
    } catch {
      if (current === request) announce(feedback, unavailable);
    } finally {
      if (current === request) refresh.disabled = false;
    }
  }

  refresh.onclick = () => void load();
  return { load, cancel: () => { request++; refresh.disabled = false; } };
}
