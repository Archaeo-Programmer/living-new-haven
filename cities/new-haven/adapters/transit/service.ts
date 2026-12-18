import { csv, defineAdapter, distM, plain, type AdapterContext } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { unzip } from '../../../../server/src/adapters/transit/_gtfs.ts';

/**
 * Railway stations and Metro-North service alerts.
 *
 * Stations come from the stops.txt of the three published rail schedules (the same files bake.json lists). Stops of
 * different railways within 300 m of each other are one station. Shore Line East publishes no schedule file, so it is
 * not named on the stations it shares.
 */
const RAILWAYS = [
  { key: 'mnr', name: 'Metro-North', color: '#EE0034', gtfs: 'https://rrgtfsfeeds.s3.amazonaws.com/gtfsmnr.zip' },
  { key: 'hl', name: 'CTrail Hartford Line', color: '#FFFFFF', gtfs: 'https://www.ctrides.com/hlgtfs.zip' },
  { key: 'amtrak', name: 'Amtrak', color: '#CAE4F1', gtfs: 'https://content.amtrak.com/content/gtfs/GTFS.zip' },
] as const; // colours are each schedule's own route_color, as the baked lines use
/** The schedules call both New Haven stations by short or shouted names; these are the names on the buildings. */
const NAMES: Record<string, string> = { 'mnr:149': 'New Haven Union Station', 'mnr:151': 'New Haven State Street' };
const title = (s: string) => (s === s.toUpperCase() ? s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s);

interface Stop { id: string; name: string; lat: number; lon: number; accessible?: boolean }
type Stops = Record<string, Stop[]>;

/** Stops inside the bounds for each railway. Kept in memory, and for a week in the cache, so the schedules are not downloaded again on each poll or restart. */
const mem: Stops = {};
async function stops(ctx: AdapterContext, only?: string): Promise<Stops> {
  const out: Stops = Object.assign(mem, ctx.cacheGet<Stops>('stops') ?? {}, { ...mem });
  let fresh = false;
  for (const r of RAILWAYS) {
    if (out[r.key] || (only && r.key !== only)) continue;
    const f = unzip(await ctx.buffer(r.gtfs, { timeoutMs: 90e3 }), ['stops.txt']);
    if (!f['stops.txt']) throw new Error(`no stops.txt in the ${r.name} schedule`);
    out[r.key] = csv(f['stops.txt']).filter((s) => (s.location_type ?? '') !== '2' && !s.parent_station)
      .map((s) => ({ id: s.stop_id, name: s.stop_name, lat: +s.stop_lat, lon: +s.stop_lon, accessible: s.wheelchair_boarding === '1' ? true : s.wheelchair_boarding === '2' ? false : undefined }))
      .filter((s) => Number.isFinite(s.lat) && Number.isFinite(s.lon) && inBounds(s.lat, s.lon));
    fresh = true;
  }
  if (fresh) ctx.cacheSet('stops', out, 7 * 86400e3);
  return out;
}

const text = (t: any): string => { const tr: any[] = t?.translation ?? []; return String((tr.find((x) => x.language === 'en') ?? tr.find((x) => !/html/.test(x.language ?? '')) ?? tr[0])?.text ?? ''); };
/** Metro-North's lines through the map: New Haven (3) and its Waterbury branch (6). */
const LINES: Record<string, string> = { '3': 'New Haven Line', '6': 'Waterbury Branch' };

export default defineAdapter([
  {
    id: 'rail-stations',
    intervalMs: 6 * 3600e3,
    async poll(ctx) {
      const by = await stops(ctx), now = Date.now();
      const st: { key: string; name: string; lat: number; lon: number; accessible?: boolean; who: number[] }[] = [];
      RAILWAYS.forEach((r, i) => {
        for (const s of by[r.key] ?? []) {
          const near = st.find((x) => distM(x.lat, x.lon, s.lat, s.lon) < 300);
          if (near) { if (!near.who.includes(i)) near.who.push(i); near.accessible ??= s.accessible; continue; }
          st.push({ key: `${r.key}:${s.id}`, name: NAMES[`${r.key}:${s.id}`] ?? title(s.name), lat: s.lat, lon: s.lon, accessible: s.accessible, who: [i] });
        }
      });
      const out: Entity[] = st.map((s) => ({
        id: 'rail-stations:' + s.key, kind: 'station', source: 'rail-stations', label: s.name, lat: s.lat, lon: s.lon, t: now, basis: 'observed',
        props: { names: s.who.map((i) => RAILWAYS[i].name), colors: s.who.map((i) => RAILWAYS[i].color), color: RAILWAYS[s.who[0]].color, modes: ['commuter'], accessible: s.accessible },
      }));
      ctx.setEntities(out);
    },
  },
  {
    id: 'mnr-alerts',
    intervalMs: 2 * 60e3,
    async poll(ctx) {
      const d = await ctx.json<any>('https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/camsys%2Fmnr-alerts.json');
      if (!Array.isArray(d?.entity)) throw new Error('unexpected Metro-North alerts response');
      const mine = (await stops(ctx, 'mnr')).mnr ?? [], union = mine.find((s) => s.id === '149'), now = Date.now(), out: CityEvent[] = [];
      for (const e of d.entity) {
        const a = e.alert; if (!a) continue;
        const ents: any[] = a.informed_entity ?? [], routes = [...new Set(ents.map((x) => String(x.route_id ?? '')).filter((r) => LINES[r]))];
        const here = ents.map((x) => mine.find((s) => s.id === String(x.stop_id ?? ''))).filter(Boolean) as Stop[];
        // a notice that names stops but none of ours is about another part of the line
        if (!routes.length && !here.length) continue;
        if (ents.some((x) => x.stop_id) && !here.length) continue;
        const periods = ((a.active_period ?? []) as any[]).map((p) => ({ start: p.start ? +p.start * 1000 : undefined, end: p.end ? +p.end * 1000 : undefined }));
        const live = periods.find((p) => (p.start ?? 0) <= now && (p.end ?? Infinity) >= now), soon = periods.find((p) => (p.start ?? 0) > now && p.start! - now < 3 * 86400e3);
        const period: { start?: number; end?: number } | undefined = live ?? soon ?? (periods.length ? undefined : {}); if (!period) continue;
        const m = a['transit_realtime.mercury_alert'] ?? {}, type = String(m.alert_type ?? ''), head = plain(text(a.header_text), 160); if (!head) continue;
        const planned = /^lmm:planned_work/.test(String(e.id)) || /Planned|Schedule|Extra Service/i.test(type);
        // a notice for the Waterbury Branch alone belongs on the branch (Derby-Shelton), not at Union Station, where it does not run
        const at = here.length === 1 ? here[0] : routes.length === 1 && routes[0] === '6' ? mine.find((x) => x.id === '167') ?? union : union;
        out.push({
          id: 'mnr-alerts:' + e.id, kind: 'transit-alert', source: 'mnr-alerts', title: head,
          detail: [type, plain(text(a.description_text), 200), text(m.human_readable_active_period)].filter(Boolean).join(' · ') || undefined,
          ...(at ? { lat: at.lat, lon: at.lon, place: NAMES['mnr:' + at.id] ?? at.name } : {}),
          t: m.updated_at ? +m.updated_at * 1000 : m.created_at ? +m.created_at * 1000 : now, start: period.start, end: period.end,
          severity: !live ? 0 : /Suspend|No Service|Cancel/i.test(type) ? 3 : /Delay/i.test(type) ? 2 : planned ? 0 : 1,
          basis: planned ? 'scheduled' : 'observed', expires: now + 10 * 60e3,
          props: { effect: type.toLowerCase() || undefined, routes: routes.map((r) => LINES[r]), color: '#EE0034', agency: 'Metro-North Railroad', stations: here.map((s) => s.name).slice(0, 12) },
        });
      }
      ctx.setEvents(out);
    },
  },
]);
