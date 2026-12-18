import { defineAdapter, ts, MPS_PER_KNOT } from '../../../../server/src/core/adapter.ts';
import type { Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';
import { readings } from '../../../../server/src/adapters/env/_readings.ts';

// The weather station at Tweed and the radar over southern New England. Adapted from Boston's feeds of the same names.
const B = CITY.bounds;
/** the radar picture: about 230 km east to west and 220 km north to south, centred on New Haven */
const BBOX = { west: -74.3, south: 40.3, east: -71.5, north: 42.3 };

/** Airport weather stations inside the map: Tweed New Haven (KHVN). */
const asos = defineAdapter({
  id: 'asos',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const d = await ctx.json(`https://aviationweather.gov/api/data/metar?bbox=${B.south},${B.west},${B.north},${B.east}&format=json`), out: Entity[] = [];
    for (const m of d ?? []) {
      const t = ts(m.obsTime); if (!t || Date.now() - t > 3 * 3600e3) continue;
      const base = (m.clouds ?? []).find((c: any) => /BKN|OVC|VV/.test(c.cover))?.base, vis = /^[\d.]+/.exec(String(m.visib ?? ''))?.[0];
      out.push({
        id: 'asos:' + m.icaoId, kind: 'sensor', source: 'asos', basis: 'observed', label: `${String(m.name).split(',')[0].replace(/ (Intl|Arpt|Fld)\b/g, (x) => ({ ' Intl': ' Airport', ' Arpt': ' Airport', ' Fld': ' Field' }[x] ?? x))} weather station`, lat: m.lat, lon: m.lon, t,
        props: { readings: readings([['Temperature', m.temp, '°C'], ['Dew point', m.dewp, '°C'], ['Wind', m.wspd == null ? undefined : m.wspd * MPS_PER_KNOT, 'm/s'], ['Gust', m.wgst == null ? undefined : m.wgst * MPS_PER_KNOT, 'm/s'], ['Wind from', typeof m.wdir === 'number' ? m.wdir : undefined, '°'], ['Pressure', m.slp ?? m.altim, 'hPa'], ['Visibility', vis ? +vis * 1.609344 : undefined, 'km'], ['Ceiling', base == null ? undefined : base * 0.3048, 'm']]), status: m.fltCat, raw: m.rawOb },
      });
    }
    if (!out.length) throw new Error('no METARs in bounds');
    ctx.setEntities(out);
  },
});

/** Radar frames as tiles (CORS *) plus single WMS-T images (no CORS header: draw server-side or via proxy). */
const radar = defineAdapter({
  id: 'radar',
  intervalMs: 4 * 60e3,
  staleAfterMs: 25 * 60e3,
  async poll(ctx) {
    const d = await ctx.json('https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json', { timeoutMs: 30000 });
    const t = ts(d.meta?.valid); if (!t) throw new Error('no radar valid time');
    if (Date.now() - t > 45 * 60e3) throw new Error('radar composite is ' + Math.round((Date.now() - t) / 60e3) + ' minutes old');
    const stamp = (x: number) => new Date(x).toISOString().replace(/\D/g, '').slice(0, 12);
    const tiles = (x: number) => `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::USCOMP-N0Q-${stamp(x)}/{z}/{x}/{y}.png`;
    const image = (x: number) => `https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0q-t.cgi?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=nexrad-n0q-wmst&STYLES=&SRS=EPSG:4326&BBOX=${BBOX.west},${BBOX.south},${BBOX.east},${BBOX.north}&WIDTH=560&HEIGHT=400&FORMAT=image/png&TRANSPARENT=TRUE&TIME=${new Date(x).toISOString().slice(0, 19)}Z`;
    const frames = Array.from({ length: 13 }, (_, i) => t - (12 - i) * 5 * 60e3).map((x) => ({ t: x, url: image(x), tiles: tiles(x) }));
    ctx.env('radar', {
      provider: 'IEM NEXRAD composite (base reflectivity n0q)', url: image(t), tiles: tiles(t), tileScheme: 'xyz', tileZoom: [1, 10],
      bounds: BBOX, width: 560, height: 400, cors: { tiles: true, url: false }, frames, units: 'dBZ color table n0q',
      attribution: 'NEXRAD: NOAA/NWS, composite by Iowa Environmental Mesonet',
    }, t);
  },
});

export default [asos, radar];
