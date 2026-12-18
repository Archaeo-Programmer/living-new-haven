import { defineAdapter, ts, plain, redact, xmlAll } from '../../../../server/src/core/adapter.ts';
import { inBounds, type CityEvent, type Entity } from '../../../../shared/model.ts';
import { CITY } from '../../../../shared/city.ts';

// Adapted from Boston's feeds of the same names: the same services, asked about New Haven and Connecticut.
const B = CITY.bounds;

/** RIPE Atlas: how many of the volunteers' measurement probes around New Haven are online. Counts only; hosts are private people. */
const atlas = defineAdapter({
  id: 'ripe-atlas',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const q = `https://atlas.ripe.net/api/v2/probes/?latitude__gte=${B.south}&latitude__lte=${B.north}&longitude__gte=${B.west}&longitude__lte=${B.east}&page_size=200&fields=id,asn_v4,is_anchor,status_since`;
    const [on, off] = [await ctx.json(q + '&status=1'), await ctx.json(q + '&status=2')], now = Date.now();
    const dropped = (off.results ?? []).filter((p: any) => now - p.status_since * 1000 < 3600e3), asn = new Map<number, number>(); for (const p of on.results) if (p.asn_v4) asn.set(p.asn_v4, (asn.get(p.asn_v4) ?? 0) + 1);
    ctx.env('internet', { probesOnline: on.count, droppedLastHour: dropped.length, networks: asn.size, anchors: on.results.filter((p: any) => p.is_anchor).length }, now);
    const share = dropped.length / Math.max(1, on.count + dropped.length);
    ctx.setEvents(dropped.length >= 4 && share > 0.2 ? [{ id: 'ripe-atlas:drop-' + Math.floor(now / 36e5), kind: 'internet-outage', source: 'ripe-atlas', title: `${dropped.length} of ${on.count + dropped.length} New Haven internet probes went offline within an hour`, detail: 'Measurement probes lose contact when their network or power fails. A few always do; this many is unusual.', t: now, severity: share > 0.4 ? 2 : 1, basis: 'observed', url: 'https://atlas.ripe.net/', expires: now + 2 * 3600e3, props: { share: Math.round(share * 100) / 100 } }] : []);
  },
});

const ioda = defineAdapter({
  id: 'ioda',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const now = Math.floor(Date.now() / 1000), B = 'https://api.ioda.inetintel.cc.gatech.edu/v2', REGION = 4432; // Connecticut
    const [e, s] = await Promise.all([ctx.json(`${B}/outages/events?from=${now - 864e2}&until=${now}&entityType=region&entityCode=${REGION}&limit=20`, { timeoutMs: 40000 }), ctx.json(`${B}/signals/raw/region/${REGION}?from=${now - 6 * 3600}&until=${now}&maxPoints=40`, { timeoutMs: 40000 })]);
    const sig: Record<string, unknown> = {}; let t = 0;
    for (const g of (s.data ?? []).flat()) {
      if (!['bgp', 'ping-slash24', 'merit-nt'].includes(g.datasource)) continue;
      const v = (g.values ?? []) as (number | null)[]; for (let i = v.length - 1; i >= 0; i--) if (typeof v[i] === 'number') { sig[{ bgp: 'bgpPrefixes24', 'ping-slash24': 'activeBlocks24', 'merit-nt': 'telescope' }[g.datasource as 'bgp']!] = Math.round(v[i] as number); t = Math.max(t, (g.from + i * g.step) * 1000); break; }
    }
    ctx.env('reachability', { region: 'Connecticut', ...sig, source: 'IODA, Georgia Tech' }, t || now * 1000);
    ctx.setEvents((e.data ?? []).map((x: any): CityEvent => ({ id: `ioda:${x.datasource}-${x.start}`, kind: 'internet-outage', source: 'ioda', title: 'Internet disruption detected in Connecticut', detail: `Signal: ${x.datasource}. Lasted ${Math.round(x.duration / 60)} minutes so far.`, t: x.start * 1000, start: x.start * 1000, end: (x.start + x.duration) * 1000, severity: x.score > 10000 ? 2 : 1, basis: 'observed', url: `https://ioda.inetintel.cc.gatech.edu/region/${REGION}`, expires: (x.start + x.duration) * 1000 + 6 * 36e5, props: { signal: x.datasource } })));
  },
});

const cloudflare = defineAdapter({
  id: 'cloudflare-radar',
  intervalMs: 15 * 60e3,
  requires: ['CLOUDFLARE_RADAR_TOKEN'],
  async poll(ctx) {
    const d = await ctx.json('https://api.cloudflare.com/client/v4/radar/annotations/outages?location=US&dateRange=7d&limit=20', { headers: { authorization: 'Bearer ' + ctx.secret('CLOUDFLARE_RADAR_TOKEN') } });
    // national list: keep only what names this region
    ctx.setEvents((d.result?.annotations ?? []).filter((a: any) => /Connecticut|New Haven|New England/i.test(`${a.scope} ${a.description}`)).map((a: any): CityEvent => ({ id: 'cloudflare-radar:' + a.id, kind: 'internet-outage', source: 'cloudflare-radar', title: `Internet outage: ${plain(a.scope || a.asnsDetails?.[0]?.name || 'Connecticut', 80)}`, detail: plain(a.description, 300), t: ts(a.startDate) ?? Date.now(), start: ts(a.startDate), end: ts(a.endDate), severity: 2, basis: 'observed', url: 'https://radar.cloudflare.com/outage-center', props: { cause: a.outage?.outageCause } })));
  },
});

/** Campus and school backbones: are Yale and the Connecticut Education Network still visible to the world's route collectors? */
const bgp = defineAdapter({
  id: 'ripestat-bgp',
  intervalMs: 60 * 60e3,
  async poll(ctx) {
    const AS: Record<string, string> = { AS29: 'Yale', AS22742: 'Connecticut Education Network' }, out: object[] = [], ev: CityEvent[] = []; let t = 0;
    for (const [as, name] of Object.entries(AS)) {
      const d = (await ctx.json(`https://stat.ripe.net/data/routing-status/data.json?resource=${as}`, { timeoutMs: 45000 })).data, v = d.visibility?.v4, q = ts(d.query_time + 'Z') ?? Date.now(); t = Math.max(t, q);
      const share = v?.total_ris_peers ? v.ris_peers_seeing / v.total_ris_peers : undefined;
      out.push({ as, name, visible: share === undefined ? undefined : Math.round(share * 1000) / 1000, prefixes4: d.announced_space?.v4?.prefixes, neighbours: d.observed_neighbours });
      if (share !== undefined && v.total_ris_peers > 50 && share < 0.5) ev.push({ id: `ripestat-bgp:${as}-${Math.floor(q / 36e5)}`, kind: 'internet-outage', source: 'ripestat-bgp', title: `${name} network has partly vanished from the global internet`, detail: `Only ${Math.round(share * 100)}% of RIPE route collectors can see ${as}.`, t: q, severity: 2, basis: 'observed', url: `https://stat.ripe.net/${as}`, expires: q + 3 * 36e5, props: {} });
    }
    ctx.env('routing', { networks: out }, t); ctx.setEvents(ev);
  },
});

const peering = defineAdapter({
  id: 'peeringdb',
  intervalMs: 24 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json('https://www.peeringdb.com/api/fac?country=US&state=CT&fields=id,name,city,latitude,longitude,net_count,ix_count,updated'), out: Entity[] = [];
    for (const f of d.data ?? []) if (f.latitude != null && inBounds(f.latitude, f.longitude) && (f.net_count > 0 || /CLS|landing/i.test(f.name))) out.push({ id: 'peeringdb:' + f.id, kind: 'place', source: 'peeringdb', basis: 'observed', label: f.name, lat: f.latitude, lon: f.longitude, t: ts(f.updated) ?? Date.now(), props: { layer: 'internet', status: /CLS/.test(f.name) ? 'Submarine cable landing station' : `Data center, ${f.net_count} networks${f.ix_count ? `, ${f.ix_count} internet exchange${f.ix_count > 1 ? 's' : ''}` : ''}`, url: `https://www.peeringdb.com/fac/${f.id}` } });
    if (!out.length) throw new Error('PeeringDB returned no facilities in bounds');
    ctx.setEntities(out);
  },
});

/** Shortwave propagation as heard from Connecticut and Long Island (grid square FN31). Totals only, no callsigns. */
const wspr = defineAdapter({
  id: 'wspr',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const q = `SELECT band,countIf(rx_loc LIKE 'FN31%') AS heard,countIf(tx_loc LIKE 'FN31%') AS sent,max(distance) AS km,max(time) AS t FROM wspr.rx WHERE time>now()-3600 AND (rx_loc LIKE 'FN31%' OR tx_loc LIKE 'FN31%') GROUP BY band ORDER BY heard DESC LIMIT 14 FORMAT JSON`;
    const d = await ctx.json('https://db1.wspr.live/?query=' + encodeURIComponent(q)), rows = d.data ?? []; if (!rows.length) throw new Error('no WSPR spots for FN31');
    const name = (b: number) => ({ '-1': 'LF', 0: 'MF', 1: '160 m', 3: '80 m', 5: '60 m', 7: '40 m', 10: '30 m', 14: '20 m', 18: '17 m', 21: '15 m', 24: '12 m', 28: '10 m', 50: '6 m', 70: '4 m', 144: '2 m' } as Record<string, string>)[String(b)] ?? `${b} MHz`;
    ctx.env('radio', { grid: 'FN31', window: '1 h', heard: rows.reduce((s: number, r: any) => s + +r.heard, 0), farthestKm: Math.max(...rows.map((r: any) => +r.km)), bands: rows.map((r: any) => ({ band: name(+r.band), heard: +r.heard, sent: +r.sent, farthestKm: +r.km })) }, Date.parse(rows.map((r: any) => r.t).sort().at(-1).replace(' ', 'T') + 'Z'));
  },
});

const cityWeb = defineAdapter({
  id: 'osm-changesets',
  intervalMs: 10 * 60e3,
  async poll(ctx) {
    const x = await ctx.text(`https://api.openstreetmap.org/api/0.6/changesets?bbox=${B.west},${B.south},${B.east},${B.north}&closed=true`), ev: CityEvent[] = [];
    for (const c of xmlAll(x, 'changeset')) {
      const a = c.attrs, t = ts(a.closed_at), s = +a.min_lat, n = +a.max_lat, w = +a.min_lon, e = +a.max_lon; if (!t || Date.now() - t > 12 * 36e5 || !(n - s < 0.06 && e - w < 0.08) || !inBounds((s + n) / 2, (w + e) / 2)) continue;
      const note = redact(plain(xmlAll(c.inner, 'tag').find((g) => g.attrs.k === 'comment')?.attrs.v, 120)), k = +a.changes_count;
      ev.push({ id: 'osm-changesets:' + a.id, kind: 'other', source: 'osm-changesets', title: `OpenStreetMap edited: ${k} change${k === 1 ? '' : 's'}`, detail: note || undefined, lat: Math.round(((s + n) / 2) * 1e4) / 1e4, lon: Math.round(((w + e) / 2) * 1e4) / 1e4, t, severity: 0, basis: 'observed', url: `https://www.openstreetmap.org/changeset/${a.id}`, expires: t + 12 * 36e5, props: { layer: 'web', changes: k } });
    }
    ctx.setEvents(ev.slice(0, 60));
  },
});

/**
 * Wikipedia articles about places here that someone edited in the past hours.
 * Wikimedia allows clients that do not publish contact details 10 requests a minute. We send no contact details, so this
 * makes one request per poll, one poll a minute, and walks the ~40 batches of articles in a slow circle.
 */
let cursor = 0;
const wiki = defineAdapter({
  id: 'wikipedia-edits',
  intervalMs: 60e3,
  staleAfterMs: 60 * 60e3,
  async poll(ctx) {
    const API = 'https://en.wikipedia.org/w/api.php?format=json&formatversion=2&maxlag=5&', CENTERS = ['41.3083|-72.9279', '41.25|-73.02', '41.38|-72.90', '41.28|-72.83', '41.33|-73.05']; // downtown, West Haven and Milford, Hamden, East Haven and Branford, Orange and Derby
    const pages = ctx.cacheGet<Record<string, { title: string; lat: number; lon: number }>>('pages') ?? {}, done = ctx.cacheGet<number>('centers') ?? 0;
    if (done < CENTERS.length) {
      const d = await ctx.json(`${API}action=query&list=geosearch&gscoord=${encodeURIComponent(CENTERS[done])}&gsradius=7000&gslimit=500`); if (d.error) throw new Error('Wikipedia: ' + d.error.code);
      for (const p of d.query?.geosearch ?? []) if (inBounds(p.lat, p.lon)) pages[p.pageid] = { title: p.title, lat: p.lat, lon: p.lon };
      ctx.cacheSet('pages', pages, 14 * 864e5); ctx.cacheSet('centers', done + 1, 13 * 864e5); return;
    }
    const ids = Object.keys(pages), now = Date.now(), ev: CityEvent[] = []; if (cursor >= ids.length) cursor = 0;
    const d = await ctx.json(`${API}action=query&prop=revisions&rvprop=timestamp%7Cflags&pageids=${ids.slice(cursor, cursor + 50).join('%7C')}`); if (d.error) throw new Error('Wikipedia: ' + d.error.code);
    cursor += 50;
    for (const p of d.query?.pages ?? []) {
      const r = p.revisions?.[0], t = ts(r?.timestamp), g = pages[p.pageid]; if (!t || !g || now - t > 12 * 36e5) continue;
      ev.push({ id: `wikipedia-edits:${p.pageid}`, kind: 'other', source: 'wikipedia-edits', title: `Wikipedia article edited: ${p.title}`, lat: g.lat, lon: g.lon, place: p.title, t, severity: 0, basis: 'observed', url: `https://en.wikipedia.org/?curid=${p.pageid}`, expires: t + 12 * 36e5, props: { layer: 'web', minor: r.minor || undefined } });
    }
    ctx.upsertEvents(ev);
  },
});

export default [atlas, ioda, cloudflare, bgp, peering, wspr, cityWeb, wiki];
