import { maquetteSchema } from "../../shared/maquette.js";
import {
  studyFileKind, type GetStudy, type GetStudyInput, type PanelSourcePageInput, type PanelStudyInput,
  type StudyFile, type StudySummary,
} from "../../shared/study-results.js";
import type { Config } from "../config.js";
import { EngineError } from "../engine.js";
import { ToolError } from "../errors.js";
import type { Store } from "../store.js";
import { StudyEngine, type DataCenterTables, type StudyAsset, type StudyProject } from "./study-engine.js";

const assetPath = /^\/files\/studies\/([1-9]\d*)\/([1-9]\d*)$/;
const maquettePngPath = /^\/downloads\/assets\/([1-9]\d*)$/;
const documentHash = /^[a-f0-9]{64}$/i;
type TrackedStudy = NonNullable<ReturnType<Store["lookupStudy"]>>;
type StudyData = Omit<GetStudy, "panel">;

function foldDocumentName(name: string): string {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
}

function studyPlot(project: StudyProject, quote?: ReturnType<Store["quote"]>): StudySummary["plot"] {
  const site = project.site_resolution;
  const parcel = site?.parcels?.[0];
  const communes = new Set(site?.parcels?.map((item) => item.feature?.properties?.nom_com).filter(Boolean));
  const zones = new Set(project.source_resolution?.capacity_zone_labels?.filter(Boolean));
  const area = [site?.official_area_m2, site?.computed_area_m2].find((value) => value != null && value > 0);
  const inputParcel = project.site_input?.parcel_id;
  return {
    commune: [...communes].join(" / ") || quote?.plot.commune,
    insee: parcel?.commune_insee ?? project.site_input?.commune_insee ?? quote?.plot.insee,
    cadastral_ids: parcel ? [...new Set(site?.parcels?.map(({ id }) => id))] : quote?.plot.cadastral_ids ?? (inputParcel ? [inputParcel] : []),
    area_m2: area ?? quote?.plot.area_m2,
    zone: zones.size ? { label: [...zones].join(" · ") } : quote?.plot.zone,
  };
}

function studyTables(study?: DataCenterTables | null, option?: DataCenterTables | null) {
  const table = <Key extends keyof DataCenterTables>(key: Key) => option?.[key] ?? study?.[key] ?? undefined;
  return {
    power: table("power_rows"), operator_request: table("operator_request"), procedures: table("procedure_rows"),
    risks: table("risk_rows"), heat: table("heat_rows"), connectivity: table("connectivity_rows"),
    doctrine: table("doctrine_rows"), alternatives: table("alternative_rows"), surveys: table("survey_rows"),
    next_studies: table("next_studies"),
  };
}

function standardProgramme(program: StudyProject["program"]): string | undefined {
  const type = program?.construction_type;
  const programme = type === "activity_zone" ? program?.activity?.kind ?? type : type;
  // Older study responses omit the programme and used the data center summary.
  return programme === "data_center" ? undefined : programme ?? undefined;
}

function completedAt(timestamp?: string | null): string | null {
  if (!timestamp) return null;
  // The loopback engine can omit the UTC designator.
  const utc = Date.parse(`${timestamp}Z`);
  const time = Number.isFinite(utc) ? utc : Date.parse(timestamp);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export class StudyResults {
  private readonly engine: StudyEngine;

  constructor(private readonly config: Config, private readonly store: Store) {
    this.engine = new StudyEngine(config.engineUrl);
  }

  private async finishedProject(id: number) {
    const [project, runs] = await Promise.all([this.engine.project(id), this.engine.runs(id)]);
    if (project.id !== id) throw new EngineError("invalid_response");
    const study = project.validation?.agent_python_study;
    const currentRuns = runs.filter(({ generation }) => generation === project.generation);
    const delivered = currentRuns.find(({ status, progress_pct }) => status === "completed" && progress_pct === 100);
    if (project.status !== "done" || !study || (currentRuns.length > 0 && !delivered)) {
      throw new ToolError("This project has no finished study to open. Use study_status for a tracked study or check the project ID.");
    }
    return { project, study, delivered };
  }

  private async read(id: number, scenario?: number, firstOption = false, tracked?: TrackedStudy) {
    const { project, study, delivered } = await this.finishedProject(id);
    const programme = standardProgramme(project.program);
    const standard = programme !== undefined;
    const scenarios = await this.engine.scenarios(id, standard);
    const options: StudySummary["options"] = scenarios.map(({ id, name, metrics }) => ({ scenario_id: id, name, ...metrics }));
    const selected = scenario ?? (firstOption ? options[0]?.scenario_id : undefined);
    if (selected !== undefined && !options.some(({ scenario_id }) => scenario_id === selected)) {
      throw new ToolError("That option does not belong to this study. Open the study to see its available options.");
    }
    const scenarioIds = project.validation?.agent_python_scenario_ids ?? [];
    const sheet = selected === undefined ? undefined : study.scenarios?.[scenarioIds.indexOf(selected)];
    const tables = standard ? studyTables() : studyTables(study.data_center, sheet?.data_center);
    const rules = study.regulatory_rows ?? [];
    const buildable = standard
      ? scenarios.some(({ id, status, metrics }) => status === "valid"
        && study.scenarios?.[scenarioIds.indexOf(id)]?.builds_nothing !== true
        && (metrics?.sdp_m2 === undefined || metrics.sdp_m2 > 0))
      : options.some(({ it_power_mw }) => it_power_mw !== undefined && it_power_mw > 0);
    const summary: StudySummary = {
      project_id: id,
      study_id: tracked?.study_id,
      ...(standard ? { programme } : {}),
      plot: studyPlot(project, tracked && this.store.quote(tracked.quote_id)),
      finished_at: completedAt(delivered?.completed_at),
      outcome: buildable ? "buildable" : "no_capacity",
      options,
      rule_count: rules.length,
      table_counts: Object.fromEntries(Object.entries(tables).flatMap(([key, table]) => table ? [[key, table.length]] : [])),
      methodology: study.methodology?.trim() ? study.methodology : undefined,
    };
    return { summary, scenario_id: selected, rules, tables, scenarioIds, generation: project.generation };
  }

  async get(input: GetStudyInput): Promise<StudyData> {
    if ((input.project_id === undefined) === (input.study_id === undefined)) {
      throw new ToolError("Provide either the project ID or the study ID from launch_study.");
    }
    const tracked = input.study_id ? this.store.lookupStudy({ study_id: input.study_id }) : undefined;
    const project = input.project_id ?? tracked?.project_id;
    if (project === undefined) throw new ToolError("Study not found in Faisabilis for ChatGPT. Use list_studies to find its ID.");
    const result = await this.read(project, input.scenario_id, false, tracked);
    const { summary, scenario_id, rules, tables } = result;
    const data: StudyData = { summary, scenario_id };
    for (const section of input.sections ?? []) {
      if (section === "rules") data.rules = rules;
      else if (section !== "files" && section !== "summary") {
        const table = tables[section];
        if (table !== undefined) Object.assign(data, { [section]: table });
      }
    }
    if (input.sections?.includes("files")) {
      data.files = this.fileLinks(result, await this.engine.assets(project));
    }
    return data;
  }

  async panel(input: PanelStudyInput) {
    const project = input.project_id;
    const result = await this.read(project, input.scenario_id, true);
    const { summary, scenario_id, rules, tables } = result;
    const [assets, delivery] = await Promise.all([
      this.engine.assets(project).catch(() => []),
      scenario_id === undefined ? undefined : this.engine.maquette(project, scenario_id).catch(() => undefined),
    ]);
    const files = this.fileLinks(result, assets);
    const picture = delivery?.files?.find(({ kind }) => kind === "maquette_view_png");
    const pictureId = picture && maquettePngPath.exec(picture.download_url)?.[1];
    if (pictureId && scenario_id !== undefined) {
      const file = { kind: "maquette_view_png", scenario_id, url: this.fileUrl(project, Number(pictureId)) } as const;
      const previous = files.findIndex((item) => item.kind === file.kind && item.scenario_id === scenario_id);
      if (previous < 0) files.push(file);
      else files[previous] = file;
    }
    const maquette = maquetteSchema.safeParse(delivery?.maquette).data;
    const { risks, procedures, next_studies } = tables;
    return { data: { summary, scenario_id, rules, files, reading: { risks, procedures, next_studies } }, maquette };
  }

  async sourcePage({ project_id, doc, pdf_page, quote }: PanelSourcePageInput) {
    const { project: { generation }, study } = await this.finishedProject(project_id);
    const folded = foldDocumentName(doc);
    const asset = (await this.engine.assets(project_id)).findLast(({ kind, meta, generation: revision }) => {
      const hash = meta?.document_sha256;
      return (revision == null || revision === generation) && kind === "python_study_source_pdf" && hash && documentHash.test(hash)
        && ((meta?.document_name && foldDocumentName(meta.document_name) === folded) || `${hash.toLowerCase()}.pdf` === folded);
    });
    const sha256 = asset?.meta?.document_sha256;
    if (!sha256) throw new ToolError("This source PDF is unavailable for the study. Choose another citation.");

    const name = asset?.meta?.document_name ?? doc;
    const aliases = new Set([folded, foldDocumentName(name), `${sha256.toLowerCase()}.pdf`]);
    const tables = [study.data_center, ...(study.scenarios ?? []).map((option) => option.data_center)];
    const rows = [...(study.regulatory_rows ?? []), ...tables.flatMap((table) =>
      [...(table?.risk_rows ?? []), ...(table?.procedure_rows ?? [])])];
    const reference = rows.flatMap((row) => row.citations ?? []).find((citation) =>
      citation.doc && aliases.has(foldDocumentName(citation.doc)) && citation.pdf_page === pdf_page
      && (quote === undefined || citation.quote === quote));
    if (quote !== undefined && !reference) throw new ToolError("Open the quote from its citation in this study.");

    try {
      const { image, width, height, highlights } = await this.engine.sourcePage(
        sha256.toLowerCase(), pdf_page, quote === undefined ? undefined : reference?.quote, reference?.page_region,
      );
      return { data: { doc: name, pdf_page, width, height, highlights }, image };
    } catch (error) {
      if (error instanceof EngineError && [404, 409, 415].includes(error.status ?? 0)) {
        throw new ToolError("This source page is unavailable. Go back and choose another citation.");
      }
      throw error;
    }
  }

  private fileLinks(result: { summary: StudySummary; scenarioIds: number[]; generation: number }, assets: StudyAsset[]): StudyFile[] {
    const { summary: { project_id, options }, scenarioIds, generation } = result;
    const files = new Map<string, StudyFile>();
    for (const asset of assets) {
      if (asset.generation != null && asset.generation !== generation) continue;
      const kind = studyFileKind.safeParse(asset.kind).data;
      if (kind === undefined) continue;
      const option = asset.meta?.scenario_id ?? scenarioIds[asset.meta?.study_index ?? -1];
      const scenario_id = kind === "electricity_grid_map_png" ? undefined : option;
      if (kind !== "electricity_grid_map_png" && !options.some((item) => item.scenario_id === scenario_id)) continue;
      // The engine lists oldest first. Retain the latest delivery for each option and file kind.
      files.set(`${kind}/${scenario_id ?? "study"}`, { kind, scenario_id, url: this.fileUrl(project_id, asset.id) });
    }
    return [...files.values()];
  }

  private fileUrl(project: number, id: number): string {
    return new URL(`/files/studies/${project}/${id}`, this.config.publicUrl).href;
  }

  async file(request: Request, pathname: string): Promise<Response | undefined> {
    const matches = assetPath.exec(pathname);
    if (!matches) return undefined;
    const projectId = Number(matches[1]);
    const assetId = Number(matches[2]);
    if (!Number.isSafeInteger(projectId) || !Number.isSafeInteger(assetId)) return new Response(null, { status: 404 });
    try {
      const asset = (await this.engine.assets(projectId)).find(({ id }) => id === assetId);
      const kind = studyFileKind.safeParse(asset?.kind).data;
      if (!asset || !kind) return new Response(null, { status: 404 });
      const { project } = await this.finishedProject(projectId);
      if (asset.generation != null && asset.generation !== project.generation) return new Response(null, { status: 404 });
      const response = await this.engine.download(asset.id, kind);
      const headers = new Headers({ "Cache-Control": "private, max-age=1800", "X-Content-Type-Options": "nosniff" });
      for (const key of ["Content-Type", "Content-Length", "Content-Disposition"] as const) {
        const value = response.headers.get(key);
        if (value !== null) headers.set(key, value);
      }
      if (request.method === "HEAD") {
        await response.body?.cancel().catch(() => undefined);
        return new Response(null, { headers });
      }
      return new Response(response.body, { headers });
    } catch (error) {
      const missing = error instanceof ToolError || (error instanceof EngineError && error.status === 404);
      const status = missing ? 404 : 502;
      return new Response(null, { status });
    }
  }
}
