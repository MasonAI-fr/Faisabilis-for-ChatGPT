import { roundModelFigure } from "../shared/study-presentation.js";
import type { StudyOption, StudyReading, StudyRule, StudySummary } from "../shared/study-results.js";
import { element } from "./dom.js";
import { citedPages, citationButton, type Citation } from "./sources.js";

const capacityReasons = new Map([
  ["grid", "Grid connection capacity"],
  ["land", "Available land"],
  ["height", "Permitted building height"],
  ["footprint", "Permitted building footprint"],
  ["client_target", "Requested IT power"],
  ["use_forbidden", "Planning rules prohibit the proposed use"],
]);
const power = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
type OpenCitation = (citation: Citation, button: HTMLButtonElement) => void;

function verdict({ outcome, options }: StudySummary): string {
  let best: (StudyOption & { it_power_mw: number }) | undefined;
  for (const option of options) {
    if (option.it_power_mw !== undefined && (!best || option.it_power_mw > best.it_power_mw)) {
      best = { ...option, it_power_mw: option.it_power_mw };
    }
  }
  const figure = best && roundModelFigure(best.it_power_mw);
  const mw = figure === undefined ? undefined : `${figure > 0 && figure < 0.01 ? figure : power.format(figure)} MW`;
  if (outcome === "buildable") {
    return best && mw ? `The study finds the site buildable, with an estimated ${mw} of IT power in ${best.name}.`
      : "The study finds the site buildable.";
  }
  return mw ? `The study found no buildable option, with a maximum of ${mw} of IT power across the options studied.`
    : "The study found no buildable option.";
}

function frenchText(tag: "strong" | "p" | "span" | "li", text: string) {
  const node = document.createElement(tag);
  node.lang = "fr";
  node.textContent = text;
  return node;
}

function citedRow(row: StudyRule, open: OpenCitation): HTMLLIElement | undefined {
  const item = document.createElement("li");
  const value = row.value ?? row.regime ?? row.level;
  const quantity = value === undefined ? undefined : `${value}${row.unit ? ` ${row.unit}` : ""}`;
  const label = row.label ?? row.subtitle;
  if (label) item.append(frenchText("strong", label));
  if (quantity && quantity !== label) item.append(frenchText("p", quantity));
  if (row.explanation && row.explanation !== quantity) item.append(frenchText("p", row.explanation));

  const source = row.source ?? row.source_url ?? row.citations?.[0]?.doc;
  if (source) {
    const credit = document.createElement("p");
    credit.className = "reading-source";
    credit.append("Source · ", frenchText("span", source));
    item.append(credit);
  }
  const citations = citedPages(row);
  if (citations.length) {
    const links = document.createElement("div");
    links.className = "reading-citations";
    links.append(...citations.map((citation) => citationButton(citation, open)));
    item.append(links);
  }
  return item.hasChildNodes() ? item : undefined;
}

export function createStudyReading(open: OpenCitation) {
  const verdictLine = element("study-verdict");
  const limit = element("capacity-limit");
  const reason = element("capacity-reason");
  const risks = element<HTMLDetailsElement>("reading-risks");
  const procedures = element<HTMLDetailsElement>("reading-procedures");
  const nextStudies = element<HTMLDetailsElement>("reading-next");
  let project: number | undefined;

  function showList(details: HTMLDetailsElement, entries: (HTMLElement | undefined)[]) {
    const rows = entries.filter((entry) => entry !== undefined);
    details.querySelector("ul")?.replaceChildren(...rows);
    details.hidden = rows.length === 0;
    if (details.hidden) details.open = false;
  }

  return (summary: StudySummary, option: StudyOption | undefined, reading: StudyReading) => {
    if (project !== summary.project_id) {
      for (const details of [risks, procedures, nextStudies]) details.open = false;
      project = summary.project_id;
    }
    verdictLine.textContent = verdict(summary);
    const key = option?.capacity_limit;
    reason.textContent = key ? capacityReasons.get(key) ?? key : "";
    limit.hidden = !key;
    showList(risks, (reading.risks ?? []).map((row) => citedRow(row, open)));
    showList(procedures, (reading.procedures ?? []).map((row) => citedRow(row, open)));
    showList(nextStudies, (reading.next_studies ?? []).map((text) => frenchText("li", text)));
  };
}
