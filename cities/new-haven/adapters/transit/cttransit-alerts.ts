import { csv, defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent } from '../../../../shared/model.ts';
import { pb, unzip } from '../../../../server/src/adapters/transit/_gtfs.ts';

/**
 * CTtransit service alerts (GTFS-realtime Alerts), kept to the routes that run in and around New Haven.
 * Written from the GTFS-realtime specification: the feed was empty every time it was checked in
 * December 2026, so this has not yet been seen decoding a real alert.
 */
const FEED = 'https://cttprdtmgtfs.ctttrpcloud.com/TMGTFSRealTimeWebService/Alert/Alerts.pb';
const GTFS = 'https://www.cttransit.com/sites/default/files/gtfs/googlect_transit.zip';
/** New Haven division routes are numbered in the 200s; 950 is the Hartford express and USS the Union Station shuttle. */
const LOCAL = /^(2\d\d|950|USS)$/;
const GREEN = { lat: 41.3081, lon: -72.9263, name: 'New Haven Green' };
const EFFECT: Record<number, string> = { 1: 'no service', 2: 'reduced service', 3: 'significant delays', 4: 'detour', 5: 'additional service', 6: 'modified service', 9: 'stop moved', 11: 'accessibility issue' };

type M = ReturnType<typeof pb>;
const subs = (m: M | undefined, n: number): M[] => (m?.get(n) ?? []).filter((v): v is Buffer => Buffer.isBuffer(v)).map((b) => pb(b));
const str = (m: M | undefined, n: number) => { const v = m?.get(n)?.[0]; return Buffer.isBuffer(v) ? v.toString('utf8') : undefined; };
const num = (m: M | undefined, n: number) => { const v = m?.get(n)?.[0]; return typeof v === 'number' ? v : undefined; };
/** A TranslatedString: the English text, or whichever comes first. */
const text = (m: M | undefined, n: number) => { const tr = subs(subs(m, n)[0], 1); return str(tr.find((x) => (str(x, 2) ?? 'en').startsWith('en')) ?? tr[0], 1); };

interface Ref { routes: Record<string, { short: string; color?: string }>; stops: Record<string, { name: string; lat: number; lon: number }> }
let mem: Ref | undefined;
/** Route numbers and stop positions from the schedule file; fetched only when there is an alert to place. */
async function ref(ctx: any): Promise<Ref> {
  if (mem) return mem;
  const kept = ctx.cacheGet('ref') as Ref | undefined; if (kept) return mem = kept;
  const f = unzip(await ctx.buffer(GTFS, { timeoutMs: 90e3 }), ['routes.txt', 'stops.txt']), out: Ref = { routes: {}, stops: {} };
  for (const r of csv(f['routes.txt'] ?? '')) out.routes[r.route_id] = { short: r.route_short_name || r.route_long_name, color: /^[0-9a-f]{6}$/i.test(r.route_color) ? '#' + r.route_color : undefined };
  for (const s of csv(f['stops.txt'] ?? '')) { const lat = +s.stop_lat, lon = +s.stop_lon; if (inBounds(lat, lon)) out.stops[s.stop_id] = { name: s.stop_name, lat, lon }; }
  ctx.cacheSet('ref', out, 7 * 86400e3);
  return mem = out;
}

export default defineAdapter({
  id: 'cttransit-alerts',
  intervalMs: 3 * 60e3,
  async poll(ctx) {
    const feed = pb(await ctx.buffer(FEED)), now = Date.now(), out: CityEvent[] = [];
    const ents = subs(feed, 2).map((e) => ({ id: str(e, 1) ?? '', a: subs(e, 5)[0] })).filter((e) => e.a);
    if (!ents.length) return ctx.setEvents([]);
    const g = await ref(ctx);
    for (const { id, a } of ents) {
      const periods = subs(a, 1).map((p) => ({ start: (num(p, 1) ?? 0) * 1000, end: (num(p, 2) ?? 0) * 1000 }));
      const cur = periods.find((p) => (!p.start || p.start <= now + 3 * 86400e3) && (!p.end || p.end > now));
      if (periods.length && !cur) continue;
      const informed = subs(a, 5), routeIds = [...new Set(informed.map((x) => str(x, 2)).filter((x): x is string => !!x))];
      const routes = [...new Set(routeIds.map((r) => g.routes[r]?.short ?? r))], local = routes.filter((r) => LOCAL.test(r));
      const stops = informed.map((x) => g.stops[str(x, 5) ?? '']).filter(Boolean);
      if (routes.length && !local.length && !stops.length) continue; // another division's routes
      if (!routes.length && informed.some((x) => str(x, 5)) && !stops.length) continue; // stops outside the map
      const head = plain(text(a, 10) ?? '', 110), body = plain(text(a, 11) ?? '', 380), effect = EFFECT[num(a, 7) ?? 0];
      if (!head && !body) continue;
      const at = stops[0], color = routeIds.map((r) => g.routes[r]).find((r) => r && LOCAL.test(r.short))?.color;
      out.push({
        id: 'cttransit-alerts:' + id, kind: 'transit-alert', source: 'cttransit-alerts', basis: cur?.start && cur.start > now ? 'scheduled' : 'observed',
        title: head || body.slice(0, 110), detail: [effect && effect.charAt(0).toUpperCase() + effect.slice(1), head ? body : ''].filter(Boolean).join(' · ') || undefined,
        lat: at?.lat ?? GREEN.lat, lon: at?.lon ?? GREEN.lon, place: at?.name ?? GREEN.name,
        t: cur?.start || now, start: cur?.start || undefined, end: cur?.end || undefined, severity: num(a, 7) === 1 ? 1 : 0,
        url: str(subs(subs(a, 8)[0], 1)[0], 1) ?? 'https://www.cttransit.com/service-alerts', expires: now + 15 * 60e3,
        props: { effect, routes: local.length ? local : routes.length ? routes : undefined, color, agency: 'CTtransit', stations: stops.length ? [...new Set(stops.map((s) => s.name))].slice(0, 6) : undefined },
      });
    }
    ctx.setEvents(out);
  },
});
