// Adapted from Boston's feeds (cities/boston/adapters/culture/calendars.ts).
import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { emit, guess, type Raw } from './_events.ts';

const H = 3600e3;
/** One page of a Localist calendar as events. An exhibition that runs for months is listed once a day, all day: it is kept once, as a museum event. */
export function localistRaws(events: { event: any }[], running = new Set<unknown>()): Raw[] {
  const raws: Raw[] = [];
  for (const { event: e } of events ?? []) {
    if (e.private || e.experience === 'virtual' || e.status !== 'live') continue;
    const types = (e.filters?.event_types ?? []).map((x: any) => x.name).join(' ');
    for (const { event_instance: i } of e.event_instances ?? []) {
      if (i.all_day && e.recurring) { if (running.has(e.id)) continue; running.add(e.id); }  // a long run is shown once, on its next day
      const show = i.all_day && e.recurring && /exhibit/i.test(types + ' ' + e.title + ' ' + (e.location_name ?? '')) ;
      raws.push({ id: i.id, title: e.title, start: ts(i.start), end: ts(i.end), t: ts(e.updated_at), kind: show ? 'museum' : guess(e.title + ' ' + types, 'university'), where: String(e.location_name ?? '').trim() || undefined,
        lat: +e.geo?.latitude || undefined, lon: +e.geo?.longitude || undefined, url: e.localist_url, allDay: i.all_day, detail: e.location_name ? `${String(e.location_name).trim()}${e.room_number ? ' ' + e.room_number : ''}` : undefined });
    }
  }
  return raws;
}

/** Yale's public events calendar (Localist): in-person events of the coming week that give a position. */
const yale = defineAdapter({
  id: 'yale-events', intervalMs: 3 * H,
  async poll(ctx) {
    const raws: Raw[] = [], running = new Set<unknown>();
    for (let page = 1; page <= 4; page++) {
      const d = await ctx.json(`https://events.yale.edu/api/2/events?days=7&pp=100&page=${page}`, { timeoutMs: 40000 });
      if (!Array.isArray(d?.events)) throw new Error('unexpected Yale events response');
      raws.push(...localistRaws(d.events, running));
      if (!d.page?.next_page) break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    emit(ctx, 'yale-events', raws, { kind: 'university', requirePlace: true });
  },
});
export default [yale];
