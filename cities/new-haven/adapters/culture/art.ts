// Adapted from Boston's feed (cities/boston/adapters/culture/art.ts).
import { defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

/** Where a work stands, as the city's inventory words it. Works inside schools, libraries and offices are left out: a visitor cannot walk up to them. */
export const OUTDOORS = /greens|parks|landscape|public spaces|quadrangle|intersection|monument|plaza|sidewalk/i;
const URL = 'https://gis.newhavenct.gov/server/rest/services/Hosted/Public_Art_(View)/FeatureServer/0/query?where=1%3D1&outFields=id,work_title,artist,date,worktype,location_name,placement,url,collection&outSR=4326&f=json';

/** The City of New Haven's public art inventory: outdoor monuments, memorials and commissioned works. Title, artist, year and place only. */
export default defineAdapter({
  id: 'new-haven-public-art',
  intervalMs: 24 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json<{ features?: { attributes: Record<string, any>; geometry?: { x: number; y: number } }[]; error?: { message?: string } }>(URL, { timeoutMs: 40000 });
    if (!Array.isArray(d?.features)) throw new Error('public art: ' + (d?.error?.message ?? 'unexpected response'));
    const out: Entity[] = [];
    for (const f of d.features) {
      const p = f.attributes, lat = f.geometry?.y, lon = f.geometry?.x; if (lat == null || lon == null || !inBounds(lat, lon) || !OUTDOORS.test(p.placement ?? '')) continue;
      const name = plain(p.work_title, 80); if (!name) continue;
      out.push({ id: 'new-haven-public-art:' + p.id, kind: 'art', source: 'new-haven-public-art', label: name, lat, lon, t: Date.parse('2024-01-01'), basis: 'observed',
        props: { artist: plain(p.artist, 60) || undefined, year: /^\d{4}/.test(p.date ?? '') ? String(p.date).slice(0, 4) : undefined, medium: plain(String(p.worktype ?? '').replace(/\s*\(.*?\)/g, ''), 40) || undefined,
          kind: plain(String(p.collection ?? '').replace(/^New Haven\s+/, ''), 40) || undefined, place: plain(p.location_name, 60) || undefined, url: /^https?:\/\//.test(p.url ?? '') ? String(p.url).replace(/^http:/, 'https:') : undefined } });
    }
    ctx.setEntities(out);
  },
});
