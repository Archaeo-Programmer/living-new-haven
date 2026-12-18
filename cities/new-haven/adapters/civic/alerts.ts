import { defineAdapter, plain, ts } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';

const sentence = (s: string) => { const t = plain(s, 140); return t && t === t.toUpperCase() ? t[0] + t.slice(1).toLowerCase() : t; };
/** Non-weather official alerts. Descriptions can name people, so only the event type, area and times are used. */
const CIVIL = /child abduction|blue alert|civil|evacuat|hazardous material|law enforcement|local area emergency|911|nuclear|radiolog|shelter|fire warning|missing|endangered|silver alert|public safety/i;
/** New Haven County and the two forecast zones over the map; an alert for the whole state names every county. */
const HERE = /^(CTC009|CTZ010|CTZ006)$/;

const nws = defineAdapter({
  id: 'nws-civil-alerts',
  intervalMs: 120e3,
  async poll(ctx) {
    const d = await ctx.json('https://api.weather.gov/alerts/active?area=CT', { headers: { accept: 'application/geo+json' } });
    if (!Array.isArray(d?.features)) throw new Error('unexpected alerts response');
    const out: CityEvent[] = [];
    for (const f of d.features) {
      const p = f.properties; if (p.status !== 'Actual' || !CIVIL.test(p.event)) continue;
      if (!((p.geocode?.UGC ?? []) as string[]).some((u) => HERE.test(u)) && !/New Haven/i.test(p.areaDesc ?? '')) continue;
      out.push({ id: 'nws-civil-alerts:' + p.id, kind: 'emergency-alert', source: 'nws-civil-alerts', title: sentence(p.event), detail: `Issued by ${plain(p.senderName, 60)} for ${plain(p.areaDesc, 160)}`,
        place: plain(p.areaDesc, 80), t: ts(p.sent)!, start: ts(p.onset ?? p.effective), end: ts(p.ends ?? p.expires), expires: ts(p.expires), severity: 3, basis: 'observed', url: 'https://api.weather.gov/alerts/' + p.id, props: {} });
    }
    ctx.setEvents(out);
  },
});

const shortDay = (t: number) => new Date(t).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' });
/** Area codes as the archive writes them: the state, the old New Haven County, and the two planning regions over the map that replaced it. */
const AREA: Record<string, string> = { '009009': 'New Haven County', '009170': 'the South Central Connecticut region', '009140': 'the Naugatuck Valley region', '009000': 'Connecticut' };
const ipaws = defineAdapter({
  id: 'fema-ipaws-archive',
  intervalMs: 6 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json(`https://www.fema.gov/api/open/v1/IpawsArchivedAlerts?$filter=${encodeURIComponent(`sent gt '${new Date(Date.now() - 14 * 864e5).toISOString()}'`)}&$orderby=${encodeURIComponent('sent desc')}&$top=1000&$select=identifier,sender,sent,status,msgType,info`, { timeoutMs: 40000 });
    const out: CityEvent[] = [];
    for (const a of d.IpawsArchivedAlerts) {
      const info = [a.info].flat().filter(Boolean), t = ts(a.sent); if (a.status !== 'Actual' || a.msgType === 'Cancel' || !t || t > Date.now() - 864e5) continue;
      const areas = new Set<string>();
      for (const i of info) for (const ar of i.area ?? []) for (const g of ar.geocode ?? []) if (AREA[g.value]) areas.add(AREA[g.value]);
      const ev = String(info[0]?.event ?? '');
      if (!areas.size || !ev || /test|demo/i.test(ev) || /weather|flood|storm|snow|wind|tornado|marine|rip|thunder|winter/i.test(ev)) continue;
      const where = areas.has('Connecticut') ? 'Connecticut' : [...areas].join(' and ');
      out.push({ id: 'fema-ipaws-archive:' + a.identifier, kind: 'emergency-alert', source: 'fema-ipaws-archive', title: `Past public alert: ${sentence(ev).toLowerCase()}`, detail: `Sent ${shortDay(t)} to phones and broadcasters in ${where}`,
        place: where, t, start: t, end: ts(info[0]?.expires), severity: 1, basis: 'historical', props: { msgType: a.msgType } });
    }
    ctx.setEvents(out.slice(0, 40));
  },
});

export default [nws, ipaws];
