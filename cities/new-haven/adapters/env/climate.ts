import { defineAdapter, localTime, localDate } from '../../../../server/src/core/adapter.ts';
import { CENTER } from '../../../../shared/model.ts';
import { condition } from '../../../../server/src/adapters/env/weather.ts';

// The forecast, what is normal for the day, and the air. Adapted from Boston's feeds of the same names, with Tweed's
// climate record (KHVN) and the New Haven air quality reporting area.
const OM = `https://api.open-meteo.com/v1/forecast?latitude=${CENTER.lat}&longitude=${CENTER.lon}&wind_speed_unit=ms&timeformat=unixtime&timezone=America%2FNew_York`;
const r = (v: number | undefined, n = 1) => (v === undefined ? undefined : Math.round(v * 10 ** n) / 10 ** n);
const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;

const forecast = defineAdapter({
  id: 'weather-forecast',
  intervalMs: 30 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(OM + '&forecast_days=4&past_days=10&hourly=temperature_2m,cloud_cover,precipitation,snowfall,wind_speed_10m,wind_direction_10m,weather_code,precipitation_probability&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,snowfall_sum');
    const h = d.hourly, now = Date.now(), hourly: any[] = [];
    for (let i = 0; i < h.time.length && hourly.length < 48; i++) {
      const t = h.time[i] * 1000; if (t < now - 3600e3) continue;
      const c = (h.cloud_cover[i] ?? 0) / 100;
      hourly.push(clean({
        t, tempC: h.temperature_2m[i], cloud: c, precipMmH: h.precipitation[i], snowMmH: h.snowfall[i] == null ? undefined : h.snowfall[i] * 10,
        windMps: h.wind_speed_10m[i], windDir: h.wind_direction_10m[i], wx: condition(h.weather_code[i] ?? 0, c),
        pop: h.precipitation_probability[i] == null ? undefined : h.precipitation_probability[i] / 100,
      }));
    }
    if (!hourly.length) throw new Error('forecast has no future hours');
    const days = new Map<string, any>();
    for (let i = 0; i < d.daily.time.length; i++) {
      const date = localDate(d.daily.time[i] * 1000 + 6 * 3600e3); if (date >= localDate(now)) continue;
      days.set(date, { date, minC: d.daily.temperature_2m_min[i], maxC: d.daily.temperature_2m_max[i], precipMm: d.daily.precipitation_sum[i], snowMm: r(d.daily.snowfall_sum[i] * 10), source: 'Open-Meteo' });
    }
    // The observed climate record replaces the model where Tweed has reported.
    let climate: string | undefined;
    try {
      const params = JSON.stringify({ sid: 'KHVN', sdate: localDate(now - 10 * 864e5), edate: localDate(now - 864e5), elems: ['maxt', 'mint', 'pcpn', 'snow', 'snwd'] });
      const a = await ctx.json('https://data.rcc-acis.org/StnData?params=' + encodeURIComponent(params));
      const f = (v: string, k: (x: number) => number) => (v === 'T' ? 0 : /^-?[\d.]+$/.test(v) ? r(k(+v)) : undefined);
      for (const [date, maxt, mint, pcpn, snow, snwd] of a.data ?? []) {
        const row = clean({ minC: f(mint, (x) => (x - 32) / 1.8), maxC: f(maxt, (x) => (x - 32) / 1.8), precipMm: f(pcpn, (x) => x * 25.4), snowMm: f(snow, (x) => x * 25.4), snowDepthMm: f(snwd, (x) => x * 25.4), trace: snow === 'T' || snwd === 'T' || undefined });
        if (row.maxC !== undefined) { days.set(date, { ...days.get(date), date, ...row, source: 'NWS climate record, Tweed' }); climate = 'RCC-ACIS KHVN'; }
      }
    } catch (e: any) { ctx.log('climate record unavailable: ' + e.message); }
    ctx.env('forecast', { hourly, historyDays: [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-10), sources: ['Open-Meteo', climate].filter(Boolean) }, now, 'estimated');
  },
});

/** Tweed daily normals and records give "today is N° above normal" its baseline. The record there starts in 1948. */
const normals = defineAdapter({
  id: 'climate-normals',
  intervalMs: 12 * 3600e3,
  async poll(ctx) {
    const day = localDate(), md = day.slice(5);
    const q = (elems: unknown, extra: object) => ctx.json('https://data.rcc-acis.org/StnData?params=' + encodeURIComponent(JSON.stringify({ sid: 'KHVN', elems, ...extra })), { timeoutMs: 40000 });
    const n = await q([{ name: 'maxt', normal: '1' }, { name: 'mint', normal: '1' }, { name: 'pcpn', normal: '1' }, { name: 'snow', normal: '1' }], { sdate: day, edate: day });
    const smry = { reduce: 'max', add: 'date' }, low = { reduce: 'min', add: 'date' };
    const rec = await q([
      { name: 'maxt', interval: [1, 0, 0], duration: 1, smry, smry_only: 1 }, { name: 'mint', interval: [1, 0, 0], duration: 1, smry: low, smry_only: 1 },
      { name: 'snow', interval: [1, 0, 0], duration: 1, smry, smry_only: 1 },
    ], { sdate: '1948-' + md, edate: `${+day.slice(0, 4) - 1}-${md}` });
    const c = (f: any) => (/^-?[\d.]+$/.test(String(f)) ? r((+f - 32) / 1.8) : undefined), y = (d: any) => (d ? +String(d).slice(0, 4) : undefined);
    const [, nx, nn, np, ns] = n.data[0], [hi, lo, sn] = rec.smry ?? [];
    ctx.env('normals', clean({
      date: day, station: 'Tweed New Haven Airport (NWS climate record since 1948)', highC: c(nx), lowC: c(nn),
      precipMm: np === 'M' ? undefined : r(+np * 25.4), snowMm: ns === 'M' ? undefined : r(+ns * 25.4),
      recordHighC: c(hi?.[0]), recordHighYear: y(hi?.[1]), recordLowC: c(lo?.[0]), recordLowYear: y(lo?.[1]),
      recordSnowMm: sn?.[0] > 0 ? r(+sn[0] * 25.4) : undefined, recordSnowYear: sn?.[0] > 0 ? y(sn[1]) : undefined,
    }), localTime(day + ' 00:00')!, 'historical');
  },
});

const air = defineAdapter({
  id: 'air-quality',
  intervalMs: 20 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${CENTER.lat}&longitude=${CENTER.lon}&timeformat=unixtime&current=us_aqi,pm2_5,pm10,ozone,nitrogen_dioxide,carbon_monoxide,aerosol_optical_depth,dust,uv_index,uv_index_clear_sky&hourly=uv_index&forecast_days=1&timezone=America%2FNew_York`);
    const c = d.current, cat = (a: number) => ['Good', 'Moderate', 'Unhealthy for sensitive groups', 'Unhealthy', 'Very unhealthy', 'Hazardous'][a <= 50 ? 0 : a <= 100 ? 1 : a <= 150 ? 2 : a <= 200 ? 3 : a <= 300 ? 4 : 5];
    let stations: { name: string; pollutant: string; aqi: number; category: string; t: number }[] = [], source = 'CAMS model via Open-Meteo', basis: 'observed' | 'estimated' = 'estimated', t = c.time * 1000;
    // AirNow's public hourly file: keyless, but a national file, so once an hour is plenty.
    let rows = ctx.cacheGet<typeof stations>('airnow');
    if (!rows) {
      try {
        rows = [];
        const txt = await ctx.text('https://s3-us-west-1.amazonaws.com/files.airnowtech.org/airnow/today/reportingarea.dat', { timeoutMs: 40000 });
        for (const l of txt.split('\n')) {
          const f = l.split('|'); if (f[8] !== 'CT' || f[7] !== 'New Haven' || f[5] !== 'O') continue;
          const m = /(\d+)\/(\d+)\/(\d+)/.exec(f[1]), u = m && localTime(`20${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')} ${f[2]}`);
          if (u && +f[12] >= 0) rows.push({ name: 'New Haven', pollutant: f[11], aqi: +f[12], category: f[13], t: u });
        }
        ctx.cacheSet('airnow', rows, 55 * 60e3);
      } catch (e: any) { ctx.log('AirNow file unavailable: ' + e.message); rows = []; }
    }
    stations = rows.filter((x) => Date.now() - x.t < 4 * 3600e3);
    let aqi = c.us_aqi, pm25Aqi: number | undefined, category = cat(aqi);
    if (stations.length) {
      const top = stations.reduce((m, x) => (x.aqi > m.aqi ? x : m));
      aqi = top.aqi; category = top.category; pm25Aqi = stations.find((x) => x.pollutant === 'PM2.5')?.aqi; source = 'EPA AirNow (New Haven), with CAMS model concentrations via Open-Meteo'; basis = 'observed'; t = top.t;
    }
    ctx.env('air', clean({ aqi, category, pm25: c.pm2_5, pm10: c.pm10, ozone: c.ozone, no2: c.nitrogen_dioxide, pm25Aqi, dust: c.dust, aod: c.aerosol_optical_depth, unit: 'µg/m³', stations, sources: [source] }), t, basis);
    const max = Math.max(...(d.hourly?.uv_index ?? []).filter((v: any) => v != null));
    ctx.env('uv', clean({ uv: c.uv_index, clearSky: c.uv_index_clear_sky, maxToday: Number.isFinite(max) ? max : undefined, source: 'CAMS model via Open-Meteo' }), c.time * 1000, 'estimated');
  },
});

export default [forecast, normals, air];
