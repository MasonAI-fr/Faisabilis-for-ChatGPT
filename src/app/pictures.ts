import type { App } from "@modelcontextprotocol/ext-apps";
import type { StudyFile } from "../shared/study-results.js";
import { announce, element } from "./dom.js";

const captions = [
  ["presentation_png", "Presentation"],
  ["presentation_street_png", "Street view"],
  ["plan_png", "Site plan"],
  ["relief_plan_png", "Terrain plan"],
  ["relief_cut_png", "Terrain cut"],
  ["relief_cut_cross_png", "Terrain cross section"],
  ["relief_section_png", "Illustrated terrain section"],
  ["electricity_grid_map_png", "Grid map"],
] as const satisfies readonly (readonly [StudyFile["kind"], string])[];

export function createPictures(app: App) {
  const hero = element("study-presentation");
  const gallery = element("picture-gallery");
  const report = element<HTMLAnchorElement>("report-link");
  const reportStatus = element("report-status");
  const dialog = element<HTMLDialogElement>("picture-dialog");
  const photo = element<HTMLImageElement>("picture-detail");
  const viewport = element("picture-scroll");
  const size = element<HTMLButtonElement>("picture-size");
  const status = element("picture-status");
  let shown: string | undefined;
  let selected: string | undefined;

  function setSize(actual: boolean) {
    viewport.toggleAttribute("data-actual-size", actual);
    size.textContent = actual ? "Fit width" : "Actual size";
    viewport.scrollTo(actual ? (viewport.scrollWidth - viewport.clientWidth) / 2 : 0,
      actual ? (viewport.scrollHeight - viewport.clientHeight) / 2 : 0);
  }

  function open(file: StudyFile, caption: string) {
    shown = file.url;
    element("picture-title").textContent = caption;
    photo.alt = caption;
    viewport.hidden = true;
    size.hidden = true;
    announce(status, "Loading the full-size picture…");
    if (!dialog.open) dialog.showModal();
    photo.src = file.url;
  }

  function figure(file: StudyFile, caption: string, featured = false) {
    const figure = document.createElement("figure");
    figure.className = "study-picture";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "picture-button cursor-interaction";
    button.setAttribute("aria-label", `Open ${caption.toLowerCase()} at full size`);
    button.disabled = true;
    button.onclick = () => open(file, caption);
    const image = document.createElement("img");
    image.alt = caption;
    image.loading = featured ? "eager" : "lazy";
    image.decoding = "async";
    if (featured) image.fetchPriority = "high";
    const note = document.createElement("span");
    note.className = "picture-note";
    note.textContent = "Loading picture…";
    button.dataset.loading = "";
    image.onload = () => {
      delete button.dataset.loading;
      note.hidden = true;
      button.disabled = false;
    };
    image.onerror = () => {
      delete button.dataset.loading;
      image.hidden = true;
      note.textContent = "This picture is unavailable.";
    };
    image.src = file.url;
    button.append(image, note);
    figure.append(button);
    if (!featured) {
      const label = document.createElement("figcaption");
      label.textContent = caption;
      figure.append(label);
    }
    return figure;
  }

  report.onclick = async (event) => {
    event.preventDefault();
    announce(reportStatus, "");
    try {
      const result = await app.openLink({ url: report.href }, { timeout: 15_000 });
      if (!result.isError) return;
    } catch {
      // The host may deny or time out opening a link.
    }
    announce(reportStatus, "The report could not be opened. Try again.");
  };
  size.onclick = () => setSize(!viewport.hasAttribute("data-actual-size"));
  element("picture-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    shown = undefined;
    photo.removeAttribute("src");
  };
  photo.onload = () => {
    if (!dialog.open || photo.currentSrc !== shown) return;
    viewport.hidden = false;
    size.hidden = false;
    setSize(true);
    announce(status, "");
  };
  photo.onerror = () => {
    if (dialog.open && shown) announce(status, "The full-size picture could not be loaded.");
  };

  return {
    close() { if (dialog.open) dialog.close(); },
    setFiles(project: number, scenario: number | undefined, files: StudyFile[]) {
      const key = `${project}/${scenario}`;
      if (selected !== key && dialog.open) dialog.close();
      selected = key;

      const byKind = new Map(files.filter((file) => file.kind === "electricity_grid_map_png" || file.scenario_id === scenario)
        .map((file) => [file.kind, file]));
      const featured = byKind.get("presentation_png");
      hero.replaceChildren(...(featured ? [figure(featured, "Presentation", true)] : []));
      hero.hidden = !featured;
      const images = captions.flatMap(([kind, caption]) => {
        const file = byKind.get(kind);
        return file ? [figure(file, caption)] : [];
      });
      gallery.replaceChildren(...images);
      announce(element("pictures-empty"), images.length ? "" : "There are no pictures for this option.");
      const pdf = byKind.get("report_pdf");
      if (pdf) report.href = pdf.url;
      else report.removeAttribute("href");
      report.hidden = !pdf;
      announce(reportStatus, "");
    },
  };
}
