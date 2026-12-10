import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { OpenAIExtensions } from "@openai/mcp-extensions/app";
import "@openai/mcp-extensions/app/styles.css";
import "./styles.css";
import type { Maquette } from "../shared/maquette.js";
import { studyOptionForModel } from "../shared/study-presentation.js";
import type { PanelStudy, ShowStudy, StudyFile, StudyOption, StudySummary } from "../shared/study-results.js";
import { createBudgetControl, optionContext } from "./budget.js";
import { announce, element, parcelName, toolMessage } from "./dom.js";
import { createPictures } from "./pictures.js";
import { createSources } from "./sources.js";
import { createStudyList } from "./study-list.js";
import { createStudyReading } from "./study-reading.js";
import { createViewer } from "./viewer.js";

type PanelMeta = Partial<Pick<PanelStudy, "summary" | "files" | "rules" | "reading">> & { maquette?: Maquette; view?: "list" };
const studyViews = ["study", "sources", "pictures"] as const;

const status = element("status");
const chooser = element("study-list");
const studySection = element("study");
const optionTabs = element("options");
const tabPanel = element("option-panel");
const optionStatus = element("option-status");
const viewport = element("viewport");
const canvas = element<HTMLCanvasElement>("model-canvas");
const picture = element<HTMLImageElement>("model-picture");
const modelStatus = element("model-status");
const help = element("model-help");
const viewControls = element("view-controls");
const colorPreference = matchMedia("(prefers-color-scheme: dark)");
const number = new Intl.NumberFormat(document.documentElement.lang, { maximumFractionDigits: 2 });
const dataCenterFigures = [
  ["it_power_mw", "IT power", "MW"], ["total_power_mw", "Total power", "MW"],
  ["grid_request_mva", "Grid request", "MVA"], ["connection_voltage_kv", "Voltage", "kV"],
  ["data_floors", "Data floors", ""], ["height_m", "Height", "m"],
] as const;
const standardFigures = [
  ["sdp_m2", "Floor area", "m²"], ["units", "Homes", ""],
  ["levels", "Levels", ""], ["floors", "Levels", ""],
  ["height_m", "Height", "m"], ["footprint_m2", "Footprint", "m²"],
  ["parking_spaces", "Parking spaces", ""], ["footprint_pct", "Footprint share", "%"],
  ["shab_m2", "Living area", "m²"], ["collective_units", "Flats", ""],
  ["houses_count", "Houses", ""], ["hotel_room_count", "Hotel rooms", ""],
  ["parking_spaces_outdoor", "Outdoor parking", ""], ["parking_spaces_covered", "Covered parking", ""],
  ["parking_underground_spaces", "Underground parking", ""], ["parking_spaces_required_min", "Required parking", ""],
  ["parking_spaces_allowed_max", "Parking limit", ""], ["bicycle_spaces", "Bike spaces", ""],
  ["bicycle_area_m2", "Bike parking area", "m²"], ["green_area_m2", "Green area", "m²"],
  ["full_ground_area_m2", "Open ground", "m²"],
] as const;

const app = new App({ name: "Faisabilis study", version: "1.0.0" }, { availableDisplayModes: ["fullscreen"] });
const openai = new OpenAIExtensions(app);
const sources = createSources(app);
const pictures = createPictures(app);
const studyList = createStudyList(app, (project) => void select(project));
const renderReading = createStudyReading((citation, button) => {
  showView("sources");
  void sources.open(citation, button, () => showView("study"));
});
let viewer: ReturnType<typeof createViewer>;
let viewerProject: number | undefined;
let viewerUnavailable = false;
let fallbackUrl: string | undefined;
let usingFallback = false;
let active: { summary: StudySummary; scenario?: number } | undefined;
let requestNumber = 0;
let pending: { project: number; scenario?: number; fromBudget: boolean } | undefined;
let contextQueue = Promise.resolve();
const budget = createBudgetControl(app, openai, (project, scenario) => {
  if (scenario !== undefined) void select(project, scenario, true);
  else if (pending?.fromBudget) cancelSelection();
}, publishContext);

function showView(view: typeof studyViews[number]) {
  for (const item of studyViews) {
    element(`${item}-view`).hidden = item !== view;
    const button = element(`view-${item}`);
    if (item === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

for (const view of studyViews) element(`view-${view}`).onclick = () => showView(view);
element("view-list").onclick = openStudyList;

function publishContext(text: string, data: Record<string, unknown>) {
  const extension = openai.modelContext;
  if (!extension && !app.getHostCapabilities()?.updateModelContext) return;
  contextQueue = contextQueue.then(async () => {
    const params = { content: [{ type: "text" as const, text }], structuredContent: data };
    const options = { timeout: 15_000 };
    if (extension) await extension.update(params, options);
    else await app.updateModelContext(params, options);
  }).catch(() => undefined);
}

function labeledValue(label: string, value: string | Node): HTMLDivElement {
  const pair = document.createElement("div");
  const term = document.createElement("dt");
  const definition = document.createElement("dd");
  term.textContent = label;
  definition.append(value);
  pair.append(term, definition);
  return pair;
}

function renderHeader({ project_id, plot, outcome, programme }: StudySummary) {
  element("commune").textContent = plot.commune ?? plot.insee ?? `Project ${project_id}`;
  const badge = element("outcome");
  badge.dataset.outcome = outcome;
  badge.textContent = outcome === "buildable" ? "Buildable" : "No capacity under the current plan";
  const details = element("plot");
  details.replaceChildren();

  const parcels = plot.cadastral_ids;
  const first = parcels[0];
  if (first && parcels.length === 1) details.append(labeledValue("Parcel", parcelName(first)));
  if (first && parcels.length > 1) {
    const disclosure = document.createElement("details");
    const label = document.createElement("summary");
    label.textContent = `${parcelName(first)} + ${parcels.length - 1}`;
    const list = document.createElement("ul");
    list.className = "parcel-list";
    for (const id of parcels) {
      const item = document.createElement("li");
      item.textContent = id;
      list.append(item);
    }
    disclosure.append(label, list);
    details.append(labeledValue("Parcels", disclosure));
  }
  if (plot.area_m2 !== undefined) details.append(labeledValue("Area", `${number.format(plot.area_m2)} m²`));
  if (plot.zone?.label) details.append(labeledValue("Zone", plot.zone.label));
  if (programme) details.append(labeledValue("Programme", programme.replaceAll("_", " ")));
}

function renderTabs(summary: StudySummary) {
  const choices = summary.options.map((option, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "option cursor-interaction";
    button.id = `option-${option.scenario_id}`;
    button.dataset.scenario = String(option.scenario_id);
    button.setAttribute("role", "tab");
    button.setAttribute("aria-controls", tabPanel.id);
    button.textContent = option.name;
    button.onclick = () => void select(summary.project_id, option.scenario_id);
    button.onkeydown = (event) => {
      const last = summary.options.length - 1;
      const next = event.key === "ArrowLeft" ? (index + last) % (last + 1)
        : event.key === "ArrowRight" ? (index + 1) % (last + 1)
        : event.key === "Home" ? 0 : event.key === "End" ? last : undefined;
      if (next === undefined) return;
      event.preventDefault();
      choices[next]?.focus();
      choices[next]?.click();
    };
    return button;
  });
  optionTabs.replaceChildren(...choices);
  optionTabs.hidden = choices.length === 0;
}

function renderFigures(option: StudyOption | undefined, standard: boolean) {
  const values = element("figures");
  values.replaceChildren();
  for (const [key, label, unit] of standard ? standardFigures : dataCenterFigures) {
    if (key === "floors" && option?.levels !== undefined) continue;
    const raw = option?.[key];
    if (raw === undefined) {
      if (!standard) values.append(labeledValue(label, "—"));
      continue;
    }
    const value = document.createDocumentFragment();
    value.append(number.format(raw));
    if (unit) {
      const suffix = document.createElement("span");
      suffix.textContent = unit;
      value.append(" ", suffix);
    }
    values.append(labeledValue(label, value));
  }
  values.hidden = values.childElementCount === 0;
}

function updateTheme() {
  const theme = document.documentElement.dataset.theme;
  viewer?.theme(theme ? theme === "dark" : colorPreference.matches);
}

function showFallback() {
  usingFallback = true;
  canvas.hidden = true;
  viewControls.hidden = true;
  element("terrain-elevation").hidden = true;
  picture.hidden = true;
  announce(help, "");
  announce(modelStatus, fallbackUrl ? "Loading the study image…" : "The 3D view and study image are unavailable for this option.");
  if (!fallbackUrl) {
    picture.removeAttribute("src");
    return;
  }
  if (picture.src !== fallbackUrl) picture.src = fallbackUrl;
  if (picture.complete && picture.naturalWidth) showLoadedPicture();
}

function showLoadedPicture() {
  if (!usingFallback || !fallbackUrl || picture.currentSrc !== fallbackUrl) return;
  picture.hidden = false;
  announce(modelStatus, "");
  announce(help, "Interactive 3D is unavailable. Showing the study image.");
}

function loseViewer() {
  viewer?.dispose();
  viewer = undefined;
  viewerUnavailable = true;
  showFallback();
}

function renderModel(project: number, maquette: Maquette | undefined, file: StudyFile | undefined, option?: StudyOption) {
  fallbackUrl = file?.url;
  picture.alt = option ? `Study image of ${option.name}` : "Study image of the site";
  if (maquette && !viewerUnavailable) {
    try {
      viewer ??= createViewer(canvas, viewport, loseViewer, () => announce(modelStatus, ""));
      if (!viewer) viewerUnavailable = true;
      else {
        usingFallback = false;
        canvas.hidden = false;
        announce(modelStatus, "Drawing the 3D view…");
        canvas.setAttribute("aria-label", maquette.buildings.length
          ? `3D site model. Buildings include ${maquette.buildings.map(({ name }) => name).join(", ")}.`
          : "3D site model");
        viewer.setModel(maquette, viewerProject !== project);
        viewerProject = project;
        updateTheme();
        picture.hidden = true;
        picture.removeAttribute("src");
        viewControls.hidden = false;
        element("elevation-range").textContent = `${number.format(maquette.ground.low_m)}–${number.format(maquette.ground.high_m)} m NGF`;
        element("terrain-elevation").hidden = false;
        announce(help, "Drag to orbit. Scroll or pinch to zoom.");
        return;
      }
    } catch {
      // A picture can still be shown if this model or its WebGL context fails.
    }
  }
  showFallback();
}

function renderStudy({ summary, scenario_id: scenario, files, rules = [], reading = {} }: PanelStudy, maquette?: Maquette) {
  if (active?.summary.project_id !== summary.project_id) showView("study");
  const sameTabs = active?.summary.project_id === summary.project_id && active.summary.options.length === summary.options.length
    && active.summary.options.every((option, index) => option.scenario_id === summary.options[index]?.scenario_id && option.name === summary.options[index]?.name);
  if (!sameTabs) {
    renderHeader(summary);
    renderTabs(summary);
  }
  active = { summary, scenario };
  if (!chooser.hidden) studyList.cancel();
  chooser.hidden = true;
  studySection.hidden = false;
  announce(status, "");
  announce(optionStatus, "");
  for (const tab of optionTabs.querySelectorAll<HTMLButtonElement>("[role=tab]")) {
    const selected = Number(tab.dataset.scenario) === scenario;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  if (scenario !== undefined) tabPanel.setAttribute("aria-labelledby", `option-${scenario}`);
  else tabPanel.removeAttribute("aria-labelledby");
  const option = summary.options.find(({ scenario_id }) => scenario_id === scenario);
  const standard = summary.programme !== undefined;
  renderFigures(option, standard);
  element("power-budget").hidden = standard;
  budget.setStudy(standard ? undefined : summary, scenario);
  sources.setRules(summary.project_id, rules);
  pictures.setFiles(summary.project_id, scenario, files);
  renderReading(summary, option, reading);
  renderModel(summary.project_id, maquette, files.find(({ kind, scenario_id }) => kind === "maquette_view_png" && scenario_id === scenario), option);
  return option;
}

function openStudyList() {
  cancelSelection();
  active = undefined;
  budget.setStudy();
  pictures.close();
  sources.close();
  studySection.hidden = true;
  chooser.hidden = false;
  announce(status, "");
  void studyList.load();
}

function cancelSelection() {
  requestNumber++;
  pending = undefined;
  tabPanel.removeAttribute("aria-busy");
  announce(optionStatus, "");
}

async function select(project_id: number, scenario_id?: number, fromBudget = false) {
  if (pending?.project === project_id && pending.scenario === scenario_id) return;
  if (scenario_id !== undefined && active?.summary.project_id === project_id && active.scenario === scenario_id) {
    if (pending) cancelSelection();
    else announce(optionStatus, "");
    return;
  }
  const request = ++requestNumber;
  pending = { project: project_id, scenario: scenario_id, fromBudget };
  tabPanel.setAttribute("aria-busy", "true");
  const feedback = active ? optionStatus : status;
  announce(feedback, "Loading the study option…");
  try {
    const result = await app.callServerTool({ name: "panel_study", arguments: { project_id, scenario_id } }, { timeout: 180_000 });
    if (request !== requestNumber) return;
    const data = result.structuredContent as PanelStudy | undefined;
    if (result.isError || !data?.summary) {
      announce(feedback, result.isError ? toolMessage(result, "The study could not be opened. Try again shortly.")
        : "The study data is missing. Try selecting the option again.");
      return;
    }
    const option = renderStudy(data, (result._meta as PanelMeta | undefined)?.maquette);
    if (option && !fromBudget && !budget.hasDecision()) {
      const programme = data.summary.programme;
      const context = programme === undefined ? optionContext(option) : { programme, ...studyOptionForModel(option) };
      publishContext(`Selected ${option.name} in the Faisabilis study for project ${project_id}.`, { project_id, ...context });
    }
  } catch {
    if (request === requestNumber) announce(feedback, "This option could not be loaded. Try selecting it again.");
  } finally {
    if (request === requestNumber) {
      pending = undefined;
      tabPanel.removeAttribute("aria-busy");
    }
  }
}

function applyHost(context: ReturnType<App["getHostContext"]>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context && Object.hasOwn(context, "safeAreaInsets")) {
    for (const side of ["top", "right", "bottom", "left"] as const) {
      const px = context.safeAreaInsets?.[side] ?? 0;
      document.documentElement.style.setProperty(`--safe-${side}`, `${Math.max(0, px)}px`);
    }
  }
  updateTheme();
}

element("top").onclick = () => viewer?.frame(true);
element("reset").onclick = () => viewer?.frame();
picture.onload = showLoadedPicture;
picture.onerror = () => {
  if (!usingFallback || !fallbackUrl) return;
  picture.hidden = true;
  announce(help, "");
  announce(modelStatus, "The 3D view and study image are unavailable for this option.");
};
const initialResultTimer = window.setTimeout(() => {
  announce(status, "The study data has not arrived. Reopen Faisabilis from the conversation if this continues.");
}, 30_000);
colorPreference.addEventListener("change", updateTheme);
app.addEventListener("hostcontextchanged", applyHost);
app.ontoolresult = (result) => {
  clearTimeout(initialResultTimer);
  cancelSelection();
  if (result.isError) {
    announce(status, toolMessage(result, "The study could not be opened. Try again shortly."));
    return;
  }
  try {
    const data = result.structuredContent as ShowStudy | undefined;
    const meta = result._meta as PanelMeta | undefined;
    if (meta?.summary && meta.rules && meta.reading) {
      const { summary, rules, files = [], reading } = meta;
      renderStudy({ summary, scenario_id: data?.scenario_id, rules, files, reading }, meta.maquette);
    } else if (data?.summary) void select(data.summary.project_id, data.scenario_id);
    else if (data || meta?.view === "list") openStudyList();
    else announce(status, "The study data is missing. Open the study again from the conversation.");
  } catch {
    announce(status, "The study could not be displayed. Open it again from the conversation.");
  }
};
app.onteardown = () => {
  clearTimeout(initialResultTimer);
  requestNumber++;
  studyList.cancel();
  viewer?.dispose();
  colorPreference.removeEventListener("change", updateTheme);
  return {};
};
try {
  await app.connect();
  applyHost(app.getHostContext());
} catch {
  clearTimeout(initialResultTimer);
  announce(status, "The Faisabilis panel could not connect. Open the study again from the conversation.");
}
