import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRegistry, ROOT } from '../../../server/src/core/load.ts';
import { localTime } from '../../../server/src/core/adapter.ts';
import { toX, toZ } from '../../../shared/geo.ts';
import { CITY } from '../../../shared/city.ts';
import { inBounds } from '../../../shared/model.ts';
import { event, serviceName, where } from '../adapters/civic/requests.ts';
import { headline } from '../adapters/civic/news.ts';
import { localistRaws } from '../adapters/culture/calendars.ts';
import { select } from '../adapters/culture/_events.ts';
import { matchVenue, VENUES } from '../adapters/culture/_venues.ts';
import { games } from '../adapters/culture/sports.ts';
import { groups } from '../adapters/roads/veo.ts';
import { event as crash, road } from '../adapters/roads/crashes.ts';
import { outfall, TOTALS } from '../adapters/env/sewer.ts';
import { boxes } from '../adapters/civic/callboxes.ts';

// What is true of New Haven in particular. The tests every city must pass are in tests/.

describe('time', () => {
  it('parses times in New Haven across DST', () => {
    expect(localTime('2026-12-17 19:05')).toBe(Date.parse('2026-12-17T19:05:00-05:00'));
    expect(localTime('2026-07-04T21:30:00')).toBe(Date.parse('2026-07-04T21:30:00-04:00'));
  });
});

describe('place', () => {
  it('has Tweed and Union Station inside the map', () => {
    expect(CITY.airport?.icao).toBe('KHVN');
    expect(inBounds(CITY.airport!.lat, CITY.airport!.lon)).toBe(true);
    expect(inBounds(41.2975, -72.9267)).toBe(true);
  });
  it('puts Union Station just over a kilometre south of the Green', () => {
    expect(Math.abs(toX(-72.9267) - 100)).toBeLessThan(60);
    expect(Math.abs(toZ(41.2975) - 1200)).toBeLessThan(60);
  });
  it('keeps every saved view and water label inside the map', () => {
    const x0 = toX(CITY.bounds.west), x1 = toX(CITY.bounds.east), z0 = toZ(CITY.bounds.north), z1 = toZ(CITY.bounds.south);
    for (const [name, p] of CITY.places ?? []) { expect(p.x!, name).toBeGreaterThan(x0); expect(p.x!, name).toBeLessThan(x1); expect(p.z!, name).toBeGreaterThan(z0); expect(p.z!, name).toBeLessThan(z1); }
    for (const [name, x, z] of CITY.labels?.water ?? []) { expect(x, name).toBeGreaterThan(x0); expect(x, name).toBeLessThan(x1); expect(z, name).toBeGreaterThan(z0); expect(z, name).toBeLessThan(z1); }
  });
});

describe('sources', () => {
  const dir = join(ROOT, 'cities/new-haven/adapters'), ids = new Set(loadRegistry().map((r) => r.id));
  it('has a record for every feed this city writes', () => {
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.startsWith('_') ? [join(d, e.name)] : []));
    expect(existsSync(dir)).toBe(true);
    for (const f of files(dir)) for (const m of readFileSync(f, 'utf8').matchAll(/^\s*(?:const ID = |id: )'([a-z0-9-]+)'/gm)) expect(ids.has(m[1]), `${m[1]} in ${f}`).toBe(true);
  });
  it('keeps the feeds that need permission or a key switched off by default', () => {
    const src = (f: string) => readFileSync(join(dir, f), 'utf8');
    expect(src('transit/amtrak.ts')).toContain("requires: ['AMTRAKER_PERMISSION']");
    expect(src('roads/ctroads.ts').match(/requires: \['CTROADS_API_KEY'\]/g)?.length).toBe(2);
  });
});

describe('311 requests', () => {
  const base = { id: 1, status: 'Open', lat: 41.3083, lng: -72.9279, created_at: '2026-12-18T22:44:28-05:00', html_url: 'https://seeclickfix.com/issues/1' };
  it('shows public infrastructure at its street, without the house number or the reporter\'s words', () => {
    const e = event({ ...base, address: '82 S Water St New Haven, CT, 06519, USA', request_type: { title: 'NHFD - Fire Hydrants', organization: 'New Haven' }, summary: 'x' })!;
    expect(e.title).toBe('Fire hydrants: S Water St'); expect(e.place).toBe('S Water St, New Haven'); expect(e.lat).toBe(41.3083);
    expect(e.title + e.place + e.detail).not.toMatch(/\d/);
  });
  it('rounds private matters to about 100 m and names no street', () => {
    const e = event({ ...base, lat: 41.30834, lng: -72.92786, address: '10 Elm St New Haven, CT', request_type: { title: 'Parking Violation', organization: 'New Haven' } })!;
    expect(e.title).toBe('Parking violation'); expect(e.lat).toBe(41.308); expect(e.lon).toBe(-72.928); expect(e.url).toBe('https://seeclickfix.com/new-haven');
  });
  it('drops sensitive and private-visibility requests', () => {
    expect(event({ ...base, request_type: { title: 'Housing Code Complaint' } })).toBeNull();
    expect(event({ ...base, private_visibility: true, request_type: { title: 'Potholes' } })).toBeNull();
  });
  it('tidies names and addresses', () => {
    expect(serviceName('Speed Bump Requests - Internal')).toBe('Speed bump requests');
    expect(where('1 Main St West Haven, CT')).toEqual({ street: 'Main St', town: 'West Haven' });
  });
});

describe('city news', () => {
  it('takes headlines out of capitals and leaves the rest alone', () => {
    expect(headline('STATEMENT BY MAYOR ELICKER ON U.S. DOJ’S INTENT TO SEND MONITORS')).toBe('Statement by Mayor Elicker on U.S. DOJ’s Intent to Send Monitors');
    expect(headline('Sign Up for Fraud Alerts!')).toBe('Sign Up for Fraud Alerts!');
  });
});

describe('events', () => {
  const now = Date.parse('2026-12-18T12:00:00-05:00'), geo = { latitude: '41.3116', longitude: '-72.9272' };
  const ev = (o: object) => ({ event: { id: 1, title: 'Winter Exhibition', status: 'live', experience: 'inperson', location_name: 'Beinecke Library', geo, localist_url: 'https://events.yale.edu/event/x', ...o } });
  it('shows a long-running exhibition once', () => {
    const run = ev({ recurring: true, event_instances: ['18', '19', '20'].map((d, k) => ({ event_instance: { id: k, start: `2026-12-${d}T00:00:00-05:00`, all_day: true } })) });
    const out = select('yale-events', localistRaws([run]), { kind: 'university', requirePlace: true }, now);
    expect(out.length).toBe(1); expect(out[0].kind).toBe('museum'); expect(out[0].place).toBe('Beinecke Rare Book & Manuscript Library'); expect(out[0].lat).toBe(41.3116);
  });
  it('drops virtual events and events with no position', () => {
    const inst = [{ event_instance: { id: 9, start: '2026-12-18T16:00:00-05:00', all_day: false } }];
    expect(localistRaws([ev({ experience: 'virtual', event_instances: inst })]).length).toBe(0);
    expect(select('yale-events', localistRaws([ev({ geo: {}, location_name: 'Room 101', event_instances: inst })]), { kind: 'university', requirePlace: true }, now).length).toBe(0);
  });
  it('places an event with no position at the venue its location names', () => {
    const inst = [{ event_instance: { id: 9, start: '2026-12-18T16:00:00-05:00', all_day: false } }];
    const out = select('yale-events', localistRaws([ev({ geo: {}, location_name: 'Harvey Cushing/John Hay Whitney Medical Library', event_instances: inst })]), { kind: 'university', requirePlace: true }, now);
    expect(out.length).toBe(1); expect(out[0].lat).toBe(41.303); expect(out[0].props.venue).toBe('medical-library');
  });
});

describe('venues', () => {
  it('matches names and never guesses', () => {
    expect(matchVenue("Toad’s Place, 300 York Street")?.key).toBe('toads-place');
    expect(matchVenue('College Street Music Hall')?.key).toBe('college-street-music-hall');
    expect(matchVenue('Woolsey Hall, by Cross Campus')?.key).toBe('woolsey-hall');
    expect(matchVenue('M&T Bank Arena, Hamden')?.key).toBe('mt-bank-arena');
    expect(matchVenue('A room somewhere on campus')).toBeUndefined();
  });
  it('needs the town to agree before trusting a street address', () => {
    expect(matchVenue('165 Church Street')).toBeUndefined();
    expect(matchVenue('165 Church Street, New Haven, CT')?.key).toBe('city-hall');
    expect(matchVenue('165 Church St', 'West Haven')).toBeUndefined();
  });
  it('lists each venue once, inside the city bounds', () => {
    expect(new Set(VENUES.map((v) => v.key)).size).toBe(VENUES.length);
    for (const v of VENUES) expect(inBounds(v.lat, v.lon), v.key).toBe(true);
  });
});

describe('shared scooters', () => {
  it('groups parked vehicles into one point per square, with no vehicle ids', () => {
    const b = (id: string, lat: number, lon: number, type = '1', o = {}) => ({ bike_id: id, lat, lon, vehicle_type_id: type, ...o });
    const out = groups([b('a', 41.30801, -72.92801), b('b', 41.30812, -72.92789), b('c', 41.30805, -72.92795, '3'), b('d', 41.31500, -72.92000), b('e', 41.31501, -72.92001, '1', { is_disabled: true })],
      (t) => (t === '3' ? 'bicycle' : 'scooter'), 0, 0);
    expect(out.length).toBe(2);
    const g = out.find((e) => e.label === 'Veo: 2 scooters, 1 e-bike')!; expect(g).toBeTruthy(); expect(g.props.bikes).toBe(1);
    expect(JSON.stringify(out)).not.toMatch(/"a"|bike_id/);
  });
});

describe('crash records', () => {
  it('rounds place and time and says only who was involved', () => {
    const e = crash({ CrashID: 7, CrashDate: Date.parse('2026-12-15T21:21:00-05:00'), CrashTownName: 'West Haven', NameOfRoadway: '510 SAWMILL RD ', FirstHarmfulEvent: 'Pedestrian' }, { x: -72.975207, y: 41.268422 }, 0)!;
    expect(e.title).toBe('Crash involving a pedestrian, Sawmill Rd'); expect(e.lat).toBe(41.268); expect(e.lon).toBe(-72.975);
    expect(e.t).toBe(Date.parse('2026-12-15T21:00:00-05:00')); expect(JSON.stringify(e)).not.toMatch(/510|injur|fatal/i);
  });
  it('names a crossing by both roads', () => { expect(road('WHALLEY AVE')).toBe('Whalley Ave'); expect(road('I-95')).toBe('I-95'); expect(road('95-N')).toBe('I-95 northbound'); expect(road('15-S')).toBe('Route 15 southbound'); expect(road('1-N')).toBe('US 1 northbound'); });
});

describe('college sports', () => {
  const now = Date.parse('2026-12-19T12:00:00-05:00'), start = now + 2 * 86400e3;
  const g = (summary: string, location: string, o: object = {}) => ({ summary, description: '', location, url: '', uid: 'vcal_1-x.com' + summary.length, start, end: start + 2 * 3600e3, ...o });
  it('keeps home games and places them at a listed venue', () => {
    const out = games('yale', [g("Yale University Men's Ice Hockey vs Harvard - Rivalry Game", 'New Haven, Conn., Ingalls Rink')], now);
    expect(out.length).toBe(1); expect(out[0].title).toBe('Yale men’s ice hockey vs Harvard'); expect(out[0].props.venue).toBe('ingalls-rink'); expect(out[0].lat).toBe(41.3168); expect(out[0].detail).toBe('Rivalry Game');
  });
  it('drops away games, neutral sites and games outside the window', () => {
    expect(games('yale', [g("Yale University Men's Ice Hockey at Union College", 'Schenectady, N.Y.'), g("Yale University Women's Volleyball vs Harvard University", 'Ithaca, N.Y.'),
      g("Yale University Football vs Brown", 'New Haven, Conn., Yale Bowl', { start: now + 30 * 86400e3 })], now).length).toBe(0);
  });
  it('lists a home game at an unlisted ground without a position, and reads a posted result', () => {
    const out = games('unh', [g("[W] University of New Haven Women's Soccer vs FDU", 'West Haven, Conn., Kathy Zolad Stadium', { description: 'W 2-1', start: now - 3 * 3600e3, end: now - 3600e3 })], now);
    expect(out.length).toBe(1); expect(out[0].lat).toBeUndefined(); expect(out[0].place).toBe('Kathy Zolad Stadium'); expect(out[0].props.score).toBe('2-1'); expect(out[0].props.state).toBe('final');
  });
});

describe('sewer overflow points', () => {
  const a = { FACILITY: 'Greater New Haven', OUTFALL_LOCATION: 'Mitchell Drive east of Nicoll Street', RECEIVING_WATER: 'Mill River', LATITUDE: 41.3227, LONGITUDE: -72.9061 };
  it('labels last year\'s totals as last year\'s, in metric', () => {
    const e = outfall(a, 0)!, p = e.props as any;
    expect(e.basis).toBe('historical'); expect(e.id).toBe('cso-new-haven:mill-river'); expect(p.status).toContain('not a live reading');
    expect(p.readings).toEqual([{ name: 'Overflows in 2025', value: 12, unit: 'events' }, { name: 'Released in 2025', value: 7200, unit: 'm³' }]);
    expect(Object.values(TOTALS).reduce((s, v) => s + v[1], 0)).toBe(13_853_000);
  });
  it('drops a point outside the map and gives no numbers for a water it has no totals for', () => {
    expect(outfall({ ...a, LATITUDE: 41.76, LONGITUDE: -72.67 }, 0)).toBeNull();
    expect((outfall({ ...a, RECEIVING_WATER: 'Farm River' }, 0)!.props as any).readings).toEqual([]);
  });
});

describe('emergency call boxes', () => {
  it('lists each mapped phone once, inside the map, most of them Yale\'s', () => {
    const b = boxes();
    expect(b.length).toBeGreaterThan(200); expect(new Set(b.map((e) => e.id)).size).toBe(b.length);
    for (const e of b) expect(inBounds(e.lat, e.lon), e.id).toBe(true);
    expect(b.filter((e) => /Yale University/.test(String((e.props as any).status))).length).toBeGreaterThan(b.length / 2);
  });
});
