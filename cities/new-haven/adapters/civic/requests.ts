import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

const HOUR = 3600e3;
/** ~100 m */
const blur = (x: number) => Math.round(x * 1000) / 1000;

/** Anything touching a vulnerable person, a health matter or a named individual is dropped. */
export const SENSITIVE = /needle|syringe|encamp|outreach|unshelter|homeless|human|overdose|drug|medical|health|loiter|panhandl|noise|animal|dog|elder|disab|bedbug|discriminat|employee|police|tenant|heat|no utilities|squalid|breathe|rental|housing|blight|lead\b|ethics|complaint/i;
/** Public infrastructure: safe to show at the reported spot. Everything else is rounded to ~100 m without a street. */
const TOPIC: [RegExp, string, 0 | 1][] = [
  [/wire|electrical/i, 'wires', 1], [/flood|catch ?basin|drain|water|sewer|hydrant|sinkhole|manhole/i, 'water', 1],
  [/fallen tree|tree emergency|branches|tree/i, 'tree', 0], [/street ?lamp|street ?light/i, 'light', 0], [/signal/i, 'signal', 1],
  [/pothole|road|pavement|paving|speed (bump|hump)/i, 'pothole', 0], [/snow|ice|plow/i, 'snow', 0], [/sidewalk|crosswalk|curb|marking/i, 'sidewalk', 0],
  [/\bsign\b|signs/i, 'sign', 0], [/bike|bicycle/i, 'bike', 0], [/litter|trash|dump|debris|waste|receptacle|recycl|graffiti/i, 'litter', 0], [/park|playground|bench/i, 'park', 0],
];
const PRIVATE = /parking|rat|rodent|pest|unsanitary|permit|residential|improper|too early|early|missed|illegal|violation|abandoned|private|hauler/i;
export function classify(service: string) {
  const hit = PRIVATE.test(service) ? undefined : TOPIC.find(([re]) => re.test(service));
  return { topic: hit?.[1] ?? 'other', exact: !!hit, severity: /fallen tree|knock ?down|tree emergency|flood|sinkhole|main break|wire/i.test(service) ? 1 as const : (hit?.[2] ?? 0) };
}
/** "NHFD - Fire Hydrants" → "Fire hydrants"; "Speed Bump Requests - Internal" → "Speed bump requests" */
export const serviceName = (s: string) => {
  const t = plain(s, 100).replace(/^[A-Z]{2,6}\s+-\s+/, '').replace(/\s+-\s+internal$/i, '').replace(/\s*\/\s*/g, ' / ');
  return t.slice(0, 1).toUpperCase() + t.slice(1).replace(/\b([A-Z])([a-z]+)/g, (_, a, b) => a.toLowerCase() + b);
};
/** "82 S Water St New Haven, CT, 06519, USA" → { street: "S Water St", town: "New Haven" }. A house number is never published. */
const TOWNS = ['New Haven', 'West Haven', 'East Haven', 'North Haven', 'Hamden', 'Woodbridge', 'Orange', 'Milford', 'Branford', 'North Branford', 'Bethany', 'Derby', 'Ansonia', 'Shelton', 'Stratford', 'Wallingford', 'Cheshire', 'Seymour'];
export function where(address: unknown): { street: string; town?: string } {
  let a = plain(String(address ?? '').split(',')[0], 80).replace(/\s+(CT|Connecticut)(\s+\d{5}(-\d{4})?)?$/i, '');  // some addresses come without commas
  const town = TOWNS.filter((t) => a.toLowerCase().endsWith(' ' + t.toLowerCase())).sort((x, y) => y.length - x.length)[0];
  if (town) a = a.slice(0, -town.length).trim();
  return { street: a.replace(/^\d+[A-Z]?(?:[\s/&-]+\d+[A-Z]?)*\s+/, ''), town };
}

export interface Issue { id: number | string; status?: string; summary?: string; lat?: number; lng?: number; address?: string; created_at?: string; html_url?: string; private_visibility?: boolean; request_type?: { title?: string; organization?: string } }
/** One public request as a map event, or null when it should not be shown. The reporter's own words and photos are never used. */
export function event(r: Issue): CityEvent | null {
  const service = r.request_type?.title || r.summary || '', t = ts(r.created_at);
  if (!service || !t || r.private_visibility || r.lat == null || r.lng == null || !inBounds(+r.lat, +r.lng)) return null;
  if (/^other\b/i.test(service) || SENSITIVE.test(service)) return null;
  const c = classify(service), w = where(r.address), st = c.exact ? w.street : '', town = w.town ?? r.request_type?.organization ?? CITY.name;
  const status = String(r.status ?? 'open').toLowerCase();
  return {
    id: `seeclickfix:${r.id}`, kind: '311', source: 'seeclickfix', title: `${serviceName(service)}${st ? ': ' + st : ''}`,
    detail: `Reported to ${plain(r.request_type?.organization ?? town, 40)} through SeeClickFix, ${status}`,
    lat: c.exact ? +r.lat : blur(+r.lat), lon: c.exact ? +r.lng : blur(+r.lng), place: st ? `${st}, ${town}` : town,
    t, start: t, severity: status === 'closed' || status === 'archived' ? 0 : c.severity, basis: 'observed',
    // the licence (CC BY-NC-SA) asks for attribution: an exact report links to its own page
    url: c.exact && r.html_url ? r.html_url : 'https://seeclickfix.com/new-haven', expires: t + 48 * HOUR,
    props: { topic: c.topic, status, approx: c.exact ? undefined : true },
  };
}

/** Requests made in the last two days to New Haven and the towns around it that use SeeClickFix. The limit is 20 requests a minute. */
const seeclickfix = defineAdapter({
  id: 'seeclickfix',
  intervalMs: 300e3,
  async poll(ctx) {
    const b = CITY.bounds, after = new Date(Math.floor((Date.now() - 48 * HOUR) / 6e4) * 6e4).toISOString().replace('.000', '');
    const q = `min_lat=${b.south}&max_lat=${b.north}&min_lng=${b.west}&max_lng=${b.east}&status=open,acknowledged,closed&after=${after}&per_page=100`;
    const out: CityEvent[] = [];
    for (let page = 1; page <= 5; page++) {
      const d = await ctx.json<{ issues?: Issue[]; metadata?: { pagination?: { next_page?: number | null } } }>(`https://seeclickfix.com/api/v2/issues?${q}&page=${page}`, { timeoutMs: 30000 });
      if (!Array.isArray(d?.issues)) throw new Error('unexpected SeeClickFix response');
      for (const r of d.issues) { const e = event(r); if (e) out.push(e); }
      if (!d.metadata?.pagination?.next_page) break;
      await new Promise((ok) => setTimeout(ok, 1500));
    }
    out.sort((x, y) => y.t - x.t);
    ctx.setEvents(out.slice(0, 600));
  },
});
export default [seeclickfix];
