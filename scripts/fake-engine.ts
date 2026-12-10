import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PlotCheckStatus, RunStatus } from "../src/shared/contracts.js";
import { isDataCenterDraft, type DataCenterDraft, type Draft, type StandardDraft } from "../src/server/engine.js";

const freeCancelSeconds = 120;

type FakeRun = {
  run_uuid: string;
  project_id: number;
  status: RunStatus;
  current_step: string;
  progress_pct: number;
  created_at: string;
  updated_at: string;
  cancellable_until: string;
  completed_at?: string;
  cancelled_at?: string;
  failed_at?: string;
  error_message?: string;
};

type FakePreparation = {
  preparation_id: string;
  status: "ready" | "released" | "expired" | "consumed";
  credits_required: number;
  free_cancel_seconds: number;
  input_fingerprint: string;
  expires_at: string;
  preview: { site_resolution: { parcels: Array<{ id: string }> } };
  run?: FakeRun;
};

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const bytes of request) chunks.push(Buffer.from(bytes));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

export function createFakeEngine(now = Date.now) {
  const state = {
    plotStatus: "studyable" as PlotCheckStatus,
    quoteCredits: 5,
    preparationCredits: 5,
    standardQuoteCredits: 1,
    standardPreparationCredits: 1,
    billing: { available_credits: 100, reserved_credits: 0, unlimited_credits: false },
    billingUnavailable: false,
    preparationParcelId: undefined as string | undefined,
    malformedPreparationPreview: false,
    timeoutAfterRun: false,
    timeoutAfterPreparation: false,
    prepareCalls: 0,
    recoverCalls: 0,
    runCalls: 0,
    cancelCalls: 0,
    releases: 0,
    drafts: [] as DataCenterDraft[],
    standardDrafts: [] as StandardDraft[],
    preparations: new Map<string, FakePreparation>(),
    runs: new Map<string, FakeRun>(),
    optionPowers: [9, 16] as Array<number | null>,
  };

  function preparationStatus(preparation: FakePreparation) {
    if (preparation.status === "ready" && now() >= Date.parse(preparation.expires_at)) {
      preparation.status = "expired";
    }
    return preparation.status;
  }

  function preparationReply(preparation: FakePreparation) {
    return state.malformedPreparationPreview ? { ...preparation, preview: "invalid test preview" } : preparation;
  }

  function outOfCredits(price: number): boolean {
    return !state.billing.unlimited_credits && state.billing.available_credits < price;
  }

  function refuseCredits(response: ServerResponse): void {
    json(response, 429, {
      detail: { code: "quota_exceeded", reason: "insufficient_credits", credits_available: state.billing.available_credits },
    });
  }

  function recordDraft(draft: Draft) {
    if (isDataCenterDraft(draft)) {
      state.drafts.push(draft);
      return { quote: state.quoteCredits, preparation: state.preparationCredits };
    }
    state.standardDrafts.push(draft);
    return { quote: state.standardQuoteCredits, preparation: state.standardPreparationCredits };
  }

  const http = createServer(async (request, response) => {
    const path = (request.url ?? "").split("?")[0];
    if (!path) return json(response, 404, { detail: "Unknown endpoint" });
    try {
      if (path === "/healthz" && request.method === "GET") return json(response, 200, { status: "ok" });
      if (path === "/billing/summary" && request.method === "GET") {
        if (state.billingUnavailable) return json(response, 503, { detail: "Balance unavailable in this test" });
        return json(response, 200, { ...state.billing, plan: { name: "Synthetic plan" } });
      }
      if (path === "/feasibility/zone-quick-check" && request.method === "GET") {
        return json(response, 200, {
          zone: "UX-test", description: "Secteur d’activité (exemple fictif)", authoritative: false,
          zones: [{ zone: "UX-test", document: "synthetic-plan.pdf" }],
        });
      }
      if (path === "/feasibility/plot-check" && request.method === "POST") {
        const { draft } = await body(request) as { draft: Draft };
        const price = recordDraft(draft).quote;
        return json(response, 200, {
          status: state.plotStatus,
          ...(state.plotStatus === "studyable" && {
            credits_required: price, parcel_ids: [draft.site_input.parcel_id],
          }),
        });
      }
      if (path === "/feasibility/preparations" && request.method === "POST") {
        state.prepareCalls++;
        const { draft, request_id } = await body(request) as { draft: Draft; request_id: string };
        const price = recordDraft(draft).preparation;
        const draftDigest = createHash("sha256").update(JSON.stringify(draft)).digest("base64url");
        const fingerprint = `fake-v1:${draftDigest.slice(0, 32)}`;
        let preparation = state.preparations.get(request_id);
        if (preparation) {
          if (preparation.input_fingerprint !== fingerprint) {
            return json(response, 409, { detail: { code: "preparation_request_conflict" } });
          }
          preparationStatus(preparation);
        } else {
          if (outOfCredits(price)) return refuseCredits(response);
          preparation = {
            preparation_id: `test-preparation-${randomUUID()}`, status: "ready",
            input_fingerprint: fingerprint, credits_required: price, free_cancel_seconds: freeCancelSeconds,
            expires_at: new Date(now() + 20 * 60_000).toISOString(),
            preview: { site_resolution: { parcels: [{ id: state.preparationParcelId ?? draft.site_input.parcel_id }] } },
          };
          state.preparations.set(request_id, preparation);
        }
        if (state.timeoutAfterPreparation) {
          state.timeoutAfterPreparation = false;
          return;
        }
        return json(response, 200, preparationReply(preparation));
      }
      const byRequest = /^\/feasibility\/preparations\/by-request\/([^/]+)$/.exec(path);
      if (byRequest?.[1] && request.method === "GET") {
        state.recoverCalls++;
        const preparation = state.preparations.get(byRequest[1]);
        if (!preparation) return json(response, 404, { detail: "Préparation introuvable" });
        preparationStatus(preparation);
        return json(response, 200, preparationReply(preparation));
      }
      const prepRoute = /^\/feasibility\/preparations\/([^/]+)(\/run)?$/.exec(path);
      if (prepRoute?.[1]) {
        const id = decodeURIComponent(prepRoute[1]);
        const preparation = [...state.preparations.values()].find((entry) => entry.preparation_id === id);
        if (!preparation) return json(response, 404, { detail: { code: "preparation_not_found" } });
        const status = preparationStatus(preparation);
        if (!prepRoute[2] && request.method === "DELETE") {
          if (status === "ready") {
            preparation.status = "released";
            state.releases++;
          }
          return json(response, 200, preparationReply(preparation));
        }
        if (prepRoute[2] && request.method === "POST") {
          state.runCalls++;
          const { input_fingerprint, include_presentation } = await body(request) as {
            input_fingerprint: string; include_presentation: boolean;
          };
          if (input_fingerprint !== preparation.input_fingerprint || include_presentation !== true) {
            return json(response, 409, { detail: { code: "preparation_input_changed" } });
          }
          if (status !== "ready" && status !== "consumed") {
            return json(response, 409, { detail: { code: "preparation_expired" } });
          }
          if (!preparation.run) {
            if (outOfCredits(preparation.credits_required)) return refuseCredits(response);
            const started = new Date(now()).toISOString().slice(0, -1).replace("T", " ");
            const run: FakeRun = {
              run_uuid: `test-run-${randomUUID()}`, project_id: state.runs.size + 101,
              status: "queued", current_step: "queued", progress_pct: 0,
              created_at: started, updated_at: started,
              cancellable_until: new Date(now() + freeCancelSeconds * 1_000).toISOString(),
            };
            state.runs.set(run.run_uuid, run);
            preparation.run = run;
            preparation.status = "consumed";
            if (!state.billing.unlimited_credits) {
              state.billing.available_credits -= preparation.credits_required;
              state.billing.reserved_credits += preparation.credits_required;
            }
          }
          if (state.timeoutAfterRun) {
            state.timeoutAfterRun = false;
            return;
          }
          return json(response, 202, { project: { id: preparation.run.project_id }, run: preparation.run });
        }
      }
      const runRoute = /^\/feasibility\/runs\/([^/]+)(\/activity|\/cancel)?$/.exec(path);
      if (runRoute?.[1]) {
        const run = state.runs.get(decodeURIComponent(runRoute[1]));
        if (!run) return json(response, 404, { detail: "Analyse introuvable" });
        if (!runRoute[2] && request.method === "GET") return json(response, 200, run);
        if (runRoute[2] === "/activity" && request.method === "GET") {
          return json(response, 200, {
            counters: { pages_lues: 7, sources_officielles: 2 },
            current_document: { title: "Règlement de la commune fictive" },
          });
        }
        if (runRoute[2] === "/cancel" && request.method === "POST") {
          state.cancelCalls++;
          if (["queued", "running"].includes(run.status)) {
            if (now() > Date.parse(run.cancellable_until)) return json(response, 409, { detail: "Fenêtre de l’essai fermée" });
            run.updated_at = new Date(now()).toISOString();
            if (run.status === "queued") {
              run.status = "cancelled";
              run.cancelled_at = run.updated_at;
            } else {
              run.status = "cancellation_requested";
            }
          }
          return json(response, 200, run);
        }
      }
      if (/^\/feasibility\/projects\/\d+\/scenarios$/.test(path) && request.method === "GET") {
        return json(response, 200, state.optionPowers.map((power, index) => ({
          id: index + 1, name: `Option de test ${index + 1}`,
          metrics: { it_power_mw: power, total_power_mw: index === 0 ? 14 : 24, connection_voltage_kv: 20 },
        })));
      }
      const assets = /^\/feasibility\/projects\/(\d+)\/assets$/.exec(path);
      if (assets?.[1] && request.method === "GET") {
        const id = Number(assets[1]);
        return json(response, 200, [{ id, kind: "report_pdf", download_url: `/downloads/assets/${id}` }]);
      }
      if (/^\/downloads\/assets\/\d+$/.test(path) && (request.method === "GET" || request.method === "HEAD")) {
        response.writeHead(200, { "Content-Type": "application/pdf" }).end("%PDF-1.4\n% Synthetic report\n%%EOF\n");
        return;
      }
      return json(response, 404, { detail: "Unknown endpoint" });
    } catch {
      return json(response, 400, { detail: "Invalid fake engine request" });
    }
  });
  return { http, state };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.FAKE_ENGINE_PORT ?? 8171);
  createFakeEngine().http.listen(port, "127.0.0.1", () => {
    console.log(`Synthetic Faisabilis engine is listening on 127.0.0.1:${port}.`);
  });
}
