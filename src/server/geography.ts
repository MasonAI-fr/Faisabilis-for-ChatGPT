import { z } from "zod";
import { cadastralId, type CheckPlotInput } from "../shared/contracts.js";
import { ToolError } from "./errors.js";

const inseeCode = /^(?:\d{5}|2[AB]\d{3})$/;
const sectionFormat = /^[A-Z0-9]{1,2}$/;
const numberFormat = /^\d{1,4}$/;
const communeSchema = z.object({
  code: z.string().regex(inseeCode),
  nom: z.string(),
  departement: z.object({ nom: z.string() }).nullish(),
});
const position = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const polygon = z.array(z.array(position).min(4)).min(1);
const geometrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Polygon"), coordinates: polygon }),
  z.object({ type: z.literal("MultiPolygon"), coordinates: z.array(polygon).min(1) }),
]);
const parcelsSchema = z.object({
  features: z.array(z.object({
    properties: z.object({ idu: cadastralId, contenance: z.number().nonnegative().nullish() }),
    geometry: geometrySchema.nullish(),
  })),
});

type Position = z.infer<typeof position>;
type Polygon = z.infer<typeof polygon>;
type Commune = z.infer<typeof communeSchema>;

function normalizeName(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function location(polygons: Polygon[]) {
  const origin = polygons[0]?.[0]?.[0];
  if (!origin) throw new ToolError("The parcel geometry is unavailable. Check the parcel again later.");
  const [originLon, originLat] = origin;
  let minLon = originLon;
  let minLat = originLat;
  let maxLon = originLon;
  let maxLat = originLat;
  let totalArea = 0;
  let weightedLon = 0;
  let weightedLat = 0;

  for (const rings of polygons) {
    for (const [index, ring] of rings.entries()) {
      let previous = ring.at(-1) as Position;
      let twiceArea = 0;
      let xSum = 0;
      let ySum = 0;
      for (const point of ring) {
        const [lon, lat] = point;
        minLon = Math.min(minLon, lon);
        minLat = Math.min(minLat, lat);
        maxLon = Math.max(maxLon, lon);
        maxLat = Math.max(maxLat, lat);
        const x = lon - originLon;
        const y = lat - originLat;
        const prevX = previous[0] - originLon;
        const prevY = previous[1] - originLat;
        const cross = prevX * y - x * prevY;
        twiceArea += cross;
        xSum += (prevX + x) * cross;
        ySum += (prevY + y) * cross;
        previous = point;
      }
      if (twiceArea === 0) continue;
      const weight = index === 0 ? Math.abs(twiceArea) : -Math.abs(twiceArea);
      totalArea += weight;
      weightedLon += weight * xSum / (3 * twiceArea);
      weightedLat += weight * ySum / (3 * twiceArea);
    }
  }
  if (totalArea <= 0) throw new ToolError("The cadastre returned incomplete geometry. Check the parcel again later.");
  return {
    lon: originLon + weightedLon / totalArea,
    lat: originLat + weightedLat / totalArea,
    bbox: { minLon, minLat, maxLon, maxLat },
  };
}

export class Geography {
  constructor(private readonly request: typeof fetch = fetch) {}

  private async lookup<T>(url: URL, schema: z.ZodType<T>, message: string): Promise<T | undefined> {
    try {
      const response = await this.request(url, { signal: AbortSignal.timeout(10_000), redirect: "error" });
      if (response.status === 404) {
        await response.body?.cancel();
        return undefined;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      return schema.parse(await response.json());
    } catch {
      throw new ToolError(message);
    }
  }

  private async commune(reference: string): Promise<Commune> {
    const isCode = inseeCode.test(reference.toUpperCase());
    const url = new URL(isCode ? `/communes/${reference.toUpperCase()}` : "/communes", "https://geo.api.gouv.fr");
    url.searchParams.set("fields", "code,nom,departement");
    const unavailable = "The official commune directory is unavailable. Try checking the plot again later.";
    if (isCode) {
      const result = await this.lookup(url, communeSchema, unavailable);
      if (result?.code === reference.toUpperCase()) return result;
    } else {
      url.searchParams.set("nom", reference);
      url.searchParams.set("boost", "population");
      const results = await this.lookup(url, z.array(communeSchema), unavailable) ?? [];
      const exact = results.filter((result) => normalizeName(result.nom) === normalizeName(reference));
      const plausible = exact.length ? exact : results;
      if (plausible.length === 1 && plausible[0]) return plausible[0];
      if (plausible.length > 1) {
        const commune_candidates = plausible.map(({ code, nom, departement }) => ({
          insee: code, commune: nom, department: departement?.nom,
        }));
        const choices = commune_candidates.map(({ insee, commune, department }) =>
          [commune, department, insee].filter(Boolean).join(", "),
        );
        throw new ToolError(`Which commune did you mean? Use its INSEE code. ${choices.join(" / ")}.`, { commune_candidates });
      }
    }
    throw new ToolError("Commune not found. Check the spelling or provide its five-character INSEE code.");
  }

  async parcel(input: CheckPlotInput) {
    const id = input.cadastral_id?.trim().toUpperCase();
    let communeRef = input.commune?.trim();
    let section = input.section?.trim().toUpperCase();
    let number = input.number?.trim();
    if (input.cadastral_id !== undefined) {
      if (!id || !cadastralId.safeParse(id).success) {
        throw new ToolError("Provide a full 14-character cadastral ID or use commune, section and parcel number.");
      }
      if (communeRef || section || number) {
        throw new ToolError("Use either the full cadastral ID or the commune, section and parcel number.");
      }
      communeRef = id.slice(0, 5);
      section = id.slice(8, 10);
      number = id.slice(10);
    }
    if (!communeRef) throw new ToolError("Give the commune name or INSEE code, or a full cadastral ID.");
    if (!section || !sectionFormat.test(section) || !number || !numberFormat.test(number)) {
      throw new ToolError("Give a parcel section of one or two letters or digits and a parcel number of one to four digits.");
    }

    const commune = await this.commune(communeRef);
    const lookupSection = /^[A-Z]$/.test(section) ? `0${section}` : section;
    const query = new URLSearchParams({ code_insee: commune.code, section: lookupSection, numero: number.padStart(4, "0") });
    const response = await this.lookup(
      new URL(`https://apicarto.ign.fr/api/cadastre/parcelle?${query}`), parcelsSchema,
      "The official cadastre is unavailable. Try checking the plot again later.",
    );
    const matches = response?.features.filter(({ properties }) => !id || properties.idu === id) ?? [];
    if (!matches.length) throw new ToolError("Parcel not found. Check its commune, section and number, or use its full cadastral ID.");
    if (matches.length > 1) {
      const cadastral_ids = matches.map(({ properties }) => properties.idu);
      throw new ToolError(`Several parcels match. Use one full cadastral ID. ${cadastral_ids.join(", ")}.`, { cadastral_ids });
    }
    const match = matches[0];
    if (!match?.geometry) throw new ToolError("The parcel geometry is unavailable. Check the parcel again later.");
    const { idu, contenance } = match.properties;
    const point = location(match.geometry.type === "Polygon" ? [match.geometry.coordinates] : match.geometry.coordinates);
    return {
      ...point,
      id: idu,
      commune: commune.nom,
      insee: commune.code,
      department: commune.departement?.nom,
      area: contenance && contenance > 0 ? contenance : undefined,
    };
  }

  async aerial(bbox: { minLon: number; minLat: number; maxLon: number; maxLat: number }): Promise<Buffer | undefined> {
    const lonMargin = (bbox.maxLon - bbox.minLon) * 0.2;
    const latMargin = (bbox.maxLat - bbox.minLat) * 0.2;
    const bounds = [
      bbox.minLat - latMargin, bbox.minLon - lonMargin,
      bbox.maxLat + latMargin, bbox.maxLon + lonMargin,
    ];
    const query = new URLSearchParams({
      SERVICE: "WMS", VERSION: "1.3.0", REQUEST: "GetMap",
      LAYERS: "ORTHOIMAGERY.ORTHOPHOTOS", STYLES: "", CRS: "EPSG:4326",
      BBOX: bounds.join(","), WIDTH: "900", HEIGHT: "700", FORMAT: "image/jpeg",
    });
    try {
      const response = await this.request(new URL(`https://data.geopf.fr/wms-r/wms?${query}`), {
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) {
        await response.body?.cancel();
        return undefined;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      return bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9 ? bytes : undefined;
    } catch {
      return undefined;
    }
  }
}
