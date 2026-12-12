import { afterEach, describe, expect, it, vi } from 'vitest';
import { check, CITY } from '../shared/city.ts';

// shared/units.ts reads the city's "units" once, when it loads; each style is loaded fresh with that setting.
async function units(style?: 'us' | 'metric') {
  vi.resetModules();
  vi.doMock('../shared/city.ts', async (orig) => { const m = await orig<typeof import('../shared/city.ts')>(); return { ...m, CITY: { ...m.CITY, units: style } }; });
  return import('../shared/units.ts');
}
const at = (u: Awaited<ReturnType<typeof units>>, t: number) => ({
  time: new Date(t).toLocaleTimeString(u.LOCALE, { timeZone: 'UTC', ...u.HM }),
  date: new Date(t).toLocaleDateString(u.LOCALE, { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }),
});

describe('units', () => {
  afterEach(() => { vi.doUnmock('../shared/city.ts'); vi.resetModules(); });
  it('accepts "us" and "metric" only', () => {
    expect(() => check({ ...CITY, units: 'metric' }, CITY.id)).not.toThrow();
    expect(() => check({ ...CITY, units: 'imperial' }, CITY.id)).toThrow(/units/);
  });
  it('writes US units and a 12-hour clock when left out', async () => {
    const u = await units();
    expect([u.temp(10.6), u.speed(5.8), u.height(45.2), u.altitude(1234), u.airSpeed(72), u.boatSpeed(5), u.areaSqFt(12900)])
      .toEqual(['51°', '13 mph', '148 ft', '4,000 ft', '140 kt', '9.7 kt', '12,900 sq ft']);
    expect(at(u, Date.UTC(2026, 11, 10, 18, 31))).toEqual({ time: '6:31 PM', date: 'Thursday, December 10' });
  });
  it('writes metric units and a 24-hour clock with the day first', async () => {
    const u = await units('metric');
    expect([u.temp(10.6), u.temp(-2.4), u.speed(5.8), u.height(45.2), u.altitude(1234), u.airSpeed(72), u.boatSpeed(5), u.areaSqFt(12900)])
      .toEqual(['11°', '-2°', '21 km/h', '45 m', '1,230 m', '259 km/h', '18.0 km/h', '1,198 m²']);
    expect(at(u, Date.UTC(2026, 11, 10, 9, 5))).toEqual({ time: '09:05', date: 'Thursday 10 December' });
  });
});
