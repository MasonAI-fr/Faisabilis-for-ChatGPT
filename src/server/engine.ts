import { z } from "zod";
import { creditsOutput, engineRunId, plotCheckStatus, runStatus, type CreditBalance, type StandardProgramme } from "../shared/contracts.js";

type DraftBase = {
  name: string;
  site_input: {
    mode: "parcel_reference";
    commune_insee: string;
    section: string;
    parcel_number: string;
    prefixe: string;
    parcel_id: string;
  };
};

export type DataCenterDraft = DraftBase & {
  program: {
    construction_type: "activity_zone";
    activity: { kind: "data_center"; data_center: { it_power_mw?: number } };
    presentation_style: "faisabilis_feasibility_report";
  };
};

export type StandardDraft = DraftBase & { program: { construction_type: StandardProgramme } };
export type Draft = DataCenterDraft | StandardDraft;
type DraftParcel = { id: string; commune: string; insee: string };

export function isDataCenterDraft(draft: Draft): draft is DataCenterDraft {
  return draft.program.construction_type === "activity_zone";
}

function parcelReference(parcel: DraftParcel): DraftBase["site_input"] {
  const section = parcel.id.slice(8, 10);
  const parcel_number = String(Number(parcel.id.slice(10)));
  return {
    mode: "parcel_reference", commune_insee: parcel.insee, section, parcel_number,
    prefixe: parcel.id.slice(5, 8), parcel_id: parcel.id,
  };
}

export function dataCenterDraft(parcel: DraftParcel, targetItMw?: number): DataCenterDraft {
  const site_input = parcelReference(parcel);
  const { section, parcel_number } = site_input;
  return {
    name: `Centre de données - ${parcel.commune} ${section} ${parcel_number}`,
    site_input,
    program: {
      construction_type: "activity_zone",
      activity: {
        kind: "data_center",
        data_center: targetItMw === undefined ? {} : { it_power_mw: targetItMw },
      },
      presentation_style: "faisabilis_feasibility_report",
    },
  };
}

export function standardDraft(parcel: DraftParcel, programme: StandardProgramme): StandardDraft {
  const site_input = parcelReference(parcel);
  const { section, parcel_number } = site_input;
  return {
    name: `Étude de faisabilité - ${parcel.commune} ${section} ${parcel_number}`,
    site_input,
    program: { construction_type: programme },
  };
}

const opaqueString = z.string().min(1);
const checkSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("studyable"),
    credits_required: z.int().nonnegative(),
    parcel_ids: z.array(opaqueString),
  }),
  z.object({ status: plotCheckStatus.exclude(["studyable"]) }),
]);
const billingSummarySchema = creditsOutput.extend({ unlimited_credits: z.boolean().optional() });
const zoneSchema = z.object({
  zone: z.string().nullish(),
  description: z.string().nullish(),
  zones: z.array(z.object({ zone: z.string().nullish(), document: z.string().nullish() })).nullish(),
});
const preparationIdSchema = z.object({ preparation_id: opaqueString });
const preparationStateSchema = preparationIdSchema.extend({
  status: z.enum(["preparing", "ready", "unpriced", "expired", "released", "consumed"]),
});
const preparationSchema = preparationStateSchema.extend({
  input_fingerprint: opaqueString.nullish(),
  credits_required: z.int().nonnegative().nullish(),
  free_cancel_seconds: z.int().nonnegative().nullish(),
  preview: z.object({
    site_resolution: z.object({
      parcels: z.array(z.object({ id: opaqueString })).optional(),
    }).nullish(),
  }).nullish(),
});
const engineTimestamp = z.string().transform((timestamp, context) => {
  // The engine also emits timezone-less UTC timestamps.
  const utcTime = Date.parse(`${timestamp}Z`);
  const time = Number.isFinite(utcTime) ? utcTime : Date.parse(timestamp);
  if (!Number.isFinite(time)) {
    context.addIssue({ code: "custom", message: "Invalid engine timestamp." });
    return z.NEVER;
  }
  return new Date(time).toISOString();
});
const runSchema = z.object({
  run_uuid: engineRunId,
  project_id: z.int(),
  status: runStatus,
  current_step: z.string().nullish(),
  progress_pct: z.int().min(0).max(100),
  created_at: engineTimestamp,
  updated_at: engineTimestamp.optional(),
  completed_at: engineTimestamp.nullish(),
  failed_at: engineTimestamp.nullish(),
  cancelled_at: engineTimestamp.nullish(),
  cancellable_until: engineTimestamp.nullish(),
  error_message: z.string().nullish(),
});
const launchSchema = z.object({
  project: z.object({ id: z.int() }),
  run: runSchema,
});
const activitySchema = z.object({
  counters: z.object({
    pages_lues: z.int().nonnegative().nullish(),
    sources_officielles: z.int().nonnegative().nullish(),
  }).nullish(),
  current_document: z.object({ title: z.string().nullish() }).nullish(),
});
const scenariosSchema = z.array(z.object({
  name: z.string().nullish(),
  metrics: z.object({
    it_power_mw: z.number().nullish(),
    total_power_mw: z.number().nullish(),
    connection_voltage_kv: z.number().nullish(),
  }).nullish(),
}));
const reportAssetsSchema = z.array(z.object({ id: z.int().positive(), kind: z.string() }));

export type Preparation = z.infer<typeof preparationSchema>;
export type Run = z.infer<typeof runSchema>;

export class EngineError extends Error {
  constructor(
    readonly kind: "timeout" | "unavailable" | "invalid_response" | "http",
    readonly status?: number,
    readonly code?: string,
    readonly reason?: string,
    readonly creditsAvailable?: number,
  ) {
    super("Faisabilis engine request failed.");
  }
}

const errorSchema = z.object({
  detail: z.object({
    code: z.string().optional(),
    reason: z.string().optional(),
    credits_available: z.number().optional(),
  }),
});

export class EngineClient {
  constructor(private readonly origin: URL, private readonly timeoutMs = 60_000) {}

  private async request<T>(path: string, schema: z.ZodType<T>, method = "GET", body?: object): Promise<T> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await fetch(new URL(path, this.origin), {
        method,
        signal,
        redirect: "error",
        ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
      });
    } catch {
      throw new EngineError(signal.aborted ? "timeout" : "unavailable");
    }
    if (!response.ok) {
      const { data } = errorSchema.safeParse(await response.json().catch(() => undefined));
      const detail = data?.detail;
      throw new EngineError("http", response.status, detail?.code, detail?.reason, detail?.credits_available);
    }
    const data = schema.safeParse(await response.json().catch(() => undefined));
    if (!data.success) throw new EngineError(signal.aborted ? "timeout" : "invalid_response");
    return data.data;
  }

  plotCheck(draft: Draft) {
    return this.request("/feasibility/plot-check", checkSchema, "POST", { draft });
  }

  async credits(): Promise<CreditBalance> {
    const { unlimited_credits, ...balance } = await this.request("/billing/summary", billingSummarySchema);
    return unlimited_credits ? { ...balance, unlimited_credits } : balance;
  }

  zone(lon: number, lat: number) {
    const query = new URLSearchParams({ lon: String(lon), lat: String(lat) });
    return this.request(`/feasibility/zone-quick-check?${query}`, zoneSchema);
  }

  prepare(draft: Draft, request_id: string) {
    return this.request("/feasibility/preparations", preparationSchema, "POST", { draft, request_id });
  }

  private async findPreparation<T>(requestId: string, schema: z.ZodType<T>): Promise<T | undefined> {
    try {
      return await this.request(
        `/feasibility/preparations/by-request/${encodeURIComponent(requestId)}`, schema,
      );
    } catch (error) {
      if (error instanceof EngineError && error.status === 404) return undefined;
      throw error;
    }
  }

  preparationByRequest(requestId: string) {
    return this.findPreparation(requestId, preparationSchema);
  }

  async preparationIdByRequest(requestId: string) {
    return (await this.findPreparation(requestId, preparationIdSchema))?.preparation_id;
  }

  release(preparationId: string) {
    return this.request(
      `/feasibility/preparations/${encodeURIComponent(preparationId)}`, preparationStateSchema, "DELETE",
    );
  }

  launch(preparationId: string, input_fingerprint: string) {
    return this.request(
      `/feasibility/preparations/${encodeURIComponent(preparationId)}/run`,
      launchSchema, "POST", { input_fingerprint, include_presentation: true },
    );
  }

  run(runId: string) {
    return this.request(`/feasibility/runs/${encodeURIComponent(runId)}`, runSchema);
  }

  activity(runId: string) {
    return this.request(`/feasibility/runs/${encodeURIComponent(runId)}/activity`, activitySchema);
  }

  cancel(runId: string) {
    return this.request(`/feasibility/runs/${encodeURIComponent(runId)}/cancel`, runSchema, "POST");
  }

  scenarios(projectId: number) {
    return this.request(`/feasibility/projects/${projectId}/scenarios`, scenariosSchema);
  }

  async eventReportAsset(projectId: number): Promise<number | null> {
    const assets = await this.request(`/feasibility/projects/${projectId}/assets`, reportAssetsSchema);
    return assets.findLast(({ kind }) => kind === "report_pdf")?.id ?? null;
  }

  eventReportPdf(assetId: number, method: "GET" | "HEAD") {
    return fetch(new URL(`/downloads/assets/${assetId}`, this.origin), {
      method, redirect: "error", signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  async healthy(): Promise<boolean> {
    const result = await fetch(new URL("/healthz", this.origin), {
      signal: AbortSignal.timeout(2_000), redirect: "error",
    }).catch(() => undefined);
    await result?.body?.cancel().catch(() => undefined);
    return result?.ok ?? false;
  }
}
