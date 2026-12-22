// Simulated street traffic near the camera: cars as real objects that follow the streets, queue behind one another and
// wait at signals and stop signs. Far from the camera the road shader still paints its moving pattern of cars; inside
// the radius set in U.uSim that pattern is switched off and these take over. The cars are representative, not observed.
import * as THREE from 'three';
import { U } from '../engine/env.ts';
import type { Engine } from '../engine/engine.ts';
import { Batch, MODELS } from './models.ts';

interface Edge { a: number; b: number; cl: number; lanes: number; one: boolean; w: number; stop: number; c: number[]; p: Float32Array; s: Float32Array; L: number }
/** jn: the junction this car has been let into, with the way it came (jin) and the way it leaves (jout); pj, pin, pout, pl: the junction
    it is still clearing after moving on to the next street; arr: when it came to a stop at a junction's line; k: drawn size, 0 out of sight */
interface Car { de: number; lane: number; s: number; v: number; next: number; col: THREE.Color; seed: number; hd: number; x: number; y: number; z: number; big: number; jn: number; jin: number; jout: number; pj: number; pin: number; pout: number; pl: number; arr: number; k: number; why: number; /** seconds it has stood still */ idle: number }

const SPEED = [26, 22, 13.5, 12.5, 11, 9];        // m/s by road class, motorway to residential
const SPACING = [44, 44, 54, 54, 176, 176];       // metres between cars in a lane when traffic is at its fullest
const CYCLE = 64, GAP = 5;                         // seconds: a signal's two directions take turns, with GAP of red for both in between
const FREE = 1, YIELD = 2, STOP = 3, ALLWAY = 4, SIGNAL = 5;   // how a street meets the junction at its end; 0 is no junction at all
const TAU = Math.PI * 2, wrap = (x: number) => ((x % TAU) + TAU) % TAU;
const PAINT = ['#dbdbd6', '#dbdbd6', '#121214', '#121214', '#575c61', '#9ea3a8', '#9ea3a8', '#801010', '#12265c', '#1a3d2b', '#99856a', '#c99214'];
const LAMP = [new THREE.Color('#ff2a1c'), new THREE.Color('#ffb21a'), new THREE.Color('#22e06a')];   // red, amber, green
const rnd = (seed: number) => { const x = Math.sin(seed * 127.1) * 43758.5453; return x - Math.floor(x); };
const put = (m: Map<number, Car[]>, k: number, c: Car) => { const l = m.get(k); if (l) l.push(c); else m.set(k, [c]); };

export class Traffic {
  group = new THREE.Group(); on = true; cars: Car[] = []; dbg = { gone: 0 };
  private E: Edge[] = []; private NX = new Float32Array(0); private NZ = new Float32Array(0); private sig = new Uint8Array(0); private axis = new Float32Array(0); private rad = new Float32Array(0); private gMain = new Float32Array(0); private gl = 27; private grp = new Int32Array(0);
  private ctl = new Uint8Array(0); private line = new Float32Array(0); private bIn = new Float32Array(0); private bOut = new Float32Array(0); private dead = new Uint8Array(0); private sa = new Float32Array(0); private sb = new Float32Array(0);
  private out: number[][] = []; private grid = new Map<number, number[]>(); private batch: Batch; private active: number[] = []; private activeLen = 0;
  private cx = 1e9; private cz = 1e9; private R = 0; private vis = 0; private fresh = true; private tick = 0;
  private M = new THREE.Matrix4(); private Q = new THREE.Quaternion(); private V = new THREE.Vector3(); private S = new THREE.Vector3(1, 1, 1); private Eu = new THREE.Euler();
  private P = { x: 0, y: 0, z: 0, dx: 0, dz: 1 }; private lights: Batch[] = []; private masts = new Map<number, number[]>();

  constructor(private en: Engine) {
    this.group.matrixAutoUpdate = false; en.scene.add(this.group);
    this.batch = new Batch(MODELS.car.geo, false, this.group, (o) => en.casters.push(o), 256);
    this.lights = [0, 1, 2].map((i) => new Batch(MODELS['signal' + i].geo, false, this.group, (o) => en.casters.push(o), 64));
    void this.load();
  }

  private async load() {
    try {
      const r = await fetch('/city/drive.json?v=' + this.en.city.version); if (!r.ok) return;
      const d = (await r.json()) as { n: number[][]; e: any[][] }, n = d.n.length, E: Edge[] = [];
      this.NX = new Float32Array(n); this.NZ = new Float32Array(n); this.sig = new Uint8Array(n); this.axis = new Float32Array(n).fill(NaN); this.rad = new Float32Array(n).fill(5); this.gMain = new Float32Array(n).fill(27); this.out = Array.from({ length: n }, () => []);
      d.n.forEach((q, i) => { this.NX[i] = q[0] / 10; this.NZ[i] = q[1] / 10; this.sig[i] = q[2]; });
      const best = new Uint8Array(n).fill(9), arms: number[][] = Array.from({ length: n }, () => []);
      d.e.forEach((q, i) => {
        const p = Float32Array.from(q[7] as number[], (v) => v / 10), m = p.length / 3, s = new Float32Array(m);
        for (let k = 1; k < m; k++) s[k] = s[k - 1] + Math.hypot(p[k * 3] - p[k * 3 - 3], p[k * 3 + 2] - p[k * 3 - 1]);
        const e: Edge = { a: q[0], b: q[1], cl: q[2], lanes: q[3], one: !!q[4], w: q[5] / 10, stop: q[6], c: (q[8] as number[] | undefined) ?? [0, 0], p, s, L: s[m - 1] }; E.push(e);
        this.out[e.a].push(i * 2); if (!e.one) this.out[e.b].push(i * 2 + 1);
        arms[e.a].push(i * 2); arms[e.b].push(i * 2 + 1);                 // each street end at a junction, as the directed street leaving it
        // a signal's two phases are told apart by direction: the line of its biggest street is one, whatever crosses it the other
        for (const [nd, k0, k1] of [[e.a, 0, 1], [e.b, m - 1, m - 2]] as const) { this.rad[nd] = Math.min(13, Math.max(this.rad[nd], e.w / 2 + 2.5)); if (e.cl < best[nd]) { best[nd] = e.cl; this.axis[nd] = Math.atan2(p[k1 * 3] - p[k0 * 3], p[k1 * 3 + 2] - p[k0 * 3 + 2]); } }
        const k = (m >> 1) * 3, key = Math.floor(p[k] / 250) * 4096 + Math.floor(p[k + 2] / 250); let c = this.grid.get(key); if (!c) this.grid.set(key, (c = [])); c.push(i);
      });
      this.E = E; const D = E.length * 2; this.ctl = new Uint8Array(D); this.line = new Float32Array(D); this.bIn = new Float32Array(D); this.bOut = new Float32Array(D); this.dead = new Uint8Array(D);
      for (let de = 0; de < D; de++) { this.bIn[de] = this.bearing(de, true); this.bOut[de] = this.bearing(de, false); const e = E[de >> 1]; this.line[de] = Math.max(e.L * 0.4, e.L - this.rad[this.endNode(de)]); }
      // Where a two-way road parts into two one-way halves, the halves start from one point on the map, though on the ground each
      // starts on its own side. Their cars are moved to the right there, easing back to the middle of the half over 30 m.
      this.sa = new Float32Array(E.length); this.sb = new Float32Array(E.length);
      for (let nd = 0; nd < n; nd++) { const A = arms[nd]; if (A.length < 3 || !A.some((o) => !E[o >> 1].one)) continue;
        for (const i of A) for (const o of A) { const ei = E[i >> 1], eo = E[o >> 1]; if (i === o || !ei.one || !eo.one || !(i & 1) || o & 1) continue;      // i: a half that ends here; o: one that starts here
          if (Math.cos(this.bOut[o] - this.bIn[i ^ 1]) < -0.8) { this.sb[i >> 1] = (ei.w - 0.5) / 2; this.sa[o >> 1] = (eo.w - 0.5) / 2; } } }
      // signals a few metres apart, as where a street crosses the two sides of a divided road, are one junction and change together
      this.grp = Int32Array.from({ length: n }, (_, i) => i); const root = (i: number): number => (this.grp[i] === i ? i : (this.grp[i] = root(this.grp[i])));
      for (const e of E) if (e.L < 45 && this.sig[e.a] === 1 && this.sig[e.b] === 1) { const a = root(e.a), b = root(e.b); if (a !== b) { if (best[a] <= best[b]) this.grp[b] = a; else this.grp[a] = b; } }
      for (let i = 0; i < n; i++) { const r = root(i); if (r !== i) this.axis[i] = this.axis[r]; }
      // Who gives way where there is no signal. Mapped stop signs are believed. Otherwise the smaller street stops for the bigger one;
      // where streets of one size meet, the one that ends at a T stops, and a crossroads of equals is an all-way stop.
      for (let nd = 0; nd < n; nd++) {
        const A = arms[nd]; if (A.length < 3) continue; const inn = (o: number) => o ^ 1, can = (o: number) => !(E[o >> 1].one && (inn(o) & 1));
        const set = (o: number, v: number) => { if (can(o)) this.ctl[inn(o)] = v; };
        if (this.sig[nd] === 1) {
          // the bigger street gets the longer green where a smaller one crosses it
          let cross = 9; for (const o of A) { let d = Math.abs(this.bOut[o] - this.axis[nd]) % Math.PI; if (d > Math.PI / 2) d = Math.PI - d; if (d >= Math.PI / 4) cross = Math.min(cross, E[o >> 1].cl); }
          if (cross < 9 && cross > best[this.grp[nd]]) this.gMain[nd] = 36;
          for (const o of A) set(o, SIGNAL); continue;
        }
        // what the city's own records say each street faces here comes first; the rest is worked out
        const rec = (o: number) => { const de = inn(o); return E[o >> 1].c[de & 1 ? 0 : 1]; };
        const infer = () => {
          const signed = (o: number) => (E[o >> 1].stop & (inn(o) & 1 ? 1 : 2)) !== 0, ins = A.filter(can);
          if (ins.some(signed)) { for (const o of A) set(o, signed(o) ? STOP : FREE); return; }
          let mc = 9; for (const o of A) mc = Math.min(mc, E[o >> 1].cl); const big = A.filter((o) => E[o >> 1].cl === mc), minor = mc <= 1 ? YIELD : STOP;
          for (const o of A) set(o, minor);
          if (big.length <= 2) { for (const o of big) set(o, FREE); return; }
          let bi = -1, bj = -1, bc = -0.7; for (let i = 0; i < big.length; i++) for (let j = i + 1; j < big.length; j++) { const c = Math.cos(this.bOut[big[i]] - this.bOut[big[j]]); if (c < bc) { bc = c; bi = i; bj = j; } }
          if (big.length === 3 && bi >= 0) { set(big[bi], FREE); set(big[bj], FREE); } else if (mc <= 1) for (const o of big) set(o, FREE); else for (const o of A) set(o, STOP);
        };
        infer(); for (const o of A) { const r = rec(o); if (r === 1) set(o, FREE); else if (r === 2 || r === 4) set(o, STOP); else if (r === 3) set(o, YIELD); }
        const ins = A.filter(can); if (ins.length > 1 && ins.every((o) => this.ctl[inn(o)] === STOP)) for (const o of ins) set(o, ALLWAY);
      }
      // the few metres of street between the two halves of one signalled junction are inside it: a car that has been let in does not
      // meet a second signal there, it only waits for whatever is still crossing
      E.forEach((e, i) => { if (e.L < 45 && this.sig[e.a] === 1 && this.sig[e.b] === 1 && root(e.a) === root(e.b)) for (const de of [i * 2, i * 2 + 1]) if (this.ctl[de] === SIGNAL) { this.ctl[de] = YIELD; this.line[de] = e.L / 2 + 2.2; } });   // and it waits in the middle of them, clear of both halves
      // where a street loses a lane the cars side by side have to take turns, so that is treated as a junction too
      for (let de = 0; de < D; de++) if (!this.ctl[de] && this.out[this.endNode(de)].some((o) => o !== (de ^ 1) && this.lanesOf(o) < this.lanesOf(de))) this.ctl[de] = FREE;
      // streets that lead only to a dead end are left empty, so that no car has to vanish at the end of one
      const exits = (de: number) => this.out[this.endNode(de)].filter((o) => o !== (de ^ 1) && !this.dead[o]).length; let more = true;
      while (more) { more = false; for (let de = 0; de < D; de++) if (!this.dead[de] && E[de >> 1].cl >= 4 && exits(de) === 0) { this.dead[de] = 1; more = true; } }
    } catch { /* no graph baked: the road shader keeps drawing its own traffic */ }
  }

  private lanesOf(de: number) { const e = this.E[de >> 1]; return e.one ? e.lanes : Math.max(1, e.lanes >> 1); }
  private endNode(de: number) { const e = this.E[de >> 1]; return de & 1 ? e.a : e.b; }

  /** Where a car is: `s` metres along directed street `de`, in lane `lane`. Fills this.P. */
  private place(de: number, s: number, lane: number) {
    const e = this.E[de >> 1], rev = de & 1, t = Math.min(e.L, Math.max(0, rev ? e.L - s : s)), S = e.s, p = e.p; let lo = 0, hi = S.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (S[m] <= t) lo = m; else hi = m; }
    const f = (t - S[lo]) / Math.max(1e-6, S[hi] - S[lo]), a = lo * 3, b = hi * 3; let dx = p[b] - p[a], dz = p[b + 2] - p[a + 2]; const l = Math.hypot(dx, dz) || 1; dx /= l; dz /= l; if (rev) { dx = -dx; dz = -dz; }
    const n = this.lanesOf(de), lw = Math.min(3.4, (e.w - 0.5) / (e.one ? n : n * 2)), ease = (d: number) => { const u = Math.min(1, d / Math.min(30, e.L * 0.6)); return 1 - u * u * (3 - 2 * u); }, off = e.one ? (lane - (n - 1) / 2) * lw + this.sa[de >> 1] * ease(t) + this.sb[de >> 1] * ease(e.L - t) : (lane + 0.5) * lw, P = this.P;
    P.x = p[a] + (p[b] - p[a]) * f - dz * off; P.z = p[a + 2] + (p[b + 2] - p[a + 2]) * f + dx * off; P.y = p[a + 1] + (p[b + 1] - p[a + 1]) * f; P.dx = dx; P.dz = dz; return P;
  }

  /** How far along the street after a junction a car is still coming out of it. */
  private clear(nd: number, de: number) { return Math.min(this.rad[nd] + 3, this.E[de >> 1].L * 0.45); }

  /** Where a car is drawn. Along its street it sits in its lane; through a junction it follows a curve from its lane at the line of the
      street it comes in on to its lane on the street it leaves by, so that it turns the corner instead of pivoting on the middle. */
  private where(c: Car) {
    let i = -1, o = -1, li = 0, lo = 0, run = 0;
    if (c.pj >= 0 && c.pin >= 0 && c.pout === c.de) { i = c.pin; o = c.de; li = c.pl; lo = c.lane; run = this.E[i >> 1].L - this.line[i] + c.s; }
    else if (c.next >= 0 && c.s > this.line[c.de]) { i = c.de; o = c.next; li = c.lane; lo = Math.min(c.lane, this.lanesOf(o) - 1); run = c.s - this.line[i]; }
    if (i < 0) return this.place(c.de, c.s, c.lane);
    const far = this.clear(this.endNode(i), o), tot = this.E[i >> 1].L - this.line[i] + far, u = Math.min(1, Math.max(0, run / Math.max(0.1, tot))), P = this.P;
    this.place(i, this.line[i], li); const x0 = P.x, y0 = P.y, z0 = P.z, ax = P.dx, az = P.dz; this.place(o, far, lo); const x1 = P.x, y1 = P.y, z1 = P.z, bx = P.dx, bz = P.dz;
    const m = Math.hypot(x1 - x0, z1 - z0) * 0.9, u2 = u * u, u3 = u2 * u, h0 = 2 * u3 - 3 * u2 + 1, h1 = u3 - 2 * u2 + u, h2 = -2 * u3 + 3 * u2, h3 = u3 - u2, g0 = 6 * u2 - 6 * u, g1 = 3 * u2 - 4 * u + 1, g3 = 3 * u2 - 2 * u;
    let dx = g0 * x0 + g1 * ax * m - g0 * x1 + g3 * bx * m, dz = g0 * z0 + g1 * az * m - g0 * z1 + g3 * bz * m; const l = Math.hypot(dx, dz); if (l > 1e-4) { dx /= l; dz /= l; } else { dx = u < 0.5 ? ax : bx; dz = u < 0.5 ? az : bz; }
    P.x = h0 * x0 + h1 * ax * m + h2 * x1 + h3 * bx * m; P.z = h0 * z0 + h1 * az * m + h2 * z1 + h3 * bz * m; P.y = y0 + (y1 - y0) * u; P.dx = dx; P.dz = dz; return P;
  }

  /** Direction of travel at the start (end = false) or the end of a directed street, as an angle. */
  private bearing(de: number, end: boolean) {
    const e = this.E[de >> 1], p = e.p, m = p.length / 3, rev = !!(de & 1), last = end !== rev, k0 = last ? m - 2 : 0, k1 = k0 + 1, sg = rev ? -1 : 1;
    return Math.atan2((p[k1 * 3] - p[k0 * 3]) * sg, (p[k1 * 3 + 2] - p[k0 * 3 + 2]) * sg);
  }

  /** Seconds since this approach's green began; it is green while that is under this.gl, which this sets. */
  private phase(node: number, de: number, t: number) {
    let d = Math.abs(this.bIn[de] - this.axis[node]) % Math.PI; if (d > Math.PI / 2) d = Math.PI - d; const main = d < Math.PI / 4, r = this.grp[node], g = this.gMain[r];
    this.gl = main ? g : CYCLE - 2 * GAP - g; return wrap(((t + rnd(r) * CYCLE - (main ? 0 : g + GAP)) / CYCLE) * TAU) / TAU * CYCLE;
  }

  /** How far a car turns going from one street to the next: positive to the left. */
  private turn(de: number, nx: number) { let d = this.bOut[nx] - this.bIn[de]; d -= Math.round(d / TAU) * TAU; return d; }

  /** Whether two ways through one junction cross or run into the same lane. Cars keep right, so each way is a line from the right side
      of the street it comes in on to the right side of the street it leaves by, and two ways clash when those lines cross. */
  private clash(i1: number, o1: number, l1: number, i2: number, o2: number, l2: number) {
    if (i1 === i2) { if (l1 === l2) return false; if (o1 !== o2) return true; const n = this.lanesOf(o1) - 1; return Math.min(l1, n) === Math.min(l2, n); }
    if (o1 === o2) return true;
    const a = this.bIn[i1] + Math.PI + 0.12, span = wrap(this.bOut[o1] - 0.12 - a);
    return (wrap(this.bIn[i2] + Math.PI + 0.12 - a) < span) !== (wrap(this.bOut[o2] - 0.12 - a) < span);
  }

  private pickNext(de: number, seed: number) {
    const nd = this.endNode(de), b0 = this.bIn[de], opts = this.out[nd]; let tot = 0; const w: number[] = [];
    for (const o of opts) { if ((o ^ 1) === de || this.dead[o]) { w.push(0); continue; } const turn = Math.cos(this.bOut[o] - b0), k = (0.06 + Math.max(0, turn) ** 2 * (6 - this.E[o >> 1].cl) * 0.4) * (this.ctl[de] === SIGNAL && this.turn(de, o) > 0.6 ? 0.35 : 1); w.push(turn < -0.6 ? 0 : k); tot += w[w.length - 1]; }
    if (tot <= 0) { const any = opts.filter((o) => (o ^ 1) !== de); return any.length ? any[Math.floor(rnd(seed) * any.length)] : -2; } let r = rnd(seed) * tot; for (let i = 0; i < opts.length; i++) { r -= w[i]; if (r <= 0 && w[i] > 0) return opts[i]; } return -2;
  }

  /** Streets within reach of the camera's focus, as directed streets, when the focus has moved. */
  private reach(fx: number, fz: number, R: number, vis: number) {
    const jump = Math.hypot(fx - this.cx, fz - this.cz); if (jump < 60 && Math.abs(R - this.R) < 40) return; if (jump > this.R) this.fresh = true;
    this.cx = fx; this.cz = fz; this.R = R; this.vis = vis; this.active = []; this.activeLen = 0; const c = Math.ceil(R / 250) + 1, gx = Math.floor(fx / 250), gz = Math.floor(fz / 250);
    for (let i = -c; i <= c; i++) for (let j = -c; j <= c; j++) for (const k of this.grid.get((gx + i) * 4096 + gz + j) ?? []) {
      const e = this.E[k], m = (e.p.length / 3 >> 1) * 3; if (Math.hypot(e.p[m] - fx, e.p[m + 2] - fz) > R) continue;
      if (!this.dead[k * 2]) this.active.push(k * 2); if (!e.one && !this.dead[k * 2 + 1]) this.active.push(k * 2 + 1);
    }
    for (const de of this.active) this.activeLen += this.E[de >> 1].L * this.lanesOf(de) / SPACING[this.E[de >> 1].cl];
  }

  update(dt: number, nowMs: number) {
    const rig = this.en.rig, f = rig.focus, dist = rig.pose.dist, sim = U.uSim.value as THREE.Vector4, want = this.on && this.E.length > 0 && U.uTrafficOn.value > 0.5 && dist < 2600;
    if (!want) { if (this.cars.length) { this.cars = []; this.fresh = true; this.cx = 1e9; } sim.w = 0; this.batch.flush(); for (const b of this.lights) b.flush(); return; }
    // Cars are drawn out to `vis` and kept running in a ring beyond it, so that they come and go only where they cannot be seen.
    const R0 = Math.min(1500, Math.max(450, dist * 1.6)); this.reach(f.x, f.z, R0 + Math.max(250, R0 * 0.3), R0); sim.set(this.cx, this.cz, this.vis, 1);
    dt = Math.min(dt, 0.1); const t = nowMs / 1000, cars = this.cars, lanes = new Map<number, Car[]>(), occ = new Map<number, Car[]>(), wait = new Map<number, Car[]>();
    for (const c of cars) { put(lanes, c.de * 8 + c.lane, c); if (c.jn >= 0) put(occ, c.jn, c); if (c.pj >= 0 && c.pj !== c.jn) put(occ, c.pj, c); if (c.arr > 0 && c.jn < 0) put(wait, this.endNode(c.de), c); }
    for (const l of lanes.values()) l.sort((a, b) => a.s - b.s);
    // where every car was a moment ago, by 8 m square: streets that run together before they join put cars of different streets in one place
    const near = new Map<number, Car[]>(); for (const c of cars) put(near, Math.floor(c.x / 8) * 65536 + Math.floor(c.z / 8), c);
    // each car: how much clear road it has, then speed up or slow down to suit
    for (const [k, l] of lanes) {
      const de = k >> 3, lane = k & 7, e = this.E[de >> 1], nd = this.endNode(de), ctl = this.ctl[de], line = this.line[de];
      for (let i = l.length - 1; i >= 0; i--) {
        const c = l[i], lead = i < l.length - 1 ? l[i + 1] : null; let gap = lead ? lead.s - c.s - 5.4 : 1e9, lv = lead ? lead.v : 0, v0 = SPEED[e.cl] * (0.9 + 0.2 * rnd(c.seed + 3));
        if (c.next === -1) c.next = this.pickNext(de, c.seed + t);
        const nx = c.next, tl = nx >= 0 ? Math.min(lane, this.lanesOf(nx) - 1) : 0, q = nx >= 0 ? lanes.get(nx * 8 + tl) : undefined;
        // held up short of the line, or with no room left beyond it: give the junction back
        if (c.jn === nd && ctl !== 0 && c.s < line && (c.idle > 4 || (line - c.s > 14 ? c.v < 2 || (lead !== null && lead.s <= line + 1) : c.v < 0.5 && !!q && q[0].v < 1 && q[0].s < this.clear(nd, nx) + 6.5))) c.jn = -1;
        let go = ctl === 0 || c.jn === nd || nx < 0;
        if (!go && nx >= 0) {
          const d = line - c.s, left = this.turn(de, nx) > 0.6;
          if (d < -1.5) go = true;                                              // already out in the junction: clear it
          else if (lead && lead.s <= line + 1) c.why = 6;
          else {
            if (c.v < 0.3 && d < 7 && !c.arr) { c.arr = t; put(wait, nd, c); }
            // a car with the right of way claims the junction from well back; one that must give way only once it is at the line
            let ok = true, far = c.v * 4.5 + 10;
            if (ctl === SIGNAL) { const ph = this.phase(nd, de, t); ok = ph < this.gl ? d < 5 || ph + d / Math.max(c.v, 4) < this.gl + 1.5 : c.arr > 0 && left && ph < this.gl + 3.5; }
            else if (ctl >= STOP) ok = c.arr > 0;
            if (ctl === YIELD || ctl >= STOP && ctl !== SIGNAL || left) far = 14;
            c.why = !ok ? 1 : d > far ? 5 : 0;
            if (ok && d <= far) {
              go = true;
              // (a car that has stood six seconds in the junction or just beyond it is driven round, or everything locks up)
              for (const o of occ.get(nd) ?? []) if (o !== c && !(o.idle > 6 && nx !== (o.jn === nd ? o.jout : o.pout)) && (o.jn === nd ? this.clash(de, nx, lane, o.jin, o.jout, o.lane) : this.clash(de, nx, lane, o.pin, o.pout, o.pl))) { go = false; c.why = 2; break; }
              // at an all-way stop, whoever stopped first goes first; a car that has sat for ten seconds is taken to be blocked and is passed over
              if (go && ctl === ALLWAY) for (const o of wait.get(nd) ?? []) if (o !== c && o.de !== de && o.next >= 0 && t - o.arr < 10 && (o.arr < c.arr || (o.arr === c.arr && o.seed < c.seed)) && this.clash(de, nx, lane, o.de, o.next, o.lane)) { go = false; c.why = 3; break; }
              // streets of equal standing that run together take turns: a car still on its way does not take the junction from one that has been waiting at it
              if (go && ctl !== SIGNAL) for (const o of wait.get(nd) ?? []) if (o !== c && o.de !== de && o.next >= 0 && this.ctl[o.de] <= ctl && (c.arr === 0 || o.arr < c.arr) && t - o.arr > 1.5 && t - o.arr < 30 && this.clash(de, nx, lane, o.de, o.next, o.lane)) { go = false; c.why = 3; break; }
              // nor drive onto a few metres of street that end at a red signal: the car would be left standing across this junction
              if (go && this.ctl[nx] === SIGNAL && this.line[nx] < this.clear(nd, nx) + 7 && !(this.phase(this.endNode(nx), nx, t) < this.gl - 2)) { go = false; c.why = 7; }
              if (go && q && q[0].v < 4 && q[0].s < this.clear(nd, nx) + 6.5) { go = false; c.why = 4; }               // no room on the far side: do not block the junction
            }
          }
          if (go) { c.jn = nd; c.jin = de; c.jout = nx; c.arr = 0; put(occ, nd, c); }
        }
        if (!go) { const g = line - c.s - 2.2; if (g < gap) { gap = g; lv = 0; } }
        else if (!lead) { if (q) { gap = e.L - c.s + q[0].s - 5.4; lv = q[0].v; } else if (nx < 0 && this.out[nd].length > 0 && !e.one) gap = e.L - c.s - 2; }
        if (nx >= 0 && e.L - c.s < 18 && Math.cos(this.bOut[nx] - this.bIn[de]) < 0.8) v0 = Math.min(v0, 5.5);   // slow for a turn
        // whatever is physically just ahead and going the same way counts as the car in front, whichever street it is on
        // (after eight seconds standing only a car that is itself waiting at a line still counts, so that nothing locks up)
        { const sx = Math.sin(c.hd), cz = -Math.cos(c.hd), gx = Math.floor(c.x / 8), gz = Math.floor(c.z / 8);
          for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const o of near.get((gx + i) * 65536 + gz + j) ?? []) {
            if (o === c || (o.de === c.de && o.lane === c.lane) || (c.idle >= 8 && o.why !== 1 && !o.arr)) continue; const dx = o.x - c.x, dz = o.z - c.z, al = dx * sx + dz * cz; if (al <= 0.4 || al > 10 || Math.abs(dx * cz - dz * sx) > 1.6 || Math.cos(c.hd - o.hd) < 0.5) continue;
            if (-(dx * Math.sin(o.hd) - dz * Math.cos(o.hd)) > 0.4 && o.seed > c.seed) continue;                 // each sees the other ahead: one of them goes
            if (al - 5.4 < gap) { gap = Math.max(0, al - 5.4); lv = o.v; }
          } }
        // keep a gap that grows with speed and with how fast the car ahead is being caught; and never close the last of it, whatever the speed
        const want = 1.6 + Math.max(0, c.v * 1.15 + c.v * (c.v - lv) / 5.8), a = gap < 0.3 ? -8 : 2.4 * (1 - (c.v / v0) ** 4 - (want / Math.max(gap, 0.3)) ** 2);
        c.v = Math.min(v0 * 1.1, Math.max(0, c.v + Math.max(a, -8) * dt)); if (gap < 1e8) c.v = Math.min(c.v, Math.max(0, gap - 0.4) / dt); c.s += c.v * dt; c.idle = c.v < 0.3 ? c.idle + dt : 0;
      }
    }
    // move on to the next street, leave where a road runs off the map or out of reach, and place every car
    let n = 0;
    for (const c of cars) {
      let e = this.E[c.de >> 1];
      if (c.next < 0 && !e.one && c.s > e.L - 4 && c.v < 0.5 && !lanes.get((c.de ^ 1) * 8)?.some((o) => o.s < 9)) { c.de ^= 1; c.s = 0; c.next = -1; c.jn = -1; c.arr = 0; }          // nowhere to go on: turn round
      else if (c.s >= e.L) {
        if (c.next < 0) { if (c.k > 0.05) this.dbg.gone++; continue; }
        const tl = Math.min(c.lane, this.lanesOf(c.next) - 1), ahead = lanes.get(c.next * 8 + tl);
        if (ahead?.some((o) => o !== c && o.s < c.s - e.L + 5.2)) { c.s = e.L - 0.01; c.v = 0; }   // the street ahead is full to its very start: wait here, never on top of a car
        else {
          c.pj = this.endNode(c.de); c.pin = c.de; c.pout = c.next; c.pl = c.lane; c.jn = -1; c.arr = 0;
          c.s -= e.L; c.de = c.next; c.next = -1; e = this.E[c.de >> 1]; c.lane = Math.min(c.lane, this.lanesOf(c.de) - 1); c.s = Math.min(c.s, e.L - 0.01); put(lanes, c.de * 8 + c.lane, c);
        }
      }
      if (c.pj >= 0 && c.s > this.clear(c.pj, c.de)) c.pj = -1;
      const P = this.where(c), far = Math.hypot(P.x - this.cx, P.z - this.cz); if (far > this.R + 60) continue;
      let hd = Math.atan2(P.dx, -P.dz), d = hd - c.hd; d -= Math.round(d / TAU) * TAU; c.hd = Math.abs(d) > 2 ? hd : c.hd + d * Math.min(1, dt * 12);
      c.x = P.x; c.z = P.z; c.y = P.y;
      cars[n++] = c; const g = Math.min(1, Math.max(0, (this.vis - far) / 90)); c.k = g * g * (3 - 2 * g); if (c.k < 0.02) continue;
      this.Eu.set(0, -c.hd, 0); this.Q.setFromEuler(this.Eu); this.V.set(c.x, c.y, c.z); this.S.set(c.k, c.k, c.big * c.k); this.M.compose(this.V, this.Q, this.S); this.batch.add(this.M, c.col, c.seed, 0);
    }
    cars.length = n; this.batch.flush();
    // the signals themselves: for every street that meets one, a mast on the far side of the junction, where American signals hang,
    // showing what the cars on that street are obeying
    for (const de of this.active) {
      if (this.ctl[de] !== SIGNAL) continue; let m = this.masts.get(de);
      if (!m) { const P = this.place(de, this.line[de] + 1.5, this.lanesOf(de)); const e = this.E[de >> 1], side = e.one ? -0.5 : 0, lw = Math.min(3.4, (e.w - 0.5) / (e.one ? this.lanesOf(de) : this.lanesOf(de) * 2)); const fw = e.L - this.line[de] - 1.5 + this.rad[this.endNode(de)] + 1.5, fx = P.x + P.dx * fw, fz = P.z + P.dz * fw; m = [fx + P.dz * lw * side + -P.dz * 0.9, this.en.city.height(fx, fz), fz - P.dx * lw * side + P.dx * 0.9, Math.atan2(P.dx, -P.dz)]; this.masts.set(de, m); }
      const far = Math.hypot(m[0] - this.cx, m[2] - this.cz); if (far > this.vis) continue;
      const ph = this.phase(this.endNode(de), de, t), st = ph < this.gl - 3 ? 2 : ph < this.gl ? 1 : 0;
      this.Eu.set(0, -m[3], 0); this.Q.setFromEuler(this.Eu); this.V.set(m[0], m[1], m[2]); this.S.set(1, 1, 1); this.M.compose(this.V, this.Q, this.S); this.lights[st].add(this.M, LAMP[st], de, 0);
    }
    for (const b of this.lights) b.flush();
    // keep the streets as full as the hour calls for: cars are added and taken away only beyond the drawn radius
    if ((this.tick += dt) > 0.25 || this.fresh) {
      this.tick = 0; const target = Math.min(6000, this.activeLen * Math.max(0.08, U.uTraffic.value)); let tries = this.fresh ? 30000 : Math.min(3000, 40 + (target - cars.length) * 4);
      while (cars.length < target && tries-- > 0 && this.active.length) {
        const de = this.active[Math.floor(Math.random() * this.active.length)], e = this.E[de >> 1]; if (Math.random() > Math.min(1, e.L / 120) * (44 / SPACING[e.cl])) continue;
        const s = Math.random() * Math.max(0, this.line[de] - 8), lane = Math.floor(Math.random() * this.lanesOf(de)), P = this.place(de, s, lane); if (!this.fresh && Math.hypot(P.x - this.cx, P.z - this.cz) < this.vis + 5) continue;
        const l = lanes.get(de * 8 + lane); if (l?.some((o) => Math.abs(o.s - s) < 16)) continue;
        const seed = Math.random() * 1000, c: Car = { de, lane, s, v: SPEED[e.cl] * 0.5, next: -1, col: new THREE.Color(PAINT[Math.floor(rnd(seed) * PAINT.length)]), seed, hd: Math.atan2(P.dx, -P.dz), x: P.x, y: P.y, z: P.z, big: rnd(seed + 9) > 0.93 ? 1.3 : 1, jn: -1, jin: -1, jout: -1, pj: -1, pin: -1, pout: -1, pl: 0, arr: 0, k: 0, why: 0, idle: 0 };
        cars.push(c); put(lanes, de * 8 + lane, c);
      }
      for (let i = Math.min(8, cars.length - Math.ceil(target * 1.2 + 10)); i > 0; i--) { const j = Math.floor(Math.random() * cars.length); if (cars[j].k < 0.02) cars.splice(j, 1); }
      this.fresh = false;
    }
  }
}
