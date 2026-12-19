import { defineAdapter, plain, ts, xmlAll, xmlText } from '../../../../server/src/core/adapter.ts';
import type { CityEvent } from '../../../../shared/model.ts';

const DAY = 86400e3;
const SMALL = /^(a|an|and|as|at|by|for|in|of|on|or|over|the|to|v|vs|with)$/, KEEP = /^(DOJ|CT|US|USA|ESD|NHPD|NHFD|NHPS|LCI|FEMA|EPA|HUD|ARPA|II|III|IV|TV|I-\d+)$/;
/** The city writes most headlines in capitals. "MAYOR ELICKER ANNOUNCES ..." → "Mayor Elicker Announces ...", leaving mixed-case headlines alone. */
export function headline(s: string) {
  const t = plain(plain(s), 130);
  if (!t || /[a-z]{3}/.test(t)) return t;
  return t.split(' ').map((w, i) => {
    const poss = /[’']S\b/.test(w), bare = w.replace(/[’']S\b/, '').replace(/[^A-Za-z0-9-]/g, '');
    if (KEEP.test(bare)) return poss ? w.replace(/([’'])S\b/, '$1s') : w;
    if (/^([A-Z]\.){2,}/.test(w)) return w;
    const l = w.toLowerCase();
    return i > 0 && SMALL.test(l) ? l : l.replace(/[a-z]/, (c) => c.toUpperCase()).replace(/-([a-z])/g, (_, c) => '-' + c.toUpperCase());
  }).join(' ');
}

/** City of New Haven news: headline and link only. A snow emergency or parking ban is raised as an alert. */
const news = defineAdapter({
  id: 'new-haven-news',
  intervalMs: 30 * 60e3,
  async poll(ctx) {
    const xml = await ctx.text('https://www.newhavenct.gov/Home/Components/RssFeeds/RssFeed/View?ctID=5&cateIDs=');
    if (!/<rss/i.test(xml)) throw new Error('unexpected news response');
    const out: CityEvent[] = [];
    for (const { inner: x } of xmlAll(xml, 'item')) {
      const t = ts(xmlText(x, 'pubDate')), title = headline(xmlText(x, 'title')), link = xmlText(x, 'link'); if (!t || !title || Date.now() - t > 14 * DAY) continue;
      const urgent = /snow emergency|parking ban|heat emergency|cold emergency|code (red|blue)|boil water|warming center|cooling center|shelter|evacuat|state of emergency/i.test(title);
      out.push({ id: `new-haven-news:${/News\/(\d+)/.exec(link)?.[1] ?? link}`, kind: urgent ? 'emergency-alert' : 'news', source: 'new-haven-news', title, detail: 'City of New Haven', place: 'New Haven',
        t, severity: urgent ? 2 : 0, basis: 'observed', url: link, expires: t + (urgent ? 3 : 14) * DAY, props: {} });
    }
    ctx.setEvents(out);
  },
});
export default [news];
