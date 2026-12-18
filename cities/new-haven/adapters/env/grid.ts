import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';

const FUEL: Record<string, string> = { NG: 'Natural gas', NUC: 'Nuclear', WAT: 'Hydro', WND: 'Wind', SUN: 'Solar', OIL: 'Oil', COL: 'Coal', OTH: 'Other', BAT: 'Batteries' };
const eia = (path: string, p: [string, string][], key: string) => `https://api.eia.gov/v2/${path}/data/?` + new URLSearchParams([['api_key', key], ...p]);

/** Hourly New England generation mix (EIA-930, about half a day behind). Yields to ISO-NE's own feed when configured. */
const mix = defineAdapter({
  id: 'eia-grid',
  intervalMs: 60 * 60e3,
  optional: ['EIA_API_KEY'],
  async poll(ctx) {
    const cur = ctx.getEnv('grid'); if (cur?.source === 'isone-grid' && Date.now() - cur.t < 3 * 3600e3) return;
    const key = ctx.secret('EIA_API_KEY') ?? 'DEMO_KEY', sort: [string, string][] = [['data[0]', 'value'], ['sort[0][column]', 'period'], ['sort[0][direction]', 'desc']];
    const start = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 13);
    const f = await ctx.json(eia('electricity/rto/fuel-type-data', [['frequency', 'hourly'], ['facets[respondent][]', 'ISNE'], ['start', start], ...sort, ['length', '24']], key), { timeoutMs: 100000 });
    const rows = f.response?.data ?? []; if (!rows.length) throw new Error('EIA returned no rows');
    const period = rows[0].period, t = Date.parse(period + ':00:00Z'), now = rows.filter((r: any) => r.period === period);
    const fuels = Object.fromEntries(now.filter((r: any) => r.value != null).map((r: any) => [FUEL[r.fueltype] ?? r['type-name'], +r.value])), total = Object.values(fuels).reduce((a: number, b: any) => a + Math.max(0, b), 0) as number;
    const clean = ['Hydro', 'Wind', 'Solar', 'Nuclear'].reduce((a, k) => a + Math.max(0, (fuels[k] as number) ?? 0), 0);
    ctx.env('grid', { region: 'New England', fuelsMw: fuels, generationMw: total, carbonFreeShare: total ? Math.round((clean / total) * 100) / 100 : undefined, sources: ['EIA-930 hourly grid monitor'] }, t);
  },
});

const isone = defineAdapter({
  id: 'isone-grid',
  intervalMs: 5 * 60e3,
  requires: ['ISONE_USER', 'ISONE_PASSWORD'],
  async poll(ctx) {
    const headers = { accept: 'application/json', authorization: 'Basic ' + Buffer.from(`${ctx.secret('ISONE_USER')}:${ctx.secret('ISONE_PASSWORD')}`).toString('base64') }, B = 'https://webservices.iso-ne.com/api/v1.1';
    const [g, l] = await Promise.all([ctx.json(`${B}/genfuelmix/current`, { headers }), ctx.json(`${B}/fiveminutesystemload/current`, { headers }).catch(() => null)]);
    const rows = [g.GenFuelMixes?.GenFuelMix].flat().filter(Boolean); if (!rows.length) throw new Error('ISO-NE returned no fuel mix');
    const fuels = Object.fromEntries(rows.map((r: any) => [r.FuelCategory, +r.GenMw])), total = Object.values(fuels).reduce((a: number, b: any) => a + Math.max(0, b), 0) as number, load = [l?.FiveMinSystemLoads?.FiveMinSystemLoad ?? l?.FiveMinSystemLoad].flat()[0];
    const clean = ['Hydro', 'Wind', 'Solar', 'Nuclear'].reduce((a, k) => a + Math.max(0, (fuels[k] as number) ?? 0), 0);
    ctx.env('grid', JSON.parse(JSON.stringify({ region: 'New England', fuelsMw: fuels, generationMw: total, loadMw: load?.LoadMw, carbonFreeShare: total ? Math.round((clean / total) * 100) / 100 : undefined, sources: ['ISO New England web services'] })), ts(rows[0].BeginDate) ?? Date.now());
  },
});

/** EIA publishes no New Haven or Connecticut price; New England (PADD 1A) is the nearest series. */
const gas = defineAdapter({
  id: 'eia-gasoline',
  intervalMs: 12 * 3600e3,
  optional: ['EIA_API_KEY'],
  async poll(ctx) {
    const d = await ctx.json(eia('petroleum/pri/gnd', [['frequency', 'weekly'], ['data[0]', 'value'], ['facets[duoarea][]', 'R1X'], ['facets[product][]', 'EPMR'], ['start', new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10)], ['sort[0][column]', 'period'], ['sort[0][direction]', 'desc'], ['length', '5']], ctx.secret('EIA_API_KEY') ?? 'DEMO_KEY'), { timeoutMs: 100000 });
    const [a, b] = d.response?.data ?? []; if (!a) throw new Error('EIA returned no New England gasoline price');
    ctx.env('gasoline', { usdPerGallon: +a.value, weekAgo: b ? +b.value : undefined, area: 'New England', grade: 'regular', week: a.period }, Date.parse(a.period + 'T12:00:00Z'));
  },
});

export default [mix, isone, gas];
