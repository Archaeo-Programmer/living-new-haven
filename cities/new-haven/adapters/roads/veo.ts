import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

const BASE = 'https://cluster-prod.veoride.com/api/shares/name/nhv/gbfs';
interface Bike { bike_id: string; lat: number; lon: number; is_reserved?: boolean; is_disabled?: boolean; vehicle_type_id?: string }
let types: Map<string, string> | undefined, typesAt = 0;

/** Parked vehicles grouped into squares of about 110 m: one point per square with a count, never one point per vehicle. */
export function groups(bikes: Bike[], form: (id?: string) => string, t: number, now = Date.now()): Entity[] {
  const cells = new Map<string, { lat: number; lon: number; scooters: number; bikes: number }>();
  for (const b of bikes) {
    if (b.is_reserved || b.is_disabled || !Number.isFinite(b.lat) || !Number.isFinite(b.lon) || !inBounds(b.lat, b.lon)) continue;
    const k = `${Math.round(b.lat * 1000)},${Math.round(b.lon * 1000)}`, c = cells.get(k) ?? { lat: 0, lon: 0, scooters: 0, bikes: 0 };
    c.lat += b.lat; c.lon += b.lon; form(b.vehicle_type_id) === 'bicycle' ? c.bikes++ : c.scooters++; cells.set(k, c);
  }
  const say = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  return [...cells].map(([k, c]): Entity => {
    const n = c.scooters + c.bikes;
    return { id: 'veo-new-haven:' + k, kind: 'bikeshare', source: 'veo-new-haven', label: `Veo: ${[c.scooters && say(c.scooters, 'scooter'), c.bikes && say(c.bikes, 'e-bike')].filter(Boolean).join(', ')}`,
      lat: c.lat / n, lon: c.lon / n, t, basis: 'observed', expires: now + 15 * 60e3, props: { bikes: c.bikes, ebikes: c.bikes || undefined, status: `${c.scooters ? say(c.scooters, 'scooter') + '. ' : ''}Dockless: parked within about 100 m of here`, url: 'https://www.veoride.com/' } };
  });
}

/** Veo's shared scooters and e-bikes in New Haven (GBFS 2.2). Dockless, so there are no stations: only vehicles free to rent. */
export default defineAdapter({
  id: 'veo-new-haven',
  intervalMs: 120e3,
  async poll(ctx) {
    if (!types || Date.now() - typesAt > 24 * 3600e3) {
      const d = await ctx.json<any>(`${BASE}/vehicle_types`);
      types = new Map((d?.data?.vehicle_types ?? []).map((v: any) => [String(v.vehicle_type_id), String(v.form_factor)])); typesAt = Date.now();
    }
    const d = await ctx.json<any>(`${BASE}/free_bike_status`);
    if (!Array.isArray(d?.data?.bikes)) throw new Error('unexpected Veo response');
    ctx.setEntities(groups(d.data.bikes, (id) => types!.get(String(id)) ?? 'scooter', ts(d.last_updated) ?? Date.now()));
  },
});
