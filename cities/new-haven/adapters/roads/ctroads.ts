import { defineAdapter, plain } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type Entity, type EventKind } from '../../../../shared/model.ts';

/**
 * Incidents, roadwork, closures and highway message signs from CTroads, the Connecticut Department of Transportation's
 * traveller information service. Its developer API (https://ctroads.org/developers/doc) needs a free key from a
 * registered account and allows ten calls a minute; these two feeds make one call each every two and three minutes.
 * Written from the documented response fields.
 */
const API = 'https://ctroads.org/api/v2/get/', SITE = 'https://ctroads.org/';
const ms = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n * 1000 : undefined; };
const title = (s: string) => s.toLowerCase().replace(/(^|[\s(/.-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
/** "Northbound" and the like; "Unknown" and "None" say nothing */
const dir = (s: unknown) => (typeof s === 'string' && !/^(unknown|none)$/i.test(s) ? s : undefined);

const events = defineAdapter({
  id: 'ctroads-events',
  intervalMs: 2 * 60e3,
  staleAfterMs: 15 * 60e3,
  requires: ['CTROADS_API_KEY'],
  async poll(ctx) {
    const d = await ctx.json<any[]>(`${API}event?format=json&key=${encodeURIComponent(ctx.secret('CTROADS_API_KEY')!)}`);
    if (!Array.isArray(d)) throw new Error('CTroads events: not a list');
    const out: CityEvent[] = [], now = Date.now();
    for (const x of d) {
      const lat = Number(x.Latitude), lon = Number(x.Longitude); if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
      const end = ms(x.PlannedEndDate); if (end && end < now) continue;
      // "E. HARTFORD - Road Work on I-84 Eastbound between Exits 59 and 63 ..." : the town, then what is happening
      const text = plain(x.Description ?? '', 400), m = /^([A-Z][A-Z .'-]+?) - (.+)$/s.exec(text), what = m ? m[2] : text;
      const sub = `${x.EventSubType ?? ''} ${what}`, closed = x.IsFullClosure === true || x.EventType === 'closures';
      const kind: EventKind = x.EventType === 'roadwork' ? 'construction' : closed ? 'road-closure' : /crash|accident|collision|rollover/i.test(sub) ? 'crash' : 'traffic';
      out.push({
        id: `ctroads-events:${x.ID}`, kind, source: 'ctroads-events', basis: 'observed',
        title: what.length > 110 ? what.slice(0, 107).trimEnd() + '…' : what || `${x.EventType} on ${x.RoadwayName}`,
        detail: [text, plain(x.Comment ?? '', 300)].filter(Boolean).join(' ') || undefined,
        lat, lon, place: m ? title(m[1]) : undefined, t: ms(x.LastUpdated) ?? ms(x.Reported) ?? now, start: ms(x.StartDate), end,
        severity: closed ? 2 : kind === 'construction' ? 0 : /major/i.test(String(x.Severity)) ? 2 : 1, url: SITE, expires: now + 10 * 60e3,
        props: { road: x.RoadwayName || undefined, direction: dir(x.DirectionOfTravel), lanes: x.LanesAffected && x.LanesAffected !== 'No Data' ? x.LanesAffected : undefined, type: x.EventSubType || undefined },
      });
    }
    ctx.setEvents(out);
  },
});

const signs = defineAdapter({
  id: 'ctroads-signs',
  intervalMs: 3 * 60e3,
  staleAfterMs: 20 * 60e3,
  requires: ['CTROADS_API_KEY'],
  async poll(ctx) {
    const d = await ctx.json<any[]>(`${API}messagesigns?format=json&key=${encodeURIComponent(ctx.secret('CTROADS_API_KEY')!)}`);
    if (!Array.isArray(d)) throw new Error('CTroads message signs: not a list');
    const out: Entity[] = [], now = Date.now();
    for (const x of d) {
      const lat = Number(x.Latitude), lon = Number(x.Longitude); if (!Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) continue;
      // a sign rotates through its messages; a blank sign says NO_MESSAGE
      const said = (Array.isArray(x.Messages) ? x.Messages : [x.Messages]).map((s: unknown) => plain(String(s ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' / '), 160)).filter((s: string) => s && s !== 'NO_MESSAGE');
      if (!said.length) continue;
      out.push({
        id: `ctroads-signs:${x.Id}`, kind: 'sign', source: 'ctroads-signs', basis: 'observed', label: `Sign: ${x.Name ?? x.Roadway ?? 'highway'}`, lat, lon,
        t: ms(x.LastUpdated) ?? now, expires: now + 15 * 60e3,
        props: { status: said.join(' · '), road: x.Roadway || undefined, direction: dir(x.DirectionOfTravel), url: SITE },
      });
    }
    ctx.setEntities(out);
  },
});

export default [events, signs];
