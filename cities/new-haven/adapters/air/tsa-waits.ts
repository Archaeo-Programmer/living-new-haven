// Adapted from Boston's feed (cities/boston/adapters/air/tsa-waits.ts).
import { defineAdapter, ts } from '../../../../server/src/core/adapter.ts';

/** TSA's typical checkpoint waits at Tweed (HVN) by weekday and hour. A pattern from past weeks, not a live queue. */
export default defineAdapter({
  id: 'tsa-waits',
  intervalMs: 12 * 3600e3,
  async poll(ctx) {
    const d = await ctx.json<any>('https://www.tsa.gov/api/checkpoint_waittime/v1/HVN'), days: Record<string, number[]> = {};
    for (const r of d.data ?? []) (days[r.day] ??= Array(24).fill(0))[+r.hour] = +r.max_standard_wait;
    if (Object.keys(days).length !== 7) throw new Error('unexpected TSA wait data');
    ctx.env('tsaWaits', { airport: 'HVN', unit: 'minutes', note: 'Typical longest standard-lane wait', days }, ts(+d.data[0].updated), 'historical');
  },
});
