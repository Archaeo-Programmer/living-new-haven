import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js'; import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js'; import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LAYERS, addLayer, type Layer } from './layers.ts';

/**
 * Lines and dots a city may bake beside its tiles: things that have a place but are not buildings or feeds, such as an old
 * shoreline, a flood line, power lines. /city/o/meta.json lists them; each is /city/o/<id>.json, in metres east and north
 * of the city's centre: { lines: [[x, n, x, n, ...], ...], points: [x, n, ...] }. Each becomes a layer, off until asked for.
 * They are drawn over the city and show through it: most of them are under the ground or not there yet. Lines are a few
 * pixels wide whatever the distance, with a faint wider band behind, since a hairline is lost against streets and roofs.
 * One marked "ground" lies on the ground instead and buildings hide it: a bike lane seen floating in front of a house reads wrong.
 */
interface OverlayInfo { id: string; name: string; color: string; group?: Layer['group']; note?: string; /** shown from the start, where the city says so */ on?: boolean; /** lies on the ground and is hidden by what stands in front of it (a bike lane), instead of showing through the city */ ground?: boolean }

export class Overlays {
  private objs = new Map<string, THREE.Object3D | 'loading'>(); private v = ''; private ground = new Set<string>();
  constructor(private scene: THREE.Scene, private height: (x: number, z: number) => number) {}

  /** Read the list and add its layers. Quiet in a city that has none. */
  async load(): Promise<boolean> {
    try {
      const r = await fetch('/city/o/meta.json', { priority: 'low' }); if (!r.ok) return false; const m = (await r.json()) as { v: string; overlays: OverlayInfo[] }; this.v = m.v;
      for (const o of m.overlays) { if (o.ground) this.ground.add(o.id); addLayer({ id: 'o:' + o.id, name: o.name, group: o.group ?? 'Under the city', on: !!o.on, icon: 'dot', color: /^#[0-9a-f]{6}$/i.test(o.color) ? o.color : '#c9a23f', far: 99, note: o.note, overlay: o.id }); }
      return m.overlays.length > 0;
    } catch { return false; }
  }

  /** Show what is switched on, fetching each the first time. */
  sync() {
    for (const l of LAYERS) {
      if (!l.overlay) continue; const o = this.objs.get(l.overlay);
      if (o && o !== 'loading') o.visible = l.on;
      else if (!o && l.on) { this.objs.set(l.overlay, 'loading'); void this.build(l).then((g) => { if (g) { g.visible = l.on; this.objs.set(l.overlay!, g); this.scene.add(g); } else this.objs.delete(l.overlay!); }); }
    }
  }

  private async build(l: Layer): Promise<THREE.Object3D | null> {
    try {
      const r = await fetch(`/city/o/${l.overlay}.json?v=${this.v}`); if (!r.ok) return null; const d = (await r.json()) as { lines?: number[][]; points?: number[] };
      const gr = this.ground.has(l.overlay!), up = gr ? 0.6 : 2.5; const g = new THREE.Group(), col = new THREE.Color(l.color), P: number[] = [], at = (x: number, n: number, up: number) => { P.push(x, this.height(x, -n) + up, -n); };
      // long runs are cut every 40 m so they follow the ground instead of cutting through hills
      for (const s of d.lines ?? []) for (let i = 0; i + 3 < s.length; i += 2) { const k = Math.max(1, Math.ceil(Math.hypot(s[i + 2] - s[i], s[i + 3] - s[i + 1]) / 40)); for (let j = 0; j < k; j++) for (const f of [j / k, (j + 1) / k]) at(s[i] + (s[i + 2] - s[i]) * f, s[i + 1] + (s[i + 3] - s[i + 1]) * f, up); }
      if (P.length) { const geo = new LineSegmentsGeometry().setPositions(P); for (const [w, a] of gr ? [[3.2, 0.95]] : [[7, 0.22], [2.6, 0.96]]) { const m = new LineSegments2(geo, new LineMaterial({ color: col, linewidth: w, transparent: true, opacity: a, depthTest: gr, depthWrite: false })); m.renderOrder = 45; m.frustumCulled = false; g.add(m); } }
      const Q: number[] = []; for (let i = 0; i + 1 < (d.points?.length ?? 0); i += 2) { const x = d.points![i], n = d.points![i + 1]; Q.push(x, this.height(x, -n) + 3, -n); }
      if (Q.length) { const m = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(Q, 3)), new THREE.PointsMaterial({ color: col, size: 8, sizeAttenuation: false, transparent: true, opacity: 0.95, depthTest: false })); m.renderOrder = 45; m.frustumCulled = false; g.add(m); }
      return g;
    } catch { return null; }
  }
}
