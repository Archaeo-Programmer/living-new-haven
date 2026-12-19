import { defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

const DAY = 86400e3, HOUR = 3600e3;
/** ~100 m */
const blur = (x: number) => Math.round(x * 1000) / 1000;
const Q = 'https://gis.cti.uconn.edu/arcgis/rest/services/Crash_Dashboards/ConnecticutCrash/FeatureServer/0/query';

const DIRS: Record<string, string> = { N: 'northbound', S: 'southbound', E: 'eastbound', W: 'westbound' };
/** "510 SAWMILL RD " → "Sawmill Rd" (a house number is never published); the repository's "95-N" → "I-95 northbound". */
export const road = (s: unknown) => {
  const t = plain(String(s ?? ''), 60), m = /^(?:I-|US-|RT-|CT-|SR-)?(\d{1,3})-([NSEW])$/i.exec(t);
  if (m) { const n = +m[1]; return `${[95, 91, 84, 691, 395, 291].includes(n) ? 'I-' + n : [1, 5, 6, 7, 44].includes(n) ? 'US ' + n : n >= 400 ? 'State road ' + n : 'Route ' + n} ${DIRS[m[2].toUpperCase()]}`; }
  if (/^I-\d+$/i.test(t)) return t.toUpperCase();
  return t.replace(/^\d+[A-Z]?(?:[\s/&-]+\d+[A-Z]?)*\s+/, '').toLowerCase().replace(/(^|[\s(/-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
};
/** Who was involved, from the first harmful event. How badly anyone was hurt is never published. */
export const mode = (first: unknown) => /pedestrian/i.test(String(first)) ? 'Crash involving a pedestrian' : /pedalcycl|bicycl|cyclist/i.test(String(first)) ? 'Crash involving a cyclist' : 'Vehicle crash';

export interface Row { CrashID: number; CrashDate: number; CrashTownName?: string; NameOfRoadway?: string; NameOfIntersectingRoadway?: string; FirstHarmfulEvent?: string }
export function event(a: Row, g: { x: number; y: number } | undefined, now = Date.now()): CityEvent | null {
  if (!g || !Number.isFinite(a.CrashDate)) return null;
  const la = blur(g.y), lo = blur(g.x); if (!inBounds(la, lo)) return null;
  const r1 = road(a.NameOfRoadway), r2 = road(a.NameOfIntersectingRoadway), where = r1 && r2 ? `${r1} & ${r2}` : r1 || r2, town = plain(a.CrashTownName ?? '', 30), hour = Math.floor(a.CrashDate / HOUR) * HOUR;
  return { id: `ct-crash-records:${a.CrashID}`, kind: 'crash', source: 'ct-crash-records', basis: 'historical', title: `${mode(a.FirstHarmfulEvent)}${where ? ', ' + where : ''}`, lat: la, lon: lo,
    place: [where, town].filter(Boolean).join(', ') || undefined, t: hour, start: hour, severity: 0, url: 'https://www.ctcrash.uconn.edu/', expires: now + 2 * DAY, props: { location: 'approximate' } };
}

/** Police crash reports from the Connecticut Crash Data Repository: the ten days up to the newest report inside the map. Reports reach the repository days to weeks after the crash. */
export default defineAdapter({
  id: 'ct-crash-records',
  intervalMs: 24 * HOUR,
  async poll(ctx) {
    const b = CITY.bounds, since = new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10);
    const q = new URLSearchParams({ where: `CrashDate >= DATE '${since}'`, geometry: `${b.west},${b.south},${b.east},${b.north}`, geometryType: 'esriGeometryEnvelope', inSR: '4326', spatialRel: 'esriSpatialRelIntersects',
      outFields: 'CrashID,CrashDate,CrashTownName,NameOfRoadway,NameOfIntersectingRoadway,FirstHarmfulEvent', outSR: '4326', orderByFields: 'CrashDate DESC', resultRecordCount: '1500', f: 'json' });
    const d = await ctx.json<{ features?: { attributes: Row; geometry?: { x: number; y: number } }[]; error?: { message?: string } }>(`${Q}?${q}`, { timeoutMs: 60000 });
    if (!Array.isArray(d?.features)) throw new Error('crash records: ' + (d?.error?.message ?? 'unexpected response'));
    const last = d.features.reduce((m, f) => Math.max(m, f.attributes.CrashDate || 0), 0); if (!last) throw new Error('no recent crash records');
    const out: CityEvent[] = [];
    for (const f of d.features) { if (f.attributes.CrashDate < last - 10 * DAY) continue; const e = event(f.attributes, f.geometry); if (e) out.push(e); }
    ctx.setEvents(out.slice(0, 250));
  },
});
