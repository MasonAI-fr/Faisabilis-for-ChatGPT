import {
  Box3, BufferGeometry, CanvasTexture, CylinderGeometry, DoubleSide, EdgesGeometry,
  Float32BufferAttribute, Group, LineBasicMaterial, LineLoop, LineSegments, Mesh, MeshLambertMaterial,
  SphereGeometry, SRGBColorSpace, Vector3, type Material,
} from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import type { Maquette, PlanPolygon, PlanRing } from "../shared/maquette.js";

type Ground = Maquette["ground"];
const layerColors = new Map([
  ["PLEINE_TERRE", "#bbcca8"], ["ESPACES_VERTS", "#cbd9b8"],
  ["VOIRIES", "#cbcdc8"], ["STATIONNEMENT", "#d9dee2"], ["EAUX_PLUVIALES", "#a5c6d8"],
]);

function terrainShade(height: number, ground: Ground): number {
  const span = ground.high_m - ground.low_m;
  return span > 0 ? 0.62 + 0.38 * Math.min(1, Math.max(0, height / span)) : 1;
}

function groundGrid(ground: Ground) {
  const { cols, rows, pixel_m: size, x0, y_top } = ground;
  const bytes = Uint8Array.from(atob(ground.z_cm_b64), (byte) => byte.charCodeAt(0));
  if (bytes.length !== rows * cols * 2) throw new Error("Invalid altitude grid.");
  const grid = new DataView(bytes.buffer);
  const cell = (row: number, col: number) => grid.getUint16(2 * (row * cols + col), true) / 100;
  const sample = (x: number, y: number) => {
    const col = Math.max(0, Math.min(cols - 1, (x - x0) / size - 0.5));
    const row = Math.max(0, Math.min(rows - 1, (y_top - y) / size - 0.5));
    const west = Math.floor(col);
    const north = Math.floor(row);
    const east = Math.min(west + 1, cols - 1);
    const south = Math.min(north + 1, rows - 1);
    const across = col - west;
    const down = row - north;
    const upper = cell(north, west) * (1 - across) + cell(north, east) * across;
    const lower = cell(south, west) * (1 - across) + cell(south, east) * across;
    return upper * (1 - down) + lower * down;
  };
  return { cell, sample };
}

type GroundCell = ReturnType<typeof groundGrid>["cell"];
type HeightPoint = [x: number, y: number, altitude: number];

function paintContours(ctx: CanvasRenderingContext2D, ground: Ground, cell: GroundCell) {
  const { rows, cols, low_m, high_m } = ground;
  const stride = Math.max(1, Math.ceil(Math.max(rows, cols) / 220));
  const interval = Math.max(1, Math.ceil((high_m - low_m) / 10));
  const columnScale = ctx.canvas.width / cols;
  const rowScale = ctx.canvas.height / rows;
  const point = (row: number, column: number): HeightPoint =>
    [(column + 0.5) * columnScale, (row + 0.5) * rowScale, low_m + cell(row, column)];

  function trace(a: HeightPoint, b: HeightPoint, c: HeightPoint) {
    const low = Math.min(a[2], b[2], c[2]);
    const high = Math.max(a[2], b[2], c[2]);
    for (let level = (Math.floor(low / interval) + 1) * interval; level <= high; level += interval) {
      let started = false;
      for (const [start, end] of [[a, b], [b, c], [c, a]] as const) {
        if ((start[2] < level) === (end[2] < level)) continue;
        const t = (level - start[2]) / (end[2] - start[2]);
        const x = start[0] + (end[0] - start[0]) * t;
        const y = start[1] + (end[1] - start[1]) * t;
        if (!started) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        started = true;
      }
    }
  }

  ctx.beginPath();
  for (let row = 0; row < rows - 1; row += stride) {
    const nextRow = Math.min(row + stride, rows - 1);
    for (let column = 0; column < cols - 1; column += stride) {
      const nextColumn = Math.min(column + stride, cols - 1);
      const nw = point(row, column), ne = point(row, nextColumn);
      const sw = point(nextRow, column), se = point(nextRow, nextColumn);
      trace(nw, sw, ne);
      trace(ne, sw, se);
    }
  }
  ctx.strokeStyle = "#535c426b";
  ctx.lineWidth = 1.8;
  ctx.stroke();
}

function groundTexture({ ground, site, layers, terrain }: Maquette, cell: GroundCell): CanvasTexture {
  const { cols, rows, pixel_m: size, x0, y_top } = ground;
  const canvas = document.createElement("canvas");
  const scale = 1536 / Math.max(cols, rows);
  canvas.width = Math.ceil(cols * scale);
  canvas.height = Math.ceil(rows * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Cannot draw the terrain surface.");

  function fill(polygons: PlanPolygon[], color: string) {
    if (!ctx) return;
    ctx.fillStyle = color;
    for (const polygon of polygons) {
      ctx.beginPath();
      for (const ring of polygon) {
        for (const [index, [x, y]] of ring.entries()) {
          const u = (x - x0) / (cols * size) * canvas.width;
          const v = (y_top - y) / (rows * size) * canvas.height;
          if (index === 0) ctx.moveTo(u, v);
          else ctx.lineTo(u, v);
        }
        ctx.closePath();
      }
      ctx.fill("evenodd");
    }
  }

  ctx.fillStyle = "#dadecf";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  fill(site, "#ece8da");
  for (const [type, color] of layerColors) {
    for (const layer of layers) if (layer.type === type) fill(layer.polygons, color);
  }
  if (!terrain) paintContours(ctx, ground, cell);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

function sampleIndices(count: number, step: number): number[] {
  const indices = [];
  for (let i = 0; i < count - 1; i += step) indices.push(i);
  indices.push(count - 1);
  return indices;
}

function groundGeometry(model: Maquette, cell: GroundCell, coarse: boolean): BufferGeometry {
  const { ground, terrain } = model;
  const stride = terrain?.block ?? (coarse ? 2 : 1);
  const { rows, cols, x0, y_top, pixel_m: size } = ground;
  const rowIndices = sampleIndices(rows, stride);
  const colIndices = sampleIndices(cols, stride);
  const cut = new Set<number>();
  if (terrain) {
    for (let i = 0; i < terrain.cut.length; i += 2) cut.add(terrain.cut[i]! * cols + terrain.cut[i + 1]!);
  }
  const positions = [], uvs = [], indices = [], colors = [];
  for (const row of rowIndices) {
    for (const col of colIndices) {
      const height = cell(row, col);
      const shade = terrainShade(height, ground);
      positions.push(x0 + (col + 0.5) * size, height, -y_top + (row + 0.5) * size);
      colors.push(shade, shade, shade);
      uvs.push((col + 0.5) / cols, 1 - (row + 0.5) / rows);
    }
  }
  const width = colIndices.length;
  for (let r = 0; r < rowIndices.length - 1; r++) {
    for (let c = 0; c < width - 1; c++) {
      if (cut.has(rowIndices[r]! * cols + colIndices[c]!)) continue;
      const nw = r * width + c;
      const sw = nw + width;
      indices.push(nw, sw, nw + 1, nw + 1, sw, sw + 1);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function triangleGeometry(triangles: number[], ground: Ground, textured = false): BufferGeometry {
  const positions = new Float32Array(triangles.length);
  const uvs = [];
  const colors = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const x = triangles[i]!, y = triangles[i + 1]!;
    positions[i] = x;
    positions[i + 1] = triangles[i + 2]! - ground.low_m;
    positions[i + 2] = -y;
    if (textured) {
      uvs.push((x - ground.x0) / (ground.cols * ground.pixel_m), 1 - (ground.y_top - y) / (ground.rows * ground.pixel_m));
      const shade = terrainShade(triangles[i + 2]! - ground.low_m, ground);
      colors.push(shade, shade, shade);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  if (textured) {
    geometry.setAttribute("uv", new Float32BufferAttribute(uvs, 2));
    geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  }
  geometry.computeVertexNormals();
  return geometry;
}

function insideRing(x: number, y: number, ring: PlanRing): boolean {
  let inside = false;
  let [px, py] = ring[ring.length - 1]!;
  for (const [cx, cy] of ring) {
    if ((cy > y) !== (py > y) && x < cx + (px - cx) * (y - cy) / (py - cy)) inside = !inside;
    px = cx;
    py = cy;
  }
  return inside;
}

function drapeLine(ring: PlanRing, height: (x: number, y: number) => number): LineGeometry {
  const points = [];
  let [px, py] = ring[ring.length - 1]!;
  for (const [cx, cy] of ring) {
    const segments = Math.max(1, Math.ceil(Math.hypot(cx - px, cy - py) / 2));
    for (let i = 0; i < segments; i++) {
      const x = px + (cx - px) * i / segments;
      const y = py + (cy - py) * i / segments;
      points.push(x, height(x, y) + 0.18, -y);
    }
    px = cx;
    py = cy;
  }
  points.push(points[0]!, points[1]!, points[2]!);
  return new LineGeometry().setPositions(points);
}

export function buildSite(model: Maquette, coarse: boolean) {
  const { ground, site, terrain } = model;
  const grid = groundGrid(ground);
  function height(x: number, y: number) {
    for (const platform of model.platforms ?? []) {
      if (platform.polygons.some(([outer, ...holes]) => outer && insideRing(x, y, outer) && !holes.some((ring) => insideRing(x, y, ring)))) {
        const [a, b, c] = platform.plane;
        return a * x + b * y + c - ground.low_m;
      }
    }
    return grid.sample(x, y);
  }

  const group = new Group();
  const texture = groundTexture(model, grid.cell);
  const groundMaterial = new MeshLambertMaterial({ map: texture, side: DoubleSide, vertexColors: true });
  const surface = new Mesh(groundGeometry(model, grid.cell, coarse), groundMaterial);
  surface.name = "Natural ground";
  group.add(surface);
  if (terrain) {
    for (const mesh of [terrain.ground, terrain.surfaces, terrain.banks]) {
      if (mesh.length) group.add(new Mesh(triangleGeometry(mesh, ground, true), groundMaterial));
    }
    for (const [mesh, color] of [[terrain.steps, "#ad9476"], [terrain.walls, "#a19b90"]] as const) {
      if (mesh.length) group.add(new Mesh(triangleGeometry(mesh, ground), new MeshLambertMaterial({ color, side: DoubleSide })));
    }
  }

  const framePoints = [];
  const outlineMaterial = new LineMaterial({ color: "#bd2b27", linewidth: 2.4, depthWrite: false });
  for (const polygon of site) {
    for (const ring of polygon) {
      const outline = new Line2(drapeLine(ring, height), outlineMaterial);
      outline.name = "Plot boundary";
      outline.renderOrder = 2;
      group.add(outline);
      for (const [x, y] of ring) framePoints.push(new Vector3(x, height(x, y), -y));
    }
  }

  const planned = new MeshLambertMaterial({ color: "#edcea1", side: DoubleSide });
  const existing = new MeshLambertMaterial({ color: "#c2ae9c", side: DoubleSide });
  const nearby = new MeshLambertMaterial({ color: "#c6c9c1", side: DoubleSide });
  const buildingEdge = new LineBasicMaterial({ color: "#554638" });
  const neighbourEdge = new LineBasicMaterial({ color: "#8c918a" });
  const floorLine = new LineBasicMaterial({ color: "#77614e", transparent: true, opacity: 0.64, depthWrite: false });
  const materials: Material[] = [groundMaterial, outlineMaterial, planned, existing, nearby, buildingEdge, neighbourEdge, floorLine];

  function solid(mesh: number[], wall: Material, edge: Material) {
    const geometry = triangleGeometry(mesh, ground);
    const object = new Mesh(geometry, wall);
    object.add(new LineSegments(new EdgesGeometry(geometry, 30), edge));
    return object;
  }

  for (const building of model.buildings) {
    const parts = new Group();
    parts.name = building.name;
    for (const part of building.parts) {
      if (!part.mesh.length) continue;
      const mesh = solid(part.mesh, building.existing ? existing : planned, buildingEdge);
      parts.add(mesh);
      for (let level = 1; level < part.levels; level++) {
        const aboveGround = part.floor_m + (part.eave_m - part.floor_m) * level / part.levels - ground.low_m;
        for (const ring of part.rings) {
          const geometry = new BufferGeometry().setFromPoints(ring.map(([x, y]) => new Vector3(x, aboveGround, -y)));
          mesh.add(new LineLoop(geometry, floorLine));
        }
      }
      mesh.geometry.computeBoundingBox();
      const bounds = mesh.geometry.boundingBox!;
      for (const x of [bounds.min.x, bounds.max.x]) {
        for (const z of [bounds.min.z, bounds.max.z]) framePoints.push(new Vector3(x, bounds.max.y, z));
      }
    }
    group.add(parts);
  }

  for (const { mesh } of model.neighbours) if (mesh.length) group.add(solid(mesh, nearby, neighbourEdge));
  if (model.trees.length) {
    const trunk = new CylinderGeometry(0.22, 0.32, 1, 6);
    const crown = new SphereGeometry(1, 9, 6);
    const bark = new MeshLambertMaterial({ color: "#7a6550" });
    const leaves = new MeshLambertMaterial({ color: "#66885d" });
    for (const [x, y, base, treeHeight, radius] of model.trees) {
      const stem = new Mesh(trunk, bark);
      const foliage = new Mesh(crown, leaves);
      stem.scale.y = treeHeight * 0.5;
      stem.position.set(x, base - ground.low_m + treeHeight * 0.25, -y);
      foliage.scale.set(radius, treeHeight * 0.36, radius);
      foliage.position.set(x, base - ground.low_m + treeHeight * 0.66, -y);
      group.add(stem, foliage);
    }
  }

  const bounds = new Box3().setFromPoints(framePoints);
  const center = bounds.getCenter(new Vector3());
  const size = bounds.getSize(new Vector3());
  const lowerSide = new Vector3(1, 0.68, 1);
  let least = Infinity;
  for (const x of [-1, 1]) {
    for (const z of [1, -1]) {
      const elevation = grid.sample(center.x + x * size.x * 0.35, -center.z - z * size.z * 0.35);
      if (elevation < least) {
        lowerSide.set(x * 0.7, 0.68, z);
        least = elevation;
      }
    }
  }

  function dispose() {
    const geometrySet = new Set<BufferGeometry>();
    const materialSet = new Set(materials);
    group.traverse((object) => {
      if (object instanceof Mesh || object instanceof LineSegments || object instanceof LineLoop) {
        geometrySet.add(object.geometry);
        for (const material of [object.material].flat()) materialSet.add(material);
      }
    });
    for (const geometry of geometrySet) geometry.dispose();
    for (const material of materialSet) material.dispose();
    texture.dispose();
  }

  return { group, framePoints, lowerSide, center, size, dispose };
}
