import { z } from "zod";

const number = z.number();
const point = z.tuple([number, number]);
const ring = z.array(point).min(3);
const polygon = z.array(ring).min(1);
const triangles = z.array(number).refine((mesh) => mesh.length % 9 === 0);
const solid = z.object({ rings: z.array(ring), mesh: triangles });

export const maquetteSchema = z.object({
  version: z.literal("maquette-v1"),
  origin: z.object({ x: number, y: number }),
  ground: z.object({
    rows: z.int().min(2), cols: z.int().min(2), pixel_m: number.positive(),
    x0: number, y_top: number, low_m: number, high_m: number, z_cm_b64: z.string(),
  }),
  site: z.array(polygon).min(1),
  buildings: z.array(z.object({
    name: z.string(),
    existing: z.boolean(),
    parts: z.array(solid.extend({ floor_m: number, eave_m: number, levels: z.int().nonnegative() })),
  })),
  neighbours: z.array(solid),
  layers: z.array(z.object({ type: z.string(), polygons: z.array(polygon) })),
  trees: z.array(z.tuple([number, number, number, number, number])),
  terrain: z.object({
    block: z.int().positive(),
    cut: z.array(z.int().nonnegative()).refine((cut) => cut.length % 2 === 0),
    ground: triangles, surfaces: triangles, banks: triangles, steps: triangles, walls: triangles,
  }).nullish(),
  platforms: z.array(z.object({ polygons: z.array(polygon), plane: z.tuple([number, number, number]) })).nullish(),
});

export type Maquette = z.infer<typeof maquetteSchema>;
export type PlanPoint = z.infer<typeof point>;
export type PlanRing = z.infer<typeof ring>;
export type PlanPolygon = z.infer<typeof polygon>;
