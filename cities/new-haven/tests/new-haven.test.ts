import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRegistry, ROOT } from '../../../server/src/core/load.ts';
import { localTime } from '../../../server/src/core/adapter.ts';
import { toX, toZ } from '../../../shared/geo.ts';
import { CITY } from '../../../shared/city.ts';
import { inBounds } from '../../../shared/model.ts';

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
