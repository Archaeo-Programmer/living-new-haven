// Adapted from Boston's feed (cities/boston/adapters/roads/ev.ts).
import { localTime, defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';
const HOUR = 3600e3, DAY = 24 * HOUR;

/** Public EV charging sites (U.S. DOE Alternative Fuels Data Center): all fast chargers plus the larger Level 2 sites. Locations, not live occupancy. */
const afdc = defineAdapter({
  id: 'afdc-ev',
  intervalMs: 6 * HOUR,
  optional: ['NREL_API_KEY'],
  async poll(ctx) {
    const kept = ctx.cacheGet<Entity[]>('list'); if (kept) return ctx.setEntities(kept); // DEMO_KEY allows only a few dozen requests a day
    const d = await ctx.json('https://developer.nlr.gov/api/alt-fuel-stations/v1/nearest.json?fuel_type=ELEC&status=E&access=public&latitude=41.3083&longitude=-72.9279&radius=16&limit=all', { headers: { 'x-api-key': ctx.secret('NREL_API_KEY') ?? 'DEMO_KEY' }, timeoutMs: 60e3 });
    const list: { e: Entity; w: number }[] = [];
    for (const s of d.fuel_stations ?? []) {
      const dc = s.ev_dc_fast_num ?? 0, l2 = s.ev_level2_evse_num ?? 0; if (!inBounds(s.latitude, s.longitude) || !dc && l2 < 4) continue;
      const kw = Math.max(0, ...(s.ev_charging_units ?? []).flatMap((u: any) => Object.values(u.connectors ?? {}).map((c: any) => c?.power_kw ?? 0)));
      list.push({ w: dc * 10 + l2, e: { id: 'afdc-ev:' + s.id, kind: 'ev', source: 'afdc-ev', basis: 'observed', label: plain(s.station_name, 60).replace(/^([A-Z0-9 /&'.-]+)$/, (x) => x.toLowerCase().replace(/(^|[\s/&-])([a-z])/g, (_, a, b) => a + b.toUpperCase())), lat: s.latitude, lon: s.longitude, t: ts(s.date_last_confirmed ? localTime(s.date_last_confirmed + ' 00:00') : undefined) ?? ts(s.updated_at) ?? Date.now(), props: { network: s.ev_network === 'Non-Networked' ? undefined : s.ev_network, fast: dc || undefined, level2: l2 || undefined, kW: kw || undefined, plugs: (s.ev_connector_types ?? []).join(', ').replace('J1772COMBO', 'CCS').replace('TESLA', 'NACS') || undefined, hours: plain(s.access_days_time, 60) || undefined } } });
    }
    if (!list.length) throw new Error('no stations returned');
    const out = list.sort((a, b) => b.w - a.w).slice(0, 700).map((x) => x.e);
    ctx.cacheSet('list', out, DAY); ctx.setEntities(out);
  },
});

export default afdc;
