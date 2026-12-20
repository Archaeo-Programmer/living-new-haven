// Adapted from Boston's college feeds (cities/boston/adapters/culture/sports-local.ts).
import { defineAdapter, ical, plain, type AdapterContext } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';
import { firstSeen } from './_events.ts';
import { matchVenue } from './_venues.ts';

const DAY = 86400e3;
/** Official athletics calendars (SIDEARM iCal subscription feeds). Home games only: "X vs Y" played in a local town. */
const SCHOOLS: [id: string, host: string, name: string, full: string, color: string][] = [
  ['yale', 'yalebulldogs.com', 'Yale', 'Yale University', '#00356B'],
  ['scsu', 'scsuowls.com', 'Southern Connecticut', 'Southern Connecticut State University', '#1B4F9C'],
  ['unh', 'newhavenchargers.com', 'New Haven', 'University of New Haven', '#0A3D7C'],
  ['quinnipiac', 'gobobcats.com', 'Quinnipiac', 'Quinnipiac University', '#0A2240'],
];
const LOCAL = /\b(new haven|west haven|hamden)\b/i;
type Cal = ReturnType<typeof ical>;

/** One school's calendar as the home games of the coming ten days. */
export function games(sid: string, cal: Cal, now = Date.now()): CityEvent[] {
  const s = SCHOOLS.find((x) => x[0] === sid); if (!s) return [];
  const [, host, name, full, color] = s, id = `sports-${sid}`, out: CityEvent[] = [];
  for (const e of cal) {
    if (!e.start || e.start < now - 12 * 3600e3 || e.start > now + 10 * DAY) continue;
    const m = /^(?:\[([WLTN])\]\s*)?(.+?)\s+vs\.?\s+(.+)$/.exec(e.summary.replace(/^(\[[WLTN]\]\s*)?/, '$1').replace(full + ' ', '')); if (!m) continue;
    const [, res, sport, rest] = m, [opp, ...promo] = rest.split(/\s+[-–|]\s+/);
    // "vs" also marks neutral-site games and meets held elsewhere, so the place has to be a listed venue or a local town
    const v = matchVenue(e.location);
    if (!v && !LOCAL.test(e.location)) continue;
    const score = /\b([WLT])\s+(\d+)-(\d+)/.exec(e.description), allDay = e.end != null && e.end - e.start >= DAY;
    // the feed has no live state: say nothing between the scheduled start and a posted result
    const state = (res && res !== 'N') || score ? 'final' : now < e.start ? 'pre' : undefined;
    const big = /^(Men's Ice Hockey|Football|Men's Basketball|Women's Ice Hockey|Women's Basketball)/.test(sport), oppName = plain(opp.replace(/^(No\.\s*)?#?\d+\/?\d*\s+/, ''), 50);
    const where = plain(e.location.replace(/^\s*(New Haven|West Haven|Hamden),\s*(Conn\.?|CT)\s*,?\s*/i, '').trim(), 60) || plain(e.location, 60);
    out.push({ id: `${id}:${e.uid.replace(/@.*/, '')}`, kind: 'sports', source: id, title: `${name} ${sport.toLowerCase().replace(/\bmen's\b/, 'men’s').replace(/\bwomen's\b/, 'women’s')} vs ${oppName}`,
      detail: promo.length ? plain(promo.join(', '), 100) : undefined, lat: v?.lat, lon: v?.lon, place: v?.name ?? (where || undefined), t: firstSeen(e.uid, now), start: e.start, end: allDay ? undefined : e.end,
      basis: 'scheduled', severity: big ? 1 : 0, expires: e.start + 12 * 3600e3,
      url: `https://${host}/calendar`, props: { venue: v?.key, league: 'College', sport, home: name, away: oppName, score: score ? `${score[2]}-${score[3]}` : undefined, state, color } });
  }
  return [...new Map(out.map((e) => [`${e.start}|${e.title}`, e])).values()];
}

export default SCHOOLS.map(([sid, host]) => defineAdapter({
  id: `sports-${sid}`,
  intervalMs: 3 * 3600e3,
  async poll(ctx: AdapterContext) {
    // SIDEARM intermittently serves a header-only file
    let cal: Cal = [];
    for (let i = 0; i < 4 && !cal.length; i++) { if (i) await new Promise((r) => setTimeout(r, 3000)); cal = ical(await ctx.text(`https://${host}/calendar.ashx/calendar.ics`, { timeoutMs: 40000 })); }
    if (!cal.length) throw new Error('empty calendar');
    ctx.setEvents(games(sid, cal));
  },
}));
