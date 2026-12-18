import { defineAdapter, ts, FT } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';

// Coastal weather stations on Long Island Sound, stream and reservoir gauges, and flood categories. Adapted from Boston's
// feeds of the same names; the harbor tide itself is ../water/tide.ts.
const r = (v: number, n = 2) => Math.round(v * 10 ** n) / 10 ** n;
const B = CITY.bounds, BBOX = `${B.west},${B.south},${B.east},${B.north}`;

/** Long Island Sound, from Kings Point to Montauk and New London. */
const SEA_BOX = { south: 40.75, north: 41.45, west: -73.85, east: -71.85 };
const mm = (v: string | undefined) => (v === undefined || v === 'MM' ? undefined : +v);

const ndbc = defineAdapter({
  id: 'ndbc',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const parse = (txt: string) => { const L = txt.split('\n'), h = L[0].replace('#', '').trim().split(/\s+/); return L.slice(2).filter(Boolean).map((l) => Object.fromEntries(l.trim().split(/\s+/).map((v, i) => [h[i], v]))); };
    const when = (o: any) => Date.UTC(+(o.YY ?? o.YYYY), +o.MM - 1, +o.DD, +o.hh, +o.mm);
    // no wave buoy on the Sound was reporting when this was written (44039 is gone), so there is no open-water sea state here
    const all = await ctx.text('https://www.ndbc.noaa.gov/data/latest_obs/latest_obs.txt');
    let names = ctx.cacheGet<Record<string, string>>('names');
    if (!names) {
      names = {};
      const x = await ctx.text('https://www.ndbc.noaa.gov/activestations.xml');
      for (const m of x.matchAll(/<station id="(\w+)"[^>]*?name="([^"]*)"/g)) names[m[1].toUpperCase()] = m[2].replace(/&amp;/g, '&').replace(/&apos;|&#39;/g, '’');
      ctx.cacheSet('names', names, 7 * 864e5);
    }
    const out: Entity[] = [];
    for (const o of parse(all) as any[]) {
      const lat = +o.LAT, lon = +o.LON, t = when(o);
      if (lat < SEA_BOX.south || lat > SEA_BOX.north || lon < SEA_BOX.west || lon > SEA_BOX.east || Date.now() - t > 4 * 3600e3) continue;
      const rd = readings([['Waves', mm(o.WVHT), 'm'], ['Wave period', mm(o.DPD), 's'], ['Wave direction', mm(o.MWD), '°'], ['Wind', mm(o.WSPD), 'm/s'], ['Gust', mm(o.GST), 'm/s'], ['Wind from', mm(o.WDIR), '°'], ['Air', mm(o.ATMP), '°C'], ['Water', mm(o.WTMP), '°C'], ['Pressure', mm(o.PRES), 'hPa']]);
      if (!rd.length || /^NWHC3$/i.test(o.STN)) continue; // that one is the harbor gauge, drawn by tide-new-haven
      out.push({ id: 'ndbc:' + o.STN, kind: 'buoy', source: 'ndbc', basis: 'observed', label: (names![o.STN.toUpperCase()] ?? 'NDBC ' + o.STN).replace(/^\d{7} - /, '').replace(/\b([A-Z]{3,})\b/g, (w: string) => (/^(NOS|NDBC)$/.test(w) ? w : w[0] + w.slice(1).toLowerCase())), lat, lon, t, props: { readings: rd, status: 'Station ' + o.STN, url: `https://www.ndbc.noaa.gov/station_page.php?station=${o.STN}` } });
    }
    ctx.setEntities(out);
  },
});

const PARAM: Record<string, [string, string, (v: number) => number]> = {
  '00060': ['Flow', 'm³/s', (v) => v * 0.0283168], '00065': ['Gauge height', 'm', (v) => v * FT], '00062': ['Reservoir elevation', 'm', (v) => v * FT],
  '62623': ['Estuary elevation', 'm', (v) => v * FT], '63160': ['Elevation', 'm NAVD88', (v) => v * FT], '00010': ['Water', '°C', (v) => v], '00020': ['Air', '°C', (v) => v],
  '00095': ['Conductance', 'µS/cm', (v) => v], '00300': ['Dissolved oxygen', 'mg/L', (v) => v], '00400': ['pH', '', (v) => v], '63680': ['Turbidity', 'FNU', (v) => v],
  '00045': ['Rain', 'mm', (v) => v * 25.4], '72019': ['Depth to groundwater', 'm', (v) => v * FT], '00035': ['Wind', 'm/s', (v) => v * 0.44704], '00036': ['Wind from', '°', (v) => v],
};
const title = (s: string) => s.toLowerCase().replace(/(^|[\s,(/-])([a-z])/g, (_, a, b) => a + b.toUpperCase()).replace(/\b(At|Near|Nr|In|Of|On|To|The|Below|Above)\b/g, (w) => (w === 'Nr' ? 'near' : w.toLowerCase())).replace(/,?\s+(Ct|CT|Conn\.?)$/, '').replace(/\bR\b/, 'River').replace(/\bBk\b|\bBrk\b/, 'Brook').replace(/\bRes\.?(?=[,\s]|$)/, 'Reservoir').replace(/,(?=\S)/g, ', ');

const usgs = defineAdapter({
  id: 'usgs-water',
  intervalMs: 15 * 60e3,
  optional: ['USGS_API_KEY'],
  async poll(ctx) {
    const B = 'https://api.waterdata.usgs.gov/ogcapi/v0/collections', bbox = 'bbox=' + BBOX, key = ctx.secret('USGS_API_KEY'), headers: Record<string, string> = key ? { 'x-api-key': key } : {};
    const d = await ctx.json(`${B}/latest-continuous/items?f=json&${bbox}&limit=2000`, { headers, timeoutMs: 45000 });
    let names = ctx.cacheGet<Record<string, [string, string]>>('names');
    if (!names) {
      names = {};
      for (let off = 0; off < 10000; off += 5000) {
        const m = await ctx.json(`${B}/monitoring-locations/items?f=json&${bbox}&limit=5000&offset=${off}&properties=monitoring_location_name,site_type&skipGeometry=true`, { headers, timeoutMs: 60000 });
        for (const f of m.features) names[f.id] = [f.properties.monitoring_location_name, f.properties.site_type];
        if (m.features.length < 5000) break;
      }
      ctx.cacheSet('names', names, 30 * 864e5);
    }
    const by = new Map<string, { lat: number; lon: number; t: number; r: [string, number, string][] }>();
    for (const f of d.features) {
      const p = f.properties, def = PARAM[p.parameter_code], t = ts(p.time), v = p.value == null || p.value === '' ? NaN : +p.value;
      if (!def || !t || Date.now() - t > 12 * 3600e3 || !Number.isFinite(v) || v < -9000 || !f.geometry) continue;
      const e: { lat: number; lon: number; t: number; r: [string, number, string][] } = by.get(p.monitoring_location_id) ?? { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], t: 0, r: [] };
      if (!e.r.some((x) => x[0] === def[0])) e.r.push([def[0], def[2](v), def[1]]);
      e.t = Math.max(e.t, t); by.set(p.monitoring_location_id, e);
    }
    const out: Entity[] = [];
    for (const [id, e] of by) {
      const n = names[id]; if (!inBounds(e.lat, e.lon)) continue;
      out.push({ id: 'usgs-water:' + id, kind: 'gauge', source: 'usgs-water', basis: 'observed', label: n ? title(n[0]) : 'USGS ' + id.replace('USGS-', ''), lat: e.lat, lon: e.lon, t: e.t, props: { readings: readings(e.r), status: n?.[1], url: `https://waterdata.usgs.gov/monitoring-location/${id}/` } });
    }
    if (!out.length) throw new Error('no current USGS readings in bounds');
    ctx.setEntities(out);
  },
});

const FLOOD: Record<string, 1 | 2 | 3> = { action: 1, minor: 2, moderate: 3, major: 3 };
const nwps = defineAdapter({
  id: 'nwps',
  intervalMs: 20 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(`https://api.water.noaa.gov/nwps/v1/gauges?bbox.xmin=${B.west}&bbox.ymin=${B.south}&bbox.xmax=${B.east}&bbox.ymax=${B.north}&srid=EPSG_4326`, { timeoutMs: 40000 });
    const gauges: object[] = [], ev: CityEvent[] = []; let newest = 0;
    for (const g of d.gauges ?? []) {
      const o = g.status?.observed, f = g.status?.forecast, t = ts(o?.validTime); if (!o || !t || o.primary === -999 || Date.now() - t > 6 * 3600e3) continue;
      const u = o.primaryUnit === 'ft', m = (x: number) => (u ? x * FT : x), fc = f && f.primary !== -999 && ts(f.validTime)! > Date.now() ? f : null;
      const name = g.name.replace(/ \(IN MLLW\)/, '');
      gauges.push({ id: g.lid, name, lat: g.latitude, lon: g.longitude, stageM: r(m(o.primary)), category: String(o.floodCategory).replace(/_/g, ' '), forecastPeakM: fc ? r(m(fc.primary)) : undefined, t }); newest = Math.max(newest, t);
      const sev = FLOOD[o.floodCategory], fsev = fc ? FLOOD[fc.floodCategory] : undefined;
      if (sev || fsev) ev.push({
        id: 'nwps:flood-' + g.lid, kind: 'flood', source: 'nwps', title: `${name}: ${sev ? `at ${o.floodCategory} stage` : `forecast to reach ${fc.floodCategory} stage`}`, lat: g.latitude, lon: g.longitude, t,
        start: sev ? t : ts(fc.validTime), severity: (sev ?? fsev)!, basis: sev ? 'observed' : 'estimated', url: `https://water.noaa.gov/gauges/${g.lid}`, props: { stage: o.primary + ' ' + o.primaryUnit },
      });
    }
    if (!gauges.length) throw new Error('no current NWPS gauges');
    // the gauges themselves are drawn by usgs-water and tide-new-haven; this adds the flood categories
    ctx.env('rivers', JSON.parse(JSON.stringify({ gauges })), newest); ctx.setEvents(ev);
  },
});

export default [ndbc, usgs, nwps];
