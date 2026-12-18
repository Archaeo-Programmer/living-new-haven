import { defineAdapter, localDate } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

// Adapted from Boston's feed of the same name. iNaturalist and eBird are engine feeds: server/src/adapters/science/wildlife.ts
const B = CITY.bounds;

/** Volunteers' tree and plant observations, aggregated to show how far autumn or spring has come. */
const npn = defineAdapter({
  id: 'usa-npn',
  intervalMs: 12 * 3600e3,
  async poll(ctx) {
    const now = Date.now(), d = await ctx.json<any[]>(`https://services.usanpn.org/npn_portal/observations/getSummarizedData.json?start_date=${localDate(now - 21 * 864e5)}&end_date=${localDate(now)}&bottom_left_x1=${B.south}&bottom_left_y1=${B.west}&upper_right_x2=${B.north}&upper_right_y2=${B.east}&request_src=public_viewer`, { timeoutMs: 60000 });
    const by = new Map<string, number>(), site = new Map<string, { lat: number; lon: number; t: number; phases: Map<string, Set<string>> }>();
    let newest = 0;
    for (const x of d) {
      if (x.first_yes_year < 0 || !x.phenophase_description) continue;
      const t = Date.UTC(x.last_yes_year, x.last_yes_month - 1, x.last_yes_day, 17); newest = Math.max(newest, t); by.set(x.phenophase_description, (by.get(x.phenophase_description) ?? 0) + 1);
      const s = site.get(String(x.site_id)) ?? { lat: x.latitude, lon: x.longitude, t, phases: new Map() }; s.t = Math.max(s.t, t);
      const p = s.phases.get(x.phenophase_description) ?? new Set<string>(); p.add(x.common_name); s.phases.set(x.phenophase_description, p); site.set(String(x.site_id), s);
    }
    ctx.env('phenology', { since: localDate(now - 21 * 864e5), plants: new Set(d.map((x) => x.individual_id)).size, phases: Object.fromEntries([...by].sort((a, b) => b[1] - a[1]).slice(0, 12)) }, newest || now);
    const busy = [...site].filter(([, s]) => inBounds(s.lat, s.lon)).sort((a, b) => b[1].phases.size - a[1].phases.size).slice(0, 80);
    // sites can be back gardens: round to about a kilometre
    ctx.setEntities(busy.map(([id, s]): Entity => ({ id: 'usa-npn:' + id, kind: 'wildlife', source: 'usa-npn', basis: 'observed', label: 'Phenology site', lat: Math.round(s.lat * 100) / 100, lon: Math.round(s.lon * 100) / 100, t: s.t, props: { group: 'Plant', status: [...s.phases].slice(0, 3).map(([p, sp]) => `${p.replace(/ \(.*\)/, '')}: ${[...sp].slice(0, 2).join(', ')}`).join('; ').slice(0, 160), url: 'https://www.usanpn.org/data/maps' } })));
  },
});

export default npn;
