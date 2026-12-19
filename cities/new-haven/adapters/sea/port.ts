// Adapted from Boston's feed (cities/boston/adapters/sea/port.ts).
import { localDate, localTime, defineAdapter } from '../../../../server/src/core/adapter.ts';
import type { Entity } from '../../../../shared/model.ts';

/** IMF PortWatch: satellite-AIS port calls per day for the Port of New Haven (port809). Published weekly, about a week behind. */
const PW = 'https://services9.arcgis.com/weJ1QsnbMYJlCHdG/arcgis/rest/services/Daily_Ports_Data/FeatureServer/0/query?f=json&where=';
export default defineAdapter({
  id: 'portwatch-new-haven',
  intervalMs: 3600e3, // data changes weekly; the query is slow and fails now and then, so retry hourly but fetch at most twice a day
  async poll(ctx) {
    const kept = ctx.cacheGet<Entity[]>('port'); if (kept) return ctx.setEntities(kept);
    const from = localDate(Date.now() - 45 * 864e5); // the layer rejects ORDER BY, so sort here
    const d = await ctx.json(`${PW}portid%3D%27port809%27+AND+date%3E%3D%27${from}%27&outFields=date,portcalls,portcalls_container,portcalls_tanker,portcalls_dry_bulk,portcalls_general_cargo,portcalls_roro`, { timeoutMs: 70e3 });
    const rows = (d.features ?? []).map((f: any) => f.attributes).sort((a: any, b: any) => String(a.date).localeCompare(String(b.date))).slice(-7);
    const last = rows.at(-1); if (!last) throw new Error('PortWatch: ' + (d.error?.message ?? 'no rows'));
    const t = localTime(last.date + ' 12:00')!; if (Date.now() - t > 40 * 864e5) throw new Error('PortWatch tail is stale: ' + last.date);
    const sum = (k: string) => rows.reduce((a: number, r: any) => a + (r[k] ?? 0), 0), n = sum('portcalls');
    const list: Entity[] = [{
      id: 'portwatch-new-haven:port809', kind: 'place', source: 'portwatch-new-haven', basis: 'historical', label: 'Port of New Haven', lat: 41.2892, lon: -72.9045, t,
      props: {
        status: `${n} cargo ship call${n === 1 ? '' : 's'} in the week to ${last.date}`, url: 'https://portwatch.imf.org/pages/583d158755a04ef0933fa070f66e6d42',
        readings: [['Tankers', 'portcalls_tanker'], ['Bulk carriers', 'portcalls_dry_bulk'], ['General cargo', 'portcalls_general_cargo'], ['Container ships', 'portcalls_container'], ['Vehicle carriers', 'portcalls_roro']].map(([name, k]) => ({ name, value: sum(k), unit: 'calls/week' })),
      },
    }];
    ctx.setEntities(list); ctx.cacheSet('port', list, 12 * 3600e3);
  },
});
