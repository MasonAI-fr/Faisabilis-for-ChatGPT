import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { dataCenterDraft, EngineClient, EngineError, standardDraft, type Draft, type Preparation } from "../src/server/engine.js";
import { Geography } from "../src/server/geography.js";

type SmokeClient = Pick<EngineClient, "plotCheck" | "zone" | "prepare" | "preparationIdByRequest" | "release">;

export async function smokeEngine(
  engine: SmokeClient,
  draft: Draft,
  { lon, lat }: { lon: number; lat: number },
  log: (line: string) => void = console.log,
): Promise<void> {
  const parcelId = draft.site_input.parcel_id;
  const plot = await engine.plotCheck(draft);
  if (plot.status !== "studyable") throw new Error(`plot-check returned ${plot.status}.`);
  if (!plot.parcel_ids.length || plot.parcel_ids.some((id) => id !== parcelId)) {
    throw new Error("plot-check resolved a different parcel.");
  }
  log(`plot-check ${plot.status} · ${parcelId} · ${plot.credits_required} credits`);

  const zone = await engine.zone(lon, lat);
  if (!zone.zone) throw new Error("zone-quick-check returned no zone.");
  log(`zone-quick-check ${zone.zone}`);

  const requestId = `cgpt-smoke-${randomUUID()}`;
  let preparation: Preparation | undefined;
  try {
    preparation = await engine.prepare(draft, requestId);
    if (preparation.status !== "ready" || !preparation.input_fingerprint) {
      throw new Error(`Preparation returned ${preparation.status} without a usable fingerprint or price hold.`);
    }
    const parcels = preparation.preview?.site_resolution?.parcels;
    if (preparation.credits_required !== plot.credits_required || !parcels?.length ||
      parcels.some(({ id }) => id !== parcelId)) {
      throw new Error("The prepared price or parcel differs from plot-check.");
    }
    log(`preparation ${preparation.status} · ${preparation.credits_required} credits · fingerprint length ${preparation.input_fingerprint.length}`);
  } finally {
    try {
      // A hold can exist even if the full preparation response could not be parsed.
      const id = preparation?.preparation_id ?? await engine.preparationIdByRequest(requestId);
      if (id) {
        const released = await engine.release(id);
        if (!["released", "expired", "unpriced"].includes(released.status)) {
          throw new Error(`Release returned ${released.status}.`);
        }
        log(`release ${released.status}`);
      }
    } catch (error) {
      throw new Error(`Could not confirm release of smoke request ${requestId}.`, { cause: error });
    }
  }
  log("Run endpoint calls 0");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const engine = new EngineClient(new URL("http://127.0.0.1:8170"));
    const parcel = await new Geography().parcel({ commune: "Villebon-sur-Yvette", section: "AP", number: "8" });
    console.log("Engine smoke for Villebon-sur-Yvette AP 8");
    await smokeEngine(engine, dataCenterDraft(parcel), parcel);

    const housingParcel = await new Geography().parcel({ commune: "13060", section: "AW", number: "558" });
    console.log("Engine smoke for Meyreuil AW 558 (collective housing)");
    await smokeEngine(engine, standardDraft(housingParcel, "collective_housing"), housingParcel);
  } catch (error) {
    const message = error instanceof EngineError
      ? `Engine request failed (${error.kind}${error.status ? `, HTTP ${error.status}` : ""}).`
      : error instanceof Error ? error.message : "Unknown smoke failure.";
    console.error(`Engine smoke failed. ${message}`);
    process.exitCode = 1;
  }
}
