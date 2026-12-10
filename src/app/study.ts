import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { OpenAIExtensions } from "@openai/mcp-extensions/app";
import "@openai/mcp-extensions/app/styles.css";
import "./styles.css";
import type { Maquette } from "../shared/maquette.js";
import type { PanelStudy, ShowStudy, StudyChoice, StudyFile, StudyOption, StudyRule, StudySummary } from "../shared/study-results.js";
import { createBudgetControl, optionContext } from "./budget.js";
import { announce, element, toolMessage } from "./dom.js";
import { createPictures } from "./pictures.js";
import { createSources } from "./sources.js";
import { createViewer } from "./viewer.js";

type PanelMeta = { summary?: StudySummary; maquette?: Maquette; files?: StudyFile[]; studies?: StudyChoice[]; rules?: StudyRule[] };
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
const figures = [
  ["it_power_mw", "IT power", "MW"], ["total_power_mw", "Total power", "MW"],
  ["grid_request_mva", "Grid request", "MVA"], ["connection_voltage_kv", "Voltage", "kV"],
  ["data_floors", "Data floors", ""], ["height_m", "Height", "m"],
] as const;

const app = new App({ name: "Faisabilis study", version: "1.0.0" }, { availableDisplayModes: ["fullscreen"] });
const openai = new OpenAIExtensions(app);
const sources = createSources(app);
const pictures = createPictures(app);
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

function parcelName(id: string): string {
  return `${id.slice(8, 10)} ${id.slice(10)}`;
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

function renderHeader({ project_id, plot, outcome }: StudySummary) {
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

function renderFigures(option: StudyOption | undefined) {
  const values = element("figures");
  values.replaceChildren();
  for (const [key, label, unit] of figures) {
    const raw = option?.[key];
    if (raw === undefined) {
      values.append(labeledValue(label, "—"));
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

function renderStudy(
  summary: StudySummary, scenario: number | undefined, maquette?: Maquette, files: StudyFile[] = [], rules: StudyRule[] = [],
) {
  if (active?.summary.project_id !== summary.project_id) showView("study");
  const sameTabs = active?.summary.project_id === summary.project_id && active.summary.options.length === summary.options.length
    && active.summary.options.every((option, index) => option.scenario_id === summary.options[index]?.scenario_id && option.name === summary.options[index]?.name);
  if (!sameTabs) {
    renderHeader(summary);
    renderTabs(summary);
  }
  active = { summary, scenario };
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
  renderFigures(option);
  budget.setStudy(summary, scenario);
  sources.setRules(summary.project_id, rules);
  pictures.setFiles(summary.project_id, scenario, files);
  renderModel(summary.project_id, maquette, files.find(({ kind, scenario_id }) => kind === "maquette_view_png" && scenario_id === scenario), option);
  return option;
}

function renderChoices(studies: StudyChoice[]) {
  active = undefined;
  studySection.hidden = true;
  chooser.hidden = false;
  announce(status, "");
  element("empty-list").hidden = studies.length > 0;
  const list = element("choices");
  list.replaceChildren();
  for (const { project_id, plot } of studies) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-secondary cursor-interaction";
    const first = plot.cadastral_ids[0];
    const commune = plot.commune ?? `Project ${project_id}`;
    button.textContent = first ? `${commune} · ${parcelName(first)}` : commune;
    button.onclick = () => void select(project_id);
    item.append(button);
    list.append(item);
  }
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
    const option = renderStudy(data.summary, data.scenario_id, (result._meta as PanelMeta | undefined)?.maquette, data.files, data.rules);
    if (option && !fromBudget && !budget.hasDecision()) {
      publishContext(`Selected ${option.name} in the Faisabilis study for project ${project_id}.`, { project_id, ...optionContext(option) });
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
    if (meta?.summary && meta.rules) renderStudy(meta.summary, data?.scenario_id, meta.maquette, meta.files, meta.rules);
    else if (data?.summary) void select(data.summary.project_id, data.scenario_id);
    else if (data || meta?.studies) renderChoices(meta?.studies ?? []);
    else announce(status, "The study data is missing. Open the study again from the conversation.");
  } catch {
    announce(status, "The study could not be displayed. Open it again from the conversation.");
  }
};
app.onteardown = () => {
  clearTimeout(initialResultTimer);
  requestNumber++;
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
