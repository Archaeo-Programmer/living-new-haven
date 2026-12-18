import { csv, defineAdapter } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';
import { pb, unzip } from '../../../../server/src/adapters/transit/_gtfs.ts';

/**
 * Metro-North trains, from the MTA's GTFS-realtime feed. It needs a feed of its own because the engine's generic one
 * reads the route from each vehicle's trip, and Metro-North gives the vehicle only its train number: the route is on the
 * trip update beside it in the same entity. `props.route` is the schedule's route_id, the key tools/bake/shapes.py
 * writes for rail, so trains are drawn on their baked lines.
 */
const ID = 'transit-metro-north';
const FEED = 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/mnr%2Fgtfs-mnr';
const GTFS = 'https://rrgtfsfeeds.s3.amazonaws.com/gtfsmnr.zip';

type Msg = ReturnType<typeof pb>;
const msg = (m: Msg | undefined, n: number) => { const v = m?.get(n)?.[0]; return Buffer.isBuffer(v) ? pb(v) : undefined; };
const str = (m: Msg | undefined, n: number) => { const v = m?.get(n)?.[0]; return Buffer.isBuffer(v) ? v.toString('utf8') : undefined; };
const num = (m: Msg | undefined, n: number) => { const v = m?.get(n)?.[0]; return typeof v === 'number' ? v : undefined; };

/** Line names and colours by route_id, and where each train is going by its number (the schedule's trip_short_name). */
type Schedule = { routes: Record<string, { name: string; color?: string }>; to: Record<string, string> };
function schedule(zip: Buffer): Schedule {
  const f = unzip(zip, ['routes.txt', 'trips.txt']), out: Schedule = { routes: {}, to: {} };
  for (const r of csv(f['routes.txt'] ?? '')) out.routes[r.route_id] = { name: r.route_long_name || r.route_short_name, color: /^[0-9a-f]{6}$/i.test(r.route_color) ? '#' + r.route_color : undefined };
  for (const t of csv(f['trips.txt'] ?? '')) if (t.trip_short_name && t.trip_headsign) out.to[t.trip_short_name] = t.trip_headsign;
  return out;
}
let sched: (Schedule & { at: number }) | undefined;

export default defineAdapter({
  id: ID,
  intervalMs: 30e3,
  staleAfterMs: 5 * 60e3,
  async poll(ctx) {
    const feed = pb(await ctx.buffer(FEED, { timeoutMs: 12e3 })), now = Date.now();
    if (!sched || now - sched.at > 24 * 3600e3) {
      // a failed download keeps yesterday's names and is tried again in an hour
      const s = await ctx.buffer(GTFS, { timeoutMs: 60e3 }).then(schedule).catch(() => undefined);
      sched = s ? { ...s, at: now } : { routes: sched?.routes ?? {}, to: sched?.to ?? {}, at: now - 23 * 3600e3 };
    }
    const out: Entity[] = [];
    for (const e of feed.get(2) ?? []) {
      if (!Buffer.isBuffer(e)) continue;
      const ent = pb(e), v = msg(ent, 4), pos = msg(v, 2), lat = num(pos, 1), lon = num(pos, 2);
      if (lat == null || lon == null || (!lat && !lon) || !inBounds(lat, lon, 0.05)) continue;
      const sec = num(v, 5), t = sec ? sec * 1000 : now; if (now - t > 10 * 60e3) continue;
      const train = str(msg(v, 1), 1) ?? str(ent, 1); if (!train) continue;
      const route = str(msg(msg(ent, 3), 1), 5), r = route ? sched.routes[route] : undefined;
      out.push({
        id: `${ID}:${train}`, kind: 'commuter', source: ID, basis: 'observed', label: r ? `${r.name} Line` : 'Metro-North',
        lat, lon, t, expires: now + 3 * 60e3,
        props: { route, routeName: r?.name, agency: 'Metro-North Railroad', train, to: sched.to[train], color: r?.color },
      });
    }
    ctx.setEntities(out);
  },
});
