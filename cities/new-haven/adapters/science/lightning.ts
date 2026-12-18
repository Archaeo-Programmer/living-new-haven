import { inflateSync } from 'node:zlib';
import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { distM, bearing } from '../../../../server/src/core/adapter.ts';
import { CENTER, type CityEvent } from '../../../../shared/model.ts';

/** Minimal 8-bit non-interlaced PNG → "is this pixel painted?" for palette, RGB(A) and gray(A) images. */
export function painted(png: Buffer): { w: number; h: number; at: (x: number, y: number) => boolean } {
  if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG: ' + png.subarray(0, 60).toString('latin1').replace(/\s+/g, ' '));
  let w = 0, h = 0, depth = 8, type = 6, trns: Buffer | undefined; const idat: Buffer[] = [];
  for (let o = 8; o < png.length;) {
    const n = png.readUInt32BE(o), k = png.toString('latin1', o + 4, o + 8), d = png.subarray(o + 8, o + 8 + n); o += 12 + n;
    if (k === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); depth = d[8]; type = d[9]; if (d[12]) throw new Error('interlaced PNG'); } else if (k === 'tRNS') trns = Buffer.from(d); else if (k === 'IDAT') idat.push(d); else if (k === 'IEND') break;
  }
  const ch = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type], stride = Math.ceil((w * ch * depth) / 8), bpp = Math.max(1, (ch * depth) >> 3), raw = inflateSync(Buffer.concat(idat)), px = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x], a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      px[y * stride + x] = v + (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? b : c) : 0);
    }
  }
  return {
    w, h, at: (x, y) => {
      if (type === 6) return px[y * stride + x * 4 + 3] > 0;
      if (type === 4) return px[y * stride + x * 2 + 1] > 0;
      if (type === 3) { const bit = x * depth, i = (px[y * stride + (bit >> 3)] >> (8 - depth - (bit & 7))) & ((1 << depth) - 1); return (trns?.[i] ?? 255) > 0; }
      return type === 2 ? !trns && px[y * stride + x * 3] + px[y * stride + x * 3 + 1] + px[y * stride + x * 3 + 2] < 765 : true;
    },
  };
}

const WMS = 'https://nowcoast.noaa.gov/geoserver/lightning_detection/ows?service=WMS&version=1.1.1&srs=EPSG:4326&layers=ldn_lightning_strike_density';
const BOX = [-74.53, 40.11, -71.33, 42.51], W = 40, H = 30; // 0.08 degree pixels, the grid's own 8 km
/** NOAA's public 15-minute strike density (not individual strikes: those belong to a commercial network). */
export default defineAdapter({
  id: 'nowcoast-lightning',
  intervalMs: 5 * 60e3,
  staleAfterMs: 45 * 60e3,
  async poll(ctx) {
    const cap = await ctx.text('https://nowcoast.noaa.gov/geoserver/lightning_detection/ows?service=WMS&request=GetCapabilities&version=1.3.0'), t = ts(/<Dimension name="time" default="([^"]+)"/.exec(cap)?.[1]);
    if (!t) throw new Error('no time dimension in nowCOAST capabilities');
    if (Date.now() - t > 2 * 3600e3) throw new Error(`lightning grid is ${Math.round((Date.now() - t) / 60e3)} minutes old`);
    const view = `&styles=&bbox=${BOX.join(',')}&width=${W}&height=${H}&time=${new Date(t).toISOString().slice(0, 19)}Z`;
    const img = painted(await ctx.buffer(`${WMS}&request=GetMap&format=image/png&transparent=true${view}`));
    const cells: { lat: number; lon: number; x: number; y: number; km: number }[] = [];
    for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (img.at(x, y)) { const lon = BOX[0] + ((x + 0.5) * (BOX[2] - BOX[0])) / img.w, lat = BOX[3] - ((y + 0.5) * (BOX[3] - BOX[1])) / img.h; cells.push({ lat, lon, x, y, km: distM(lat, lon, CENTER.lat, CENTER.lon) / 1000 }); }
    if (cells.length === img.w * img.h) throw new Error('lightning layer painted solid: unexpected rendering');
    cells.sort((a, b) => a.km - b.km);
    // the renderer smooths colour into empty neighbours, so ask for the grid value itself at the nearest painted cells
    const sure: ((typeof cells)[0] & { density: number })[] = [];
    for (const c of cells.slice(0, 12)) {
      const j = await ctx.json(`${WMS}&request=GetFeatureInfo&query_layers=ldn_lightning_strike_density&info_format=application/json&x=${c.x}&y=${c.y}${view}`), v = +Object.values(j.features?.[0]?.properties ?? {})[0]!;
      if (v > 0) sure.push({ ...c, density: v });
    }
    const n = sure[0]; ctx.env('lightning', { active: sure.length > 0, paintedCells: cells.length, nearestKm: n ? Math.round(n.km) : undefined, bearing: n ? Math.round(bearing(CENTER.lat, CENTER.lon, n.lat, n.lon)) : undefined, window: '15 minutes ending at t', points: sure.map((c) => [Math.round(c.lat * 100) / 100, Math.round(c.lon * 100) / 100]) }, t);
    const ev: CityEvent[] = sure.filter((c) => c.km < 60).map((c) => ({ id: `nowcoast-lightning:${c.x}-${c.y}`, kind: 'lightning', source: 'nowcoast-lightning', title: 'Lightning within the past 15 minutes', detail: 'NOAA strike-density grid, 8 km cells. The position is the cell, not a strike.', lat: c.lat, lon: c.lon, t, severity: c.km < 20 ? 2 : 1, basis: 'observed', expires: t + 45 * 60e3, props: { cellKm: 8, density: Math.round(c.density * 100) / 100 } }));
    ctx.setEvents(ev);
  },
});
