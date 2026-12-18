import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

/**
 * Amtrak trains through New Haven, via Amtraker (amtraker.com), an independent project with no relation to Amtrak.
 * Its data is under the ODC-By 1.0 licence, which asks for attribution a visitor will see, linking to amtraker.com,
 * and for requests that name the project making them.
 *
 * Off until AMTRAKER_PERMISSION=1 is set, as Boston's Amtrak feed is: Amtraker's usage note (amtraker.com/llms.txt)
 * says that for a train's location on a map people should be sent to Amtraker.com instead. Whoever runs the site
 * decides, and asks Amtraker first if the site is public.
 *
 * `props.route` is the route_id tools/bake/shapes.py wrote from Amtrak's schedule, so a train is drawn on its baked line.
 * Acela has no line of its own there and runs on the Northeast Regional's track.
 */
const ID = 'transit-amtrak';
const LINE: Record<string, string> = { 'Northeast Regional': '88', Acela: '88', Vermonter: '90', 'Valley Flyer': '41044', 'Amtrak Hartford Line': '41042' };
const DIR: Record<string, number> = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SW: 225, W: 270, NW: 315 };

export default defineAdapter({
  id: ID,
  intervalMs: 60e3,
  staleAfterMs: 10 * 60e3,
  requires: ['AMTRAKER_PERMISSION'],
  async poll(ctx) {
    // Amtraker blocks requests that do not say which project they come from; the project's name and nothing else
    const d = await ctx.json<Record<string, any[]>>('https://api.amtraker.com/v3/trains', { headers: { 'user-agent': `living-${CITY.id}` } });
    const out: Entity[] = [], now = Date.now();
    for (const x of Object.values(d).flat()) {
      if (x.provider !== 'Amtrak' || x.lat == null || x.lon == null || !inBounds(x.lat, x.lon, 0.05) || x.trainState === 'Completed') continue;
      // trains waiting to leave carry their departure time here, which can be in the future
      const t = Math.min(ts(x.lastValTS) ?? 0, now); if (now - t > 45 * 60e3) continue;
      out.push({
        id: `${ID}:${x.trainID}`, kind: 'amtrak', source: ID, basis: 'observed', label: `${x.routeName} ${x.trainNum}`,
        lat: x.lat, lon: x.lon, heading: DIR[x.heading], speed: x.velocity != null ? +(x.velocity * 0.44704).toFixed(1) : undefined, t, expires: now + 10 * 60e3,
        props: {
          route: LINE[x.routeName] ?? x.routeName, routeName: x.routeName, agency: 'Amtrak', train: x.trainNum, to: x.destName, color: '#1C5F8A',
          status: x.trainState === 'Predeparture' ? 'Not yet departed' : undefined, url: `https://amtraker.com/trains/${x.trainNum}`,
        },
      });
    }
    ctx.setEntities(out);
  },
});
