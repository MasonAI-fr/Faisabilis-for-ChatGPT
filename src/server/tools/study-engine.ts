import { z } from "zod";
import { EngineError } from "../engine.js";
import { cadastralId, runStatus } from "../../shared/contracts.js";
import { optionFigures, pageHighlight, projectId, scenarioId, studyFileKind, studyRow } from "../../shared/study-results.js";

function omitEmpty(value: unknown): unknown {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (Array.isArray(value)) {
    const items = value.map(omitEmpty).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  if (value && typeof value === "object") {
    const fields = Object.entries(value).map(([key, field]) => [key, omitEmpty(field)] as const)
      .filter(([, field]) => field !== undefined);
    return fields.length ? Object.fromEntries(fields) : undefined;
  }
  return value ?? undefined;
}

const rows = z.array(z.preprocess(omitEmpty, studyRow.optional())).transform((table) => table.filter((row) => row !== undefined))
  .nullish();
const dataCenter = z.object({
  power_rows: rows, operator_request: rows, procedure_rows: rows, risk_rows: rows, heat_rows: rows,
  connectivity_rows: rows, doctrine_rows: rows, alternative_rows: rows, survey_rows: rows,
  next_studies: z.array(z.string()).transform((items) => items.filter((item) => item.trim())).nullish(),
});

const project = z.object({
  id: projectId,
  status: z.string(),
  generation: z.int(),
  site_input: z.object({ parcel_id: cadastralId.nullish(), commune_insee: z.string().nullish() }).nullish(),
  site_resolution: z.object({
    parcels: z.array(z.object({
      id: cadastralId,
      commune_insee: z.string().nullish(),
      feature: z.object({ properties: z.object({ nom_com: z.string().nullish() }).nullish() }).nullish(),
    })).nullish(),
    official_area_m2: z.number().nullish(),
    computed_area_m2: z.number().nullish(),
  }).nullish(),
  source_resolution: z.object({ capacity_zone_labels: z.array(z.string()).nullish() }).nullish(),
  validation: z.object({
    agent_python_scenario_ids: z.array(scenarioId).nullish(),
    agent_python_study: z.object({
      methodology: z.string().nullish(),
      regulatory_rows: rows,
      scenarios: z.array(z.object({ data_center: dataCenter.nullish() })).nullish(),
      data_center: dataCenter.nullish(),
    }).nullish(),
  }).nullish(),
});

const scenarios = z.array(z.object({
  id: scenarioId,
  name: z.string(),
  metrics: z.preprocess(omitEmpty, optionFigures.optional()),
}));

const runs = z.array(z.object({
  generation: z.int(),
  status: runStatus,
  progress_pct: z.int().min(0).max(100),
  completed_at: z.string().nullish(),
}));

const assets = z.array(z.object({
  id: z.int().positive(),
  kind: z.string(),
  generation: z.int().nullish(),
  meta: z.object({
    scenario_id: scenarioId.nullish(), study_index: z.int().nonnegative().nullish(),
    document_name: z.string().nullish(), document_sha256: z.string().nullish(),
  }).nullish(),
}));

const sourcePage = z.object({
  image: z.string().startsWith("data:image/png;base64,"),
  width: z.int().positive(), height: z.int().positive(),
  highlights: z.array(pageHighlight),
});

const maquetteDelivery = z.object({
  maquette: z.unknown(),
  files: z.array(z.object({ kind: z.string(), download_url: z.string() })).nullish(),
});

export type StudyProject = z.infer<typeof project>;
export type DataCenterTables = z.infer<typeof dataCenter>;
export type StudyAsset = z.infer<typeof assets>[number];

export class StudyEngine {
  constructor(private readonly origin: URL) {}

  private async fetch(path: string, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(new URL(path, this.origin), { signal, redirect: "error" });
    } catch {
      throw new EngineError(signal.aborted ? "timeout" : "unavailable");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new EngineError("http", response.status);
    }
    return response;
  }

  private async json<T>(path: string, schema: z.ZodType<T>, timeout = 60_000): Promise<T> {
    const signal = AbortSignal.timeout(timeout);
    const response = await this.fetch(path, signal);
    const result = schema.safeParse(await response.json().catch(() => undefined));
    if (!result.success) throw new EngineError(signal.aborted ? "timeout" : "invalid_response");
    return result.data;
  }

  project(id: number) {
    return this.json(`/feasibility/projects/${id}`, project, 120_000);
  }

  scenarios(project: number) {
    return this.json(`/feasibility/projects/${project}/scenarios`, scenarios);
  }

  runs(project: number) {
    return this.json(`/feasibility/projects/${project}/runs`, runs);
  }

  assets(project: number) {
    return this.json(`/feasibility/projects/${project}/assets`, assets);
  }

  maquette(project: number, scenario: number) {
    return this.json(`/feasibility/projects/${project}/maquette?scenario=${scenario}`, maquetteDelivery);
  }

  sourcePage(sha256: string, page: number, quote?: string, region?: number[]) {
    const query = new URLSearchParams();
    if (quote !== undefined) query.set("quote", quote);
    if (region?.length === 4 && region.every((coordinate) => coordinate >= 0 && coordinate <= 1)) query.set("region", region.join(","));
    return this.json(`/feasibility/documents/${sha256}/page/${page}?${query}`, sourcePage);
  }

  async file(project: number, assetId: number, generation: number): Promise<Response | undefined> {
    const asset = (await this.assets(project)).find((item) => item.id === assetId
      && (item.generation == null || item.generation === generation));
    const kind = studyFileKind.safeParse(asset?.kind);
    if (!kind.success) return undefined;

    const response = await this.fetch(`/downloads/assets/${assetId}`, AbortSignal.timeout(60_000));
    const type = kind.data === "report_pdf" ? "application/pdf" : "image/png";
    if (response.headers.get("Content-Type")?.split(";")[0] !== type) {
      await response.body?.cancel().catch(() => undefined);
      throw new EngineError("invalid_response");
    }
    return response;
  }
}
