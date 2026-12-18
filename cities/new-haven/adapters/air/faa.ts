import { defineAdapter, plain, ts, xmlAll, xmlText, distM } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';
import { AIRPORT } from '../../../../server/src/adapters/air/_runways.ts';
const HVN = AIRPORT!, AT = { lat: HVN.lat, lon: HVN.lon };
// Tweed has no recorded tower broadcast online, so there is no runway-in-use feed here.

const cap = (s: string) => s.replace(/^[A-Z]+:/, (m) => ({ 'WX:': 'weather: ', 'VOL:': 'volume: ', 'TM Initiatives:': 'traffic management: ' } as Record<string, string>)[m] ?? m.toLowerCase() + ' ').trim().toLowerCase();
const mins = (s: string) => (+(/(\d+) hour/.exec(s)?.[1] ?? 0)) * 60 + +(/(\d+) minute/.exec(s)?.[1] ?? 0);

/** FAA National Airspace System status XML → delay events for one airport. */
export function nasEvents(xml: string, arpt: string, place: string, at: { lat: number; lon: number }): CityEvent[] {
  const t = ts(xmlText(xml, 'Update_Time')) ?? Date.now(), out: CityEvent[] = [];
  const add = (key: string, title: string, detail: string, severity: CityEvent['severity'], props: Record<string, unknown> = {}) => out.push({
    id: `faa-nas:${arpt}:${key}`, kind: 'flight-delay', source: 'faa-nas', title, detail, ...at, place, t, severity, basis: 'observed',
    url: 'https://nasstatus.faa.gov/', expires: Date.now() + 15 * 60e3, props,
  });
  const mine = (tag: string) => xmlAll(xml, tag).filter((x) => xmlText(x.inner, 'ARPT') === arpt).map((x) => x.inner);
  for (const x of mine('Ground_Delay')) {
    const avg = xmlText(x, 'Avg'), max = xmlText(x, 'Max'), why = cap(xmlText(x, 'Reason'));
    add('gdp', `${place}: ground delay program, averaging ${avg}`, `Arrivals are being held at their origin because of ${why}. Longest delays ${max}.`, mins(avg) >= 60 ? 3 : 2, { minutes: mins(avg), reason: why });
  }
  for (const x of mine('Program')) {
    const why = cap(xmlText(x, 'Reason')), end = xmlText(x, 'End_Time');
    add('stop', `${place}: ground stop`, `Flights to ${place} are held on the ground because of ${why}${end ? `, until ${end}` : ''}.`, 3, { reason: why, until: end || undefined });
  }
  for (const x of mine('Delay')) {
    const ad = xmlAll(x, 'Arrival_Departure')[0]; if (!ad) continue;
    const type = (ad.attrs.Type ?? 'traffic').toLowerCase(), lo = xmlText(ad.inner, 'Min'), hi = xmlText(ad.inner, 'Max'), trend = xmlText(ad.inner, 'Trend').toLowerCase(), why = cap(xmlText(x, 'Reason'));
    add(type, `${place}: ${type} delays of ${lo} to ${hi}`, `Because of ${why}.${trend ? ` Trend: ${trend}.` : ''}`, mins(hi) >= 60 ? 2 : 1, { minutes: mins(hi), reason: why, trend });
  }
  for (const x of mine('Airport')) {
    const why = xmlText(x, 'Reason'); if (/CLSD TO\b/.test(why)) continue; // restrictions on some operators, not a closure
    add('closed', `${place} is closed`, plain(why, 200), 3, { until: xmlText(x, 'Reopen') || undefined });
  }
  return out;
}

export default defineAdapter([
  {
    id: 'faa-nas',
    intervalMs: 60e3,
    async poll(ctx) {
      const xml = await ctx.text('https://nasstatus.faa.gov/api/airport-status-information');
      if (!/<AIRPORT_STATUS_INFORMATION>/.test(xml)) throw new Error('unexpected NAS status response');
      const ev = nasEvents(xml, 'HVN', 'Tweed Airport', AT);
      ctx.setEvents(ev);
      // the same site lists the programs FAA planners consider possible later today
      const plan = await ctx.json<any>('https://nasstatus.faa.gov/api/operations-plan').catch(() => undefined);
      const possible = ((plan?.terminalPlanned ?? []) as { event: string }[]).map((p) => plain(p.event).toLowerCase()).filter((e) => /\bhvn\b/.test(e));
      ctx.env('tweed', { airport: 'HVN', delays: ev.map((e) => e.title), possible }, ts(xmlText(xml, 'Update_Time')), 'observed');
    },
  },
  {
    id: 'faa-tfr',
    intervalMs: 10 * 60e3,
    async poll(ctx) {
      const list = await ctx.json<any[]>('https://tfr.faa.gov/tfrapi/getTfrList');
      if (!Array.isArray(list)) throw new Error('unexpected TFR list');
      const near = list.filter((x) => x.state === 'CT' || ((x.facility === 'ZBW' || x.facility === 'ZNY') && /,\s*(CT|NY|RI|MA)\b/.test(x.description ?? '')));
      let shapes: any[] = [];
      if (near.length) shapes = (await ctx.json<any>('https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&maxFeatures=300&outputFormat=application/json&srsname=EPSG:4326')).features ?? [];
      const out: CityEvent[] = [];
      for (const x of near) {
        const f = shapes.find((s) => String(s.properties?.NOTAM_KEY ?? '').startsWith(x.notam_id + '-')), ring: [number, number][] | undefined = f?.geometry?.type === 'Polygon' ? f.geometry.coordinates[0] : f?.geometry?.coordinates?.[0]?.[0];
        const poly = ring?.map(([lon, lat]) => [+lat.toFixed(4), +lon.toFixed(4)] as [number, number]);
        const c = poly && { lat: poly.reduce((s, p) => s + p[0], 0) / poly.length, lon: poly.reduce((s, p) => s + p[1], 0) / poly.length };
        if (c && distM(c.lat, c.lon, HVN.lat, HVN.lon) > 110e3) continue;
        const a = String(x.mod_abs_time ?? ''), t = a.length === 12 ? Date.UTC(+a.slice(0, 4), +a.slice(4, 6) - 1, +a.slice(6, 8), +a.slice(8, 10), +a.slice(10, 12)) : Date.now();
        out.push({
          id: 'faa-tfr:' + x.notam_id, kind: 'other', source: 'faa-tfr', title: `Temporary flight restriction: ${plain(x.description, 120)}`, detail: `FAA NOTAM ${x.notam_id}, ${String(x.type).toLowerCase()}`,
          ...c, place: plain(x.description).split(',')[0], t, severity: x.type === 'VIP' ? 2 : 1, basis: 'scheduled', url: `https://tfr.faa.gov/tfr3/?page=detail_${x.notam_id.replace('/', '_')}`, props: { type: x.type, polygon: poly },
        });
      }
      ctx.setEvents(out);
    },
  },
  {
    id: 'pireps',
    intervalMs: 5 * 60e3,
    async poll(ctx) {
      // 204 (no body) is a valid "nothing reported"
      const s = await ctx.text('https://aviationweather.gov/api/data/pirep?id=KHVN&distance=60&age=2&format=json');
      const list = s.trim() ? (JSON.parse(s) as any[]) : [], seen = new Map<string, CityEvent>();
      const INT: Record<string, string> = { LGT: 'light', MOD: 'moderate', SEV: 'severe', EXTM: 'extreme', 'LGT-MOD': 'light to moderate', 'MOD-SEV': 'moderate to severe' };
      for (const p of list) {
        if (p.lat == null || p.lon == null) continue;
        const raw = String(p.rawOb ?? '').replace(/^.*?(?=[A-Z0-9]{3,4} U?UA )/, ''), what: string[] = [];
        for (const i of [1, 2]) {
          const tb = INT[p['tbInt' + i]], ic = INT[p['icgInt' + i]];
          if (tb) what.push(`${tb} ${p['tbType' + i] === 'LLWS' ? 'low-level wind shear' : p['tbType' + i] === 'CHOP' ? 'chop' : 'turbulence'}`);
          if (ic) what.push(`${ic} ${String(p['icgType' + i] || '').toLowerCase()} icing`.replace('  ', ' '));
        }
        if (/LLWS/.test(raw)) what.unshift('low-level wind shear');
        const uniq = [...new Set(what)]; if (!uniq.length) continue;
        const t = p.obsTime * 1000, sev = /severe|extreme/.test(uniq.join()) ? 2 : /LLWS|wind shear/.test(uniq.join()) || p.pirepType === 'Urgent PIREP' ? 1 : 0;
        const key = `${p.obsTime}:${raw.replace(/\W+/g, '').slice(0, 40)}`, fl = p.fltLvl ? ` at ${(p.fltLvl * 100).toLocaleString('en-US')} ft` : '';
        seen.set(key, {
          id: 'pireps:' + key, kind: 'weather-alert', source: 'pireps', title: `Pilot report: ${uniq.join(', ')}${fl}`, detail: `From ${p.acType || 'an aircraft'}. ${raw}`.slice(0, 260),
          lat: p.lat, lon: p.lon, t, start: t, end: t + 90 * 60e3, severity: sev as 0 | 1 | 2, basis: 'observed', expires: t + 2 * 3600e3, url: 'https://aviationweather.gov/', props: { altFt: p.fltLvl ? p.fltLvl * 100 : undefined, type: p.acType || undefined },
        });
      }
      ctx.setEvents([...seen.values()]);
    },
  },
]);
