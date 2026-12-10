import type { App } from "@modelcontextprotocol/ext-apps";
import type { PanelSourcePage, PanelSourcePageInput, StudyRule } from "../shared/study-results.js";
import { announce, element, toolMessage } from "./dom.js";

export type Citation = Omit<PanelSourcePageInput, "project_id">;
type OpenCitation = (citation: Citation, button: HTMLButtonElement) => void;
const pngDataUrl = "data:image/png;base64,";
const unavailable = "This source page could not be displayed. Go back and try again.";
const statuses: Record<string, string> = {
  verified: "Verified", calculated: "Calculated", not_regulated: "Unregulated", not_applicable: "Not applicable",
  unresolved: "To confirm", incomplete_dependency: "To confirm", a_confirmer: "To confirm",
  conflict: "Conflict", orientation: "Guidance", recommendation: "Recommendation",
};

export function citedPages(row: StudyRule): Citation[] {
  return (row.citations ?? []).flatMap(({ doc, pdf_page, quote }) => doc && pdf_page ? [{ doc, pdf_page, quote }] : []);
}

function citationLabel({ doc, pdf_page }: Citation): string {
  return `${doc} · Page ${pdf_page}`;
}

export function citationButton(citation: Citation, open: OpenCitation): HTMLButtonElement {
  const button = document.createElement("button");
  button.className = "citation-link cursor-interaction";
  button.type = "button";
  button.textContent = citationLabel(citation);
  button.onclick = () => open(citation, button);
  return button;
}

export function createSources(app: Pick<App, "callServerTool">) {
  const list = element("source-list");
  const detail = element("source-detail");
  const rules = element("rules");
  const doc = element("source-doc");
  const pageNumber = element("source-page-number");
  const quote = element("source-quote");
  const status = element("source-status");
  const back = element<HTMLButtonElement>("source-back");
  const zoom = element<HTMLButtonElement>("source-zoom");
  const scroll = element("source-scroll");
  const paper = element("source-paper");
  const image = element<HTMLCanvasElement>("source-image");
  const marks = element("source-highlights");
  let project: number | undefined;
  let request = 0;
  let trigger: HTMLElement | undefined;
  let returnToStudy: (() => void) | undefined;

  function scrollToHighlight() {
    const first = marks.firstElementChild as HTMLElement | null;
    scroll.scrollTo(first ? first.offsetLeft - scroll.clientWidth / 3 : 0,
      first ? first.offsetTop - scroll.clientHeight / 3 : 0);
  }

  function showList(restoreFocus = false) {
    request++;
    detail.hidden = true;
    list.hidden = false;
    if (restoreFocus) {
      returnToStudy?.();
      const destination = trigger?.getClientRects().length ? trigger : element(returnToStudy ? "view-study" : "sources-title");
      destination.focus();
    }
    trigger = undefined;
    returnToStudy = undefined;
  }

  async function open(citation: Citation, button: HTMLButtonElement, fromStudy?: () => void) {
    if (project === undefined) return;
    const current = ++request;
    trigger = button;
    returnToStudy = fromStudy;
    back.textContent = fromStudy ? "Back to study" : "Back to rules";
    list.hidden = true;
    detail.hidden = false;
    scroll.hidden = true;
    zoom.hidden = true;
    delete paper.dataset.zoom;
    zoom.textContent = "Zoom in";
    marks.replaceChildren();
    doc.textContent = citation.doc;
    pageNumber.textContent = `Page ${citation.pdf_page}`;
    announce(quote, citation.quote ?? "");
    announce(status, "Loading the cited page…");
    back.focus();
    try {
      const result = await app.callServerTool({ name: "panel_source_page", arguments: { project_id: project, ...citation } }, { timeout: 180_000 });
      if (current !== request) return;
      const data = result.structuredContent as PanelSourcePage | undefined;
      const png = result._meta?.image;
      if (result.isError || !data || typeof png !== "string" || !png.startsWith(pngDataUrl)) {
        announce(status, result.isError ? toolMessage(result, unavailable) : unavailable);
        return;
      }
      const bytes = Uint8Array.from(atob(png.slice(pngDataUrl.length)), (byte) => byte.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      try {
        if (current !== request) return;
        image.width = data.width;
        image.height = data.height;
        const context = image.getContext("2d");
        if (!context) throw new Error(unavailable);
        context.drawImage(bitmap, 0, 0, data.width, data.height);
      } finally {
        bitmap.close();
      }
      doc.textContent = data.doc;
      image.setAttribute("aria-label", `Page ${data.pdf_page} of ${data.doc}`);
      for (const [x0, y0, x1, y1] of data.highlights) {
        if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined || x0 >= x1 || y0 >= y1) continue;
        const mark = document.createElement("span");
        mark.style.inset = `${y0 / data.height * 100}% ${100 - x1 / data.width * 100}% ${100 - y1 / data.height * 100}% ${x0 / data.width * 100}%`;
        marks.append(mark);
      }
      scroll.hidden = false;
      scrollToHighlight();
      zoom.hidden = false;
      announce(status, citation.quote && !marks.children.length ? "The page is available. The quote could not be highlighted." : "");
    } catch {
      if (current === request) announce(status, unavailable);
    }
  }

  function ruleCard(row: StudyRule, first: Citation, additional: Citation[]): HTMLLIElement {
    const entry = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rule-button cursor-interaction";
    const name = document.createElement("strong");
    name.textContent = row.label ?? first.doc;
    const value = row.value === undefined ? undefined : `${row.value}${row.unit ? ` ${row.unit}` : ""}`;
    button.append(name);
    if (value) {
      const detail = document.createElement("span");
      detail.textContent = value;
      button.append(detail);
    }
    const attribution = [row.source, row.source_status && (statuses[row.source_status] ?? row.source_status)]
      .filter(Boolean).join(" · ");
    if (attribution) {
      const source = document.createElement("span");
      source.className = "rule-source";
      source.textContent = attribution;
      button.append(source);
    }
    const page = document.createElement("span");
    page.className = "citation-link";
    page.textContent = citationLabel(first);
    button.append(page);
    button.onclick = () => void open(first, button);
    entry.append(button);
    if (additional.length) {
      const citations = document.createElement("ul");
      for (const citation of additional) {
        const item = document.createElement("li");
        item.append(citationButton(citation, open));
        citations.append(item);
      }
      entry.append(citations);
    }
    return entry;
  }

  back.onclick = () => showList(true);
  zoom.onclick = () => {
    const zoomed = paper.toggleAttribute("data-zoom");
    zoom.textContent = zoomed ? "Fit width" : "Zoom in";
    scrollToHighlight();
  };

  return {
    close: showList,
    open,
    setRules(id: number, rows: StudyRule[]) {
      if (project !== id) showList();
      project = id;
      const cards = rows.flatMap((row) => {
        const [first, ...additional] = citedPages(row);
        return first ? [ruleCard(row, first, additional)] : [];
      });
      rules.replaceChildren(...cards);
      announce(element("sources-empty"), cards.length ? "" : "There are no cited rules in this study.");
    },
  };
}
