import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';

/**
 * The tide in New Haven Harbor, from NOAA's gauge there (station 8465705). The scene's water rises and falls with
 * `levelMsl`. Modelled on Seattle's tide feed.
 */
const STATION = 8465705, AT = { lat: 41.2833, lon: -72.9083 };
const URL = `https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=water_level&station=${STATION}&range=2&datum=MSL&units=metric&time_zone=gmt&format=json&application=open-data-client`;

export default defineAdapter({
  id: 'tide-new-haven',
  intervalMs: 6 * 60e3,
  staleAfterMs: 45 * 60e3,
  async poll(ctx) {
    const d = await ctx.json<{ data?: { t: string; v: string }[] }>(URL);
    const rows = (d.data ?? []).map((r) => ({ t: Date.parse(r.t.replace(' ', 'T') + ':00Z'), v: parseFloat(r.v) })).filter((r) => Number.isFinite(r.t) && Number.isFinite(r.v));
    const last = rows.at(-1); if (!last) throw new Error('no water level');
    // against the reading about half an hour earlier, so a ripple is not called a turn of the tide
    const before = [...rows].reverse().find((r) => last.t - r.t >= 30 * 60e3), rate = before ? (last.v - before.v) / ((last.t - before.t) / 3600e3) : 0;
    const trend = Math.abs(rate) < 0.05 ? 'slack' : rate > 0 ? 'rising' : 'falling';
    ctx.env('tide', { levelMsl: +last.v.toFixed(2), trend, rateMPerH: +rate.toFixed(2), datum: 'MSL', station: `NOAA ${STATION} New Haven` }, last.t);
    ctx.setEntities([{
      id: `tide-new-haven:${STATION}`, kind: 'gauge', source: 'tide-new-haven', basis: 'observed', label: 'New Haven tide gauge', ...AT, t: last.t,
      props: { readings: readings([['Water level', last.v, 'm above mean sea level'], ['Change', rate, 'm an hour']]), status: trend, url: `https://tidesandcurrents.noaa.gov/stationhome.html?id=${STATION}` },
    }]);
  },
});
