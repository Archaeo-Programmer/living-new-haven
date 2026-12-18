import { defineAdapter, ts, localDate } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';
import { clock, day, sunEl } from '../../../../server/src/adapters/science/sky.ts';

// What the sky means from New Haven in particular. Satellites, the Moon and planets, and asteroids are engine feeds.

const spaceWeather = defineAdapter({
  id: 'space-weather',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const S = 'https://services.swpc.noaa.gov';
    const [k, o, f, w, b, sc] = await Promise.allSettled([ctx.json(`${S}/products/noaa-planetary-k-index-forecast.json`), ctx.json(`${S}/json/ovation_aurora_latest.json`), ctx.json(`${S}/json/goes/primary/xray-flares-latest.json`), ctx.json(`${S}/products/summary/solar-wind-speed.json`), ctx.json(`${S}/products/summary/solar-wind-mag-field.json`), ctx.json(`${S}/products/noaa-scales.json`)]);
    if (k.status === 'rejected') throw k.reason;
    const g = <X,>(r: PromiseSettledResult<X>) => (r.status === 'fulfilled' ? r.value : undefined), now = Date.now();
    const rows = (k.value as any[]).map((r) => (Array.isArray(r) ? { time_tag: r[0], kp: +r[1], observed: r[2] } : r)).filter((r) => Number.isFinite(+r.kp)).map((r) => ({ t: Date.parse(String(r.time_tag).replace(' ', 'T') + 'Z'), kp: +r.kp, kind: r.observed }));
    const obs = rows.filter((r) => r.kind !== 'predicted' && r.t <= now).at(-1), next = rows.filter((r) => r.t > now - 3 * 36e5 && r.t < now + 36 * 36e5 && r.kind === 'predicted'), peak = next.reduce((m, r) => (r.kp > m.kp ? r : m), next[0] ?? obs!);
    let overhead: number | undefined, north: number | undefined; const ov = g(o) as any;
    if (ov?.coordinates) { overhead = 0; north = 0; for (const [lon, lat, p] of ov.coordinates) { if (lon < 286 || lon > 288) continue; if (lat === 41) overhead = Math.max(overhead, p); else if (lat > 41 && lat <= 47) north = Math.max(north, p); } }
    const flare = (g(f) as any)?.[0], wind = (g(w) as any)?.[0] ?? g(w), mag = (g(b) as any)?.[0] ?? g(b), scales = (g(sc) as any)?.['0'];
    ctx.env('aurora', JSON.parse(JSON.stringify({ kp: obs?.kp, kpPeakNext36h: peak?.kp, kpPeakAt: peak?.t, probabilityOverhead: overhead, probabilityNorthHorizon: north, solarWindKmS: wind?.proton_speed ?? (wind?.WindSpeed ? +wind.WindSpeed : undefined), bzNt: mag?.bz_gsm ?? (mag?.Bz ? +mag.Bz : undefined), xrayClass: flare?.current_class, lastFlare: flare ? { class: flare.max_class, t: ts(flare.max_time) } : undefined, scales: scales ? { R: +scales.R.Scale, S: +scales.S.Scale, G: +scales.G.Scale } : undefined })), obs?.t ?? now);
    const ev: CityEvent[] = [];
    if (peak && peak.kp >= 6) ev.push({ id: 'space-weather:aurora-' + localDate(peak.t), kind: 'astronomy', source: 'space-weather', title: `Aurora possible: Kp ${Math.round(peak.kp)} forecast ${day(peak.t)} near ${clock(peak.t)}`, detail: 'NOAA forecasts a geomagnetic storm strong enough that aurora may reach the northern horizon from New England. Needs clear, dark sky.', t: now, start: peak.t, end: peak.t + 3 * 36e5, severity: peak.kp >= 7.5 ? 2 : 1, basis: 'estimated', url: 'https://www.swpc.noaa.gov/products/aurora-30-minute-forecast', expires: peak.t + 6 * 36e5, props: { kp: peak.kp } });
    if ((north ?? 0) >= 30 && sunEl(now) < -8) ev.push({ id: 'space-weather:oval-' + localDate(now), kind: 'astronomy', source: 'space-weather', title: 'The auroral oval is within sight of New England', detail: `NOAA’s model puts the chance of aurora at ${north}% just north of New Haven.`, t: ts(ov['Observation Time']) ?? now, severity: 2, basis: 'estimated', expires: now + 3600e3, props: { north, overhead } });
    const ft = ts(flare?.max_time), big = /^(X|M[5-9])/.test(flare?.max_class ?? '');
    if (big && ft && now - ft < 24 * 36e5) ev.push({ id: 'space-weather:flare-' + ft, kind: 'astronomy', source: 'space-weather', title: `Solar flare, class ${flare.max_class}`, detail: 'Peak X-ray flux measured by NOAA GOES.', t: ft, start: ts(flare.begin_time), end: ts(flare.end_time), severity: flare.max_class[0] === 'X' ? 1 : 0, basis: 'observed', expires: ft + 24 * 36e5, props: { class: flare.max_class } });
    ctx.setEvents(ev);
  },
});

/** Only launches someone in New Haven could plausibly see: Wallops, and the Cape when it climbs the coast. */
const launches = defineAdapter({
  id: 'launch-library',
  intervalMs: 2 * 3600e3, // free tier: 15 requests an hour
  async poll(ctx) {
    const d = await ctx.json('https://ll.thespacedevs.com/2.3.0/launches/upcoming/?limit=30&mode=normal', { timeoutMs: 40000 }), now = Date.now(), ev: CityEvent[] = [];
    for (const l of d.results ?? []) {
      const loc = String(l.pad?.location?.name ?? ''), net = ts(l.net), precise = /Second|Minute|Hour/.test(l.net_precision?.name ?? ''); if (!net || net < now - 2 * 36e5 || net > now + 14 * 864e5 || !precise) continue;
      const wallops = /Wallops/.test(loc), cape = /Cape Canaveral|Kennedy/.test(loc); if (!wallops && !cape) continue;
      const night = sunEl(net + 5 * 60e3), name = String(l.name).replace(/\s*\|\s*/, ': ');
      ev.push({
        id: 'launch-library:' + l.id, kind: 'launch', source: 'launch-library', title: `${name} from ${wallops ? 'Wallops Island' : 'Cape Canaveral'}, ${day(net)} ${clock(net)}`,
        detail: wallops ? 'Wallops launches climb out over the Atlantic and can be seen low in the south from New Haven in a dark, clear sky.' : `Seen from New Haven only when the rocket flies up the coast${night < -4 && night > -20 ? '; the twilight timing would favour it' : ''}. Orbit: ${l.mission?.orbit?.name ?? 'not published'}.`,
        t: ts(l.last_updated) ?? now, start: ts(l.window_start) ?? net, end: Math.max(ts(l.window_end) ?? 0, net + 15 * 60e3), severity: wallops && night < 0 && net - now < 2 * 864e5 ? 1 : 0, basis: 'scheduled', url: 'https://thespacedevs.com/', expires: net + 3 * 36e5,
        props: { status: l.status?.abbrev, net, sunElevation: Math.round(night), orbit: l.mission?.orbit?.abbrev },
      });
    }
    ctx.setEvents(ev);
  },
});


export default [spaceWeather, launches];
