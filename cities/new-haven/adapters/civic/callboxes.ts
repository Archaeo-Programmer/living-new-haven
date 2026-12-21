import { defineAdapter } from '../../../../server/src/core/adapter.ts';
import type { Entity } from '../../../../shared/model.ts';
import { CALLBOXES, OPERATORS } from './_callboxes.ts';

// Emergency call boxes: the blue-light phones on and around Yale's campus, and the few others that are mapped. A fixed
// list read from OpenStreetMap (see cities/new-haven/bake/list_callboxes.py), so it is only as complete as the map:
// a phone nobody has mapped is missing, and one that was removed may still show.
const READ = Date.parse('2026-12-20T12:00:00Z');
const owner = (i: number) => (i < 0 ? '' : OPERATORS[i].replace(/^(City of )?New Haven$/, 'City of New Haven'));

export function boxes(): Entity[] {
  return CALLBOXES.map(([lat, lon, op]) => ({
    id: `emergency-phones:${lat.toFixed(5)},${lon.toFixed(5)}`, kind: 'place' as const, source: 'emergency-phones', basis: 'observed' as const,
    label: 'Emergency call box', lat, lon, t: READ,
    props: { status: owner(op) ? `Emergency phone, ${owner(op)}` : 'Emergency phone', note: 'As mapped in OpenStreetMap; not checked on the ground' },
  }));
}

export default defineAdapter({
  id: 'emergency-phones',
  intervalMs: 24 * 3600e3,
  async poll(ctx) { ctx.setEntities(boxes()); },
});
