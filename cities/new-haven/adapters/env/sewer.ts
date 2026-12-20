import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import { inBounds, type Entity } from '../../../../shared/model.ts';

// Where New Haven's combined sewers overflow into its rivers and harbor in heavy rain. The state publishes no live
// overflow feed that a program can read, so this shows the places (from CT DEEP's current map layer, one point for each
// receiving water) with the totals the Greater New Haven WPCA reported for 2025. It is a record of last year, not a
// warning for today, and every panel says so.
const LAYER = 'https://services1.arcgis.com/FjPcSmEFuDYlIdKC/arcgis/rest/services/CSO_and_CSO_Groups/FeatureServer/0/query';
const PAGE = 'https://portal.ct.gov/deep/municipal-wastewater/ct-sewage-right-to-know';
const GAL = 3.785411784e-3; // cubic metres in a US gallon

/** Days with an overflow and gallons released in 2025, by receiving water, from the state's yearly summary (published February 2026). */
export const YEAR = 2025;
export const TOTALS: Record<string, [number, number]> = {
  'Mill River': [12, 1_895_000], 'New Haven Harbor': [15, 2_941_000], 'Quinnipiac River': [27, 6_765_000], 'West River': [6, 2_252_000],
};

export function outfall(a: any, now: number): Entity | null {
  const lat = +a.LATITUDE, lon = +a.LONGITUDE, water = String(a.RECEIVING_WATER ?? '').trim();
  if (!water || !Number.isFinite(lat) || !Number.isFinite(lon) || !inBounds(lat, lon)) return null;
  const tot = TOTALS[water];
  return {
    id: 'cso-new-haven:' + water.toLowerCase().replace(/[^a-z]+/g, '-'), kind: 'sensor', source: 'cso-new-haven', basis: 'historical',
    label: 'Sewer overflow point, ' + water, lat, lon, t: now,
    props: {
      status: tot ? `Combined sewers overflow here in heavy rain. Totals are for ${YEAR}; this is not a live reading` : 'Combined sewers overflow here in heavy rain. No live reading',
      place: String(a.OUTFALL_LOCATION ?? '').trim() || undefined,
      readings: tot ? [{ name: `Overflows in ${YEAR}`, value: tot[0], unit: 'events' }, { name: `Released in ${YEAR}`, value: Math.round(tot[1] * GAL / 100) * 100, unit: 'm³' }] : [],
      url: PAGE,
    },
  };
}

export default defineAdapter({
  id: 'cso-new-haven',
  intervalMs: 24 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json(`${LAYER}?where=${encodeURIComponent("FACILITY='Greater New Haven'")}&outFields=FACILITY,OUTFALL_LOCATION,RECEIVING_WATER,LATITUDE,LONGITUDE&returnGeometry=false&f=json`, { timeoutMs: 30000 });
    if (!Array.isArray(d?.features)) throw new Error('no features in the reply');
    const now = Date.now();
    ctx.setEntities(d.features.map((f: any) => outfall(f.attributes, now)).filter(Boolean) as Entity[]);
  },
});
