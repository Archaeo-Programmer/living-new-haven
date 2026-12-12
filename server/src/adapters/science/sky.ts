import { defineAdapter, ts, localDate, localOffsetMs } from '../../core/adapter.ts';
import { CENTER, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { HM, LOCALE } from '../../../../shared/units.ts';
import { fromOmm, look, sgp4, subpoint, sunlit, sunVec, type Elements, type Vec } from './_orbit.ts';
import { altaz, crossing, elongation, moon, moonEcl, planet, PLANETS, separation, sun, sunEcl, topo, T } from './_astro.ts';

export const { lat: LAT, lon: LON } = CENTER, SKY = `${CITY.name} sky`;
const R1 = (v: number) => Math.round(v * 10) / 10;
const COMPASS = ['north', 'north-northeast', 'northeast', 'east-northeast', 'east', 'east-southeast', 'southeast', 'south-southeast', 'south', 'south-southwest', 'southwest', 'west-southwest', 'west', 'west-northwest', 'northwest', 'north-northwest'];
export const dir = (az: number) => COMPASS[Math.round((az % 360) / 22.5) % 16];
export const clock = (t: number) => new Intl.DateTimeFormat(LOCALE, { timeZone: CITY.tz, ...HM }).format(t);
export const day = (t: number) => new Intl.DateTimeFormat(LOCALE, { timeZone: CITY.tz, weekday: 'short', month: 'short', day: 'numeric' }).format(t);
export const sunEl = (t: number) => look(sunVec(t), t, LAT, LON).el;

const FAMOUS: Record<number, string> = { 25544: 'International Space Station', 48274: 'Tiangong space station', 20580: 'Hubble Space Telescope' };
/** CelesTrak: fetched at most every 6 h (their limit is one download per 2 h per group); positions are propagated locally. */
let sats: { el: Elements; at: (t: number) => Vec }[] = [], satsAt = 0, passes: CityEvent[] = [], passesAt = 0;

const celestrak = defineAdapter({
  id: 'celestrak',
  intervalMs: 30e3,
  staleAfterMs: 5 * 60e3,
  async poll(ctx) {
    const now = Date.now();
    if (!sats.length || now - satsAt > 6 * 3600e3) {
      let raw = ctx.cacheGet<any[]>('gp');
      if (!raw) {
        raw = [];
        for (const g of ['stations', 'visual']) raw.push(...await ctx.json(`https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=json`, { timeoutMs: 40000 }));
        ctx.cacheSet('gp', raw, 6 * 3600e3);
      }
      const seen = new Set<number>(), list: typeof sats = [];
      for (const o of raw) {
        const el = fromOmm(o); if (seen.has(el.id) || now - el.epoch > 5 * 864e5 || 2 * Math.PI / el.n >= 225) continue; // stale elements are not worth drawing
        // of the station complex keep one object each, not every docked module
        if (/POISK|NAUKA|WENTIAN|MENGTIAN|PROGRESS|SOYUZ-MS|DRAGON|SHENZHOU|TIANZHOU|CYGNUS|HTV/.test(el.name)) continue;
        seen.add(el.id); list.push({ el, at: sgp4(el) });
      }
      if (!list.length) throw new Error('no fresh orbital elements');
      sats = list; satsAt = now; passesAt = 0;
    }
    const dark = sunEl(now) < -6, out: Entity[] = []; let litUp = 0;
    for (const { el, at } of sats) {
      const p = at(now), l = look(p, now, LAT, LON); if (!(l.el > 5)) continue;
      const s = subpoint(p, now), lit = sunlit(p, now), later = look(at(now + 5000), now + 5000, LAT, LON); if (lit && l.el > 10) litUp++;
      out.push({
        id: 'celestrak:' + el.id, kind: 'satellite', source: 'celestrak', basis: 'estimated', label: FAMOUS[el.id] ?? nice(el.name), lat: s.lat, lon: s.lon, alt: Math.round(s.alt * 1000), t: now, expires: now + 120e3,
        props: { az: R1(l.az), el: R1(l.el), rangeKm: Math.round(l.range), azRate: Math.round((((later.az - l.az + 540) % 360) - 180) * 200) / 1000, elRate: Math.round((later.el - l.el) * 200) / 1000, sunlit: lit, visible: lit && dark && l.el > 10, norad: el.id, elementsAgeH: Math.round((now - el.epoch) / 36e5), featured: !!FAMOUS[el.id] || undefined },
      });
    }
    ctx.setEntities(out);
    ctx.env('satellites', { aboveHorizon: out.length, sunlit: litUp, visibleNow: dark ? litUp : 0, tracked: sats.length }, now, 'estimated');
    if (now - passesAt > 30 * 60e3) { passes = findPasses(now); passesAt = now; }
    ctx.setEvents(passes.filter((e) => e.end! > now - 60e3));
  },
});
const nice = (s: string) => s.replace(/ R\/B.*$/, ' rocket body').replace(/ DEB$/, ' debris');

function findPasses(now: number): CityEvent[] {
  const ev: CityEvent[] = [], H = 10;
  for (const id of Object.keys(FAMOUS).map(Number)) {
    const s = sats.find((x) => x.el.id === id); if (!s) continue;
    const f = (t: number) => look(s.at(t), t, LAT, LON);
    for (let t = now - 10 * 60e3; t < now + 48 * 3600e3;) {
      if (f(t).el < H) { t += 30e3; continue; }
      const edge = (a: number, b: number) => { const up = f(b).el > H; for (let i = 0; i < 14; i++) { const m = (a + b) / 2; if (f(m).el > H === up) b = m; else a = m; } return Math.round(b / 1000) * 1000; };
      const rise = edge(t - 30e3, t); let end = t; while (f(end).el >= H) end += 15e3; const set = edge(end - 15e3, end);
      let max = { el: 0, az: 0, t: rise, range: 0 }, seenFrom = 0, seenTo = 0, best = { el: 0, az: 0, t: 0 };
      for (let x = rise; x <= set; x += 2000) {
        const q = f(x); if (q.el > max.el) max = { ...q, t: x };
        if (sunEl(x) < -6 && sunlit(s.at(x), x)) { seenFrom ||= x; seenTo = x; if (q.el > best.el) best = { el: q.el, az: q.az, t: x }; }
      }
      t = end + 60e3;
      const visible = seenTo - seenFrom >= 30e3; if (set < now || (!visible && (id !== 25544 || max.el < 45))) continue; // an unseen pass is only worth a mention when it is nearly overhead
      const a = f(rise), z = f(set), track = []; for (let i = 0; i <= 8; i++) { const x = rise + ((set - rise) * i) / 8, q = f(x); track.push([x, R1(q.az), R1(q.el)]); }
      ev.push({
        id: `celestrak:pass-${id}-${Math.round(max.t / 600e3)}`, kind: 'satellite-pass', source: 'celestrak', basis: 'estimated', severity: visible && best.el >= 40 ? 1 : 0, t: s.el.epoch, start: rise, end: set, expires: set + 10 * 60e3,
        title: visible ? `${FAMOUS[id]} visible ${clock(seenFrom)}, up to ${Math.round(best.el)}° high` : `${FAMOUS[id]} passes overhead unseen, ${clock(max.t)}`,
        detail: visible ? `Rises in the ${dir(a.az)} at ${clock(rise)}, highest (${Math.round(max.el)}°) in the ${dir(max.az)} at ${clock(max.t)}, sets in the ${dir(z.az)} at ${clock(set)}.${seenFrom > rise + 10e3 ? ' Emerges from Earth’s shadow on the way.' : ''}${seenTo < set - 10e3 ? ' Fades into Earth’s shadow before setting.' : ''}` : `Peak ${Math.round(max.el)}° in the ${dir(max.az)}. ${sunEl(max.t) > -6 ? 'The sky is too bright to see it.' : 'It is in Earth’s shadow.'}`,
        place: SKY, url: id === 25544 ? 'https://spotthestation.nasa.gov/' : undefined,
        props: { norad: id, visible, rise: { t: rise, az: R1(a.az), el: H }, max: { t: max.t, az: R1(max.az), el: R1(max.el), rangeKm: Math.round(max.range) }, set: { t: set, az: R1(z.az), el: H }, ...(visible ? { seen: { from: seenFrom, to: seenTo, bestEl: R1(best.el) } } : {}), track },
      });
    }
  }
  return ev.sort((a, b) => a.start! - b.start!);
}

// IMO working list of annual showers: solar longitude of maximum (J2000), zenithal hourly rate
const SHOWERS: [string, number, number][] = [['Quadrantids', 283.15, 80], ['Lyrids', 32.32, 18], ['Eta Aquariids', 45.5, 50], ['Southern delta Aquariids', 127.6, 25], ['Perseids', 140.0, 100], ['Orionids', 208, 20], ['Leonids', 235.27, 15], ['Geminids', 262.2, 150], ['Ursids', 270.7, 10]];
const PHASE = ['New moon', 'First quarter moon', 'Full moon', 'Last quarter moon'];
const phaseName = (e: number) => (e < 7 || e > 353 ? 'New moon' : e < 83 ? 'Waxing crescent' : e < 97 ? 'First quarter' : e < 173 ? 'Waxing gibbous' : e < 187 ? 'Full moon' : e < 263 ? 'Waning gibbous' : e < 277 ? 'Last quarter' : 'Waning crescent');

/** Next rise and set within 26 h; h0 is the standard altitude. */
function riseSet(f: (t: number) => number, now: number, h0: number) {
  let rise: number | undefined, set: number | undefined, prev = f(now) - h0;
  for (let t = now + 5 * 60e3; t < now + 26 * 3600e3 && !(rise && set); t += 5 * 60e3) {
    const cur = f(t) - h0;
    if ((prev < 0) !== (cur < 0)) { const x = Math.round((t - 5 * 60e3 + (5 * 60e3 * prev) / (prev - cur)) / 60e3) * 60e3; if (cur > 0) rise ??= x; else set ??= x; }
    prev = cur;
  }
  return { rise, set };
}
let almanac: CityEvent[] = [], almanacAt = 0;

const astronomy = defineAdapter({
  id: 'astronomy',
  intervalMs: 2 * 60e3,
  async poll(ctx) {
    const now = Date.now(), m = moon(now), el = elongation(now), am = altaz(m, now, LAT, LON), as = altaz(sun(now), now, LAT, LON), illum = (1 - Math.cos((separation(sun(now), m) * Math.PI) / 180)) / 2;
    const up = (f: (t: number) => any, t: number) => altaz(f(t), t, LAT, LON).el;
    const planets = PLANETS.map((n) => { const p = planet(n, now), a = altaz(p, now, LAT, LON); return { name: n, az: R1(a.az), el: R1(a.el), mag: R1(p.mag), elongation: Math.round(p.elong), up: a.el > 0, visible: a.el > 8 && as.el < -6 && p.elong > 12, ...riseSet((t) => up((x) => planet(n, x), t), now, -0.57) }; });
    ctx.env('sky', { moon: { phase: phaseName(el), elongation: R1(el), illumination: Math.round(illum * 100) / 100, az: R1(am.az), el: R1(am.el), distKm: Math.round(m.distKm), ...riseSet((t) => up(moon, t), now, 0.125) }, sun: { az: R1(as.az), el: R1(as.el) }, planets, accuracy: 'Moon 0.02°, planets a few arcminutes' }, now, 'estimated');
    if (now - almanacAt > 3600e3) { almanac = build(now); almanacAt = now; }
    ctx.setEvents(almanac);
  },
});

function build(now: number): CityEvent[] {
  const ev: CityEvent[] = [], midnight = now - (now % 864e5);
  const push = (key: string, t: number, title: string, detail: string, severity: 0 | 1 | 2, end = t + 3600e3, props: Record<string, unknown> = {}) => ev.push({ id: `astronomy:${key}`, kind: 'astronomy', source: 'astronomy', title, detail, place: SKY, t: midnight, start: t, end, severity, basis: 'scheduled', expires: end + 6 * 3600e3, props });
  for (let t = midnight - 864e5; t < midnight + 400 * 864e5; t += 864e5) for (let q = 0; q < 4; q++) {
    const g = (x: number) => ((elongation(x) - q * 90 + 540) % 360) - 180; const a = g(t); if (!(a <= 0 && a > -30 && g(t + 864e5) > 0)) continue;
    const x = Math.round(crossing(elongation, q * 90, t, t + 864e5) / 60e3) * 60e3, dist = moonEcl(x).distKm;
    if (x > now - 12 * 3600e3 && x < now + 12 * 864e5) push(`moon-${q}-${localDate(x)}`, x, `${PHASE[q]}, ${day(x)} at ${clock(x)}`, `${Math.round(dist / 100) * 100} km away.${q === 2 && dist < 360000 ? ' A perigee full moon: larger than usual, with higher tides.' : ''}`, q === 2 && x - now < 2 * 864e5 ? 1 : 0, x + 3600e3, { illumination: [0, 0.5, 1, 0.5][q] });
    if (q === 0) { const e = solarEclipse(x); if (e && e.end > now) push(`solar-eclipse-${localDate(x)}`, e.start, `Partial solar eclipse seen from ${CITY.name}, ${day(e.max)}`, `${Math.round(e.mag * 100)}% of the Sun’s diameter is covered at ${clock(e.max)}. Begins ${clock(e.start)}, ends ${clock(e.end)} (or at sunset). Never look without eclipse glasses.`, e.max - now < 7 * 864e5 ? 2 : 0, e.end, { magnitude: Math.round(e.mag * 100) / 100 }); }
    if (q === 2) { const e = lunarEclipse(x); if (e && e.end > now) push(`lunar-eclipse-${localDate(x)}`, e.start, `${e.mag >= 1 ? 'Total' : 'Partial'} lunar eclipse seen from ${CITY.name}, ${day(e.max)}`, `Greatest at ${clock(e.max)}, umbral magnitude ${e.mag.toFixed(2)}. Partial phase ${clock(e.start)} to ${clock(e.end)}.`, e.max - now < 7 * 864e5 ? 2 : 0, e.end, { magnitude: Math.round(e.mag * 100) / 100 }); }
  }
  for (const [name, lon, zhr] of SHOWERS) for (let t = now - 2 * 864e5; t < now + 21 * 864e5; t += 864e5) {
    const L = (x: number) => (((sunEcl(x).geo - 1.396971 * T(x)) % 360) + 360) % 360, g = (x: number) => ((L(x) - lon + 540) % 360) - 180;
    if (!(g(t) <= 0 && g(t) > -5 && g(t + 864e5) > 0)) continue;
    const x = Math.round(crossing(L, lon, t, t + 864e5) / 1800e3) * 1800e3, night = x + localOffsetMs(x), evening = x - (((night % 864e5) + 864e5) % 864e5) + (((night % 864e5) / 36e5) < 12 ? -5 : 19) * 36e5;
    if (evening + 11 * 3600e3 < now) continue;
    const ill = (1 - Math.cos((elongation(evening + 5 * 36e5) * Math.PI) / 180)) / 2;
    push('meteors-' + name.replace(/\W/g, '') + '-' + localDate(x).slice(0, 4), evening, `${name} meteor shower peaks the night of ${day(evening)}`, `Up to ${zhr} meteors an hour under a perfect sky; far fewer from the city. Moon ${Math.round(ill * 100)}% lit that night.`, evening - now < 864e5 && zhr >= 50 ? 1 : 0, evening + 10 * 3600e3, { zhr, moonlight: Math.round(ill * 100) / 100 });
  }
  return ev;
}
function solarEclipse(x: number) {
  let best = { mag: 0, t: 0 }, start = 0, end = 0;
  for (let t = x - 4 * 36e5; t < x + 4 * 36e5; t += 60e3) {
    const s = sun(t); if (altaz(s, t, LAT, LON).el < 0) continue;
    const m = topo(moon(t), t, LAT, LON), rs = Math.asin(695700 / s.distKm), rm = Math.asin(1737.4 / m.distKm), mag = (rs + rm - (separation(s, m) * Math.PI) / 180) / (2 * rs); if (mag <= 0) continue;
    start ||= t; end = t; if (mag > best.mag) best = { mag, t };
  }
  return best.mag > 0.01 ? { mag: best.mag, max: best.t, start, end } : null;
}
function lunarEclipse(x: number) {
  let best = { mag: 0, t: 0 }, start = 0, end = 0, seen = false;
  for (let t = x - 3 * 36e5; t < x + 3 * 36e5; t += 60e3) {
    const s = sun(t), m = moon(t), k = 180 / Math.PI, par = Math.asin(6378.14 / m.distKm) * k, sp = Math.asin(6378.14 / s.distKm) * k, sr = Math.asin(695700 / s.distKm) * k, mr = Math.asin(1737.4 / m.distKm) * k;
    const umbra = 1.01 * par + sp - sr, d = separation({ ra: (s.ra + 180) % 360, dec: -s.dec, distKm: 1 }, m), mag = (umbra + mr - d) / (2 * mr); if (mag <= 0) continue;
    start ||= t; end = t; if (mag > best.mag) best = { mag, t }; if (altaz(m, t, LAT, LON).el > 0) seen = true;
  }
  return best.mag > 0.01 && seen ? { mag: best.mag, max: best.t, start, end } : null;
}

const neo = defineAdapter({
  id: 'jpl-close-approaches',
  intervalMs: 6 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json('https://ssd-api.jpl.nasa.gov/cad.api?date-min=now&date-max=%2B14&dist-max=0.05&sort=date'), ix = (n: string) => d.fields.indexOf(n), LD = 0.00256955529, now = Date.now(), ev: CityEvent[] = [];
    for (const r of d.data ?? []) {
      const m = /^(\d{4})-(\w{3})-(\d\d) (\d\d):(\d\d)/.exec(r[ix('cd')]); if (!m) continue;
      const t = Date.UTC(+m[1], ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(m[2]), +m[3], +m[4], +m[5]) - 69e3, au = +r[ix('dist')], h = +r[ix('h')], lo = Math.round((1329e3 / Math.sqrt(0.25)) * 10 ** (-h / 5)), hi = Math.round((1329e3 / Math.sqrt(0.05)) * 10 ** (-h / 5));
      if ((au > LD * 1.5 && h > 22) || t < now - 3600e3) continue;
      ev.push({ id: 'jpl-close-approaches:' + r[ix('des')].replace(/\s/g, '-') + '-' + localDate(t), kind: 'astronomy', source: 'jpl-close-approaches', title: `Asteroid ${r[ix('des')]} passes ${R1(au / LD)} lunar distances away, ${day(t)}`, detail: `Roughly ${lo} to ${hi} m across (from its brightness), moving ${R1(+r[ix('v_rel')])} km/s. No danger.`, t: now - (now % 864e5), start: t, end: t + 3600e3, severity: au < LD * 0.5 ? 1 : 0, basis: 'estimated', url: 'https://cneos.jpl.nasa.gov/ca/', expires: t + 12 * 36e5, props: { lunarDistances: R1(au / LD), uncertainty: r[ix('t_sigma_f')] } });
    }
    ctx.setEvents(ev);
  },
});


// Space weather and rocket launches depend on where you stand, so a city writes its own; Boston has both.
export default [celestrak, astronomy, neo];
