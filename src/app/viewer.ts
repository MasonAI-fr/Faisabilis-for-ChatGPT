import { Color, DirectionalLight, HemisphereLight, PerspectiveCamera, Scene, Vector3, WebGLRenderer } from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { Maquette } from "../shared/maquette.js";
import { buildSite } from "./site-model.js";

export function createViewer(
  canvas: HTMLCanvasElement, viewport: HTMLElement, unavailable: () => void, rendered: () => void,
) {
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false });
  if (!gl) return undefined;
  const renderer = new WebGLRenderer({ canvas, context: gl, antialias: true });
  const scene = new Scene();
  const background = new Color();
  scene.background = background;
  scene.add(new HemisphereLight("#ffffff", "#9d998b", 1.05));
  const sun = new DirectionalLight("#fff8ed", 1.8);
  sun.position.set(-170, 105, 125);
  scene.add(sun);

  const camera = new PerspectiveCamera(40, 1, 1, 10_000);
  const controls = new OrbitControls(camera, canvas);
  controls.minPolarAngle = 0.001;
  controls.maxPolarAngle = Math.PI / 2 - 0.025;
  controls.enableDamping = false;
  controls.zoomToCursor = true;
  let site: ReturnType<typeof buildSite> | undefined;
  let anchor: { x: number; y: number; low: number } | undefined;
  let frameRequest = 0;

  function draw() {
    if (!site || frameRequest) return;
    frameRequest = requestAnimationFrame(() => {
      frameRequest = 0;
      if (canvas.hidden || gl!.isContextLost()) return;
      try {
        renderer.render(scene, camera);
      } catch {
        unavailable();
        return;
      }
      rendered();
    });
  }

  function resize() {
    const { clientWidth: width, clientHeight: height } = viewport;
    if (!width || !height) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    draw();
  }

  function frame(top = false) {
    if (!site) return;
    const direction = top ? new Vector3(0, 1, 0.001) : site.lowerSide.clone();
    direction.normalize();
    const right = new Vector3().crossVectors(camera.up, direction).normalize();
    const up = new Vector3().crossVectors(direction, right);
    const slope = Math.tan(camera.fov * Math.PI / 360) * 0.82;
    const offset = new Vector3();
    let distance = 10;
    for (const point of site.framePoints) {
      offset.subVectors(point, site.center);
      const horizontal = Math.abs(offset.dot(right)) / (slope * camera.aspect);
      const vertical = Math.abs(offset.dot(up)) / slope;
      distance = Math.max(distance, offset.dot(direction) + Math.max(horizontal, vertical));
    }
    const reach = Math.max(site.size.x, site.size.z, distance, 10);
    controls.minDistance = Math.max(3, Math.min(site.size.x, site.size.z) * 0.06);
    controls.maxDistance = reach * 5;
    camera.far = reach * 12;
    camera.updateProjectionMatrix();
    controls.target.copy(site.center);
    camera.position.copy(site.center).addScaledVector(direction, distance);
    controls.update();
    draw();
  }

  function setModel(maquette: Maquette, reset: boolean) {
    const { x, y } = maquette.origin;
    const low = maquette.ground.low_m;
    const next = buildSite(maquette, viewport.clientWidth < 440 || maquette.ground.rows * maquette.ground.cols > 80_000);
    if (site) {
      scene.remove(site.group);
      site.dispose();
    }
    site = next;
    scene.add(site.group);
    resize();
    if (reset || !anchor) frame();
    else if (anchor.x !== x || anchor.y !== y || anchor.low !== low) {
      // Keep the eye and target at the same Lambert-93 locations when the origin moves.
      const shift = new Vector3(anchor.x - x, anchor.low - low, y - anchor.y);
      camera.position.add(shift);
      controls.target.add(shift);
      controls.update();
    }
    anchor = { x, y, low };
    draw();
  }

  function theme(dark: boolean) {
    background.set(dark ? "#292e2d" : "#edf1ed");
    draw();
  }

  const observer = new ResizeObserver(resize);
  observer.observe(viewport);
  controls.addEventListener("change", draw);
  canvas.addEventListener("webglcontextlost", unavailable);

  return {
    setModel, theme, frame,
    dispose() {
      if (frameRequest) cancelAnimationFrame(frameRequest);
      observer.disconnect();
      canvas.removeEventListener("webglcontextlost", unavailable);
      controls.dispose();
      site?.dispose();
      renderer.dispose();
    },
  };
}
