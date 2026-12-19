import { describe, expect, it } from 'vitest';
import { CANDLES, splitForming, summarize, type Candle } from '../../src/scouts/candles.js';

const MIN = 60_000;

describe('completed 5m candles', () => {
  const now = Date.parse('2026-12-16T12:03:00Z');
  const bar = (t: number): Candle => ({ t, o: 1, h: 1.1, l: 0.9, c: 1, v: 100 });
  const bars = (n: number, endOpen: number) => Array.from({ length: n }, (_, i) => bar(endOpen - (n - 1 - i) * 5 * MIN));

  it('drops the forming bar and keeps the newest CANDLES.limit completed ones', () => {
    const k = bars(CANDLES.limit + 1, Date.parse('2026-12-16T12:00:00Z')); // last opened 3 min ago: forming
    const s = splitForming(k, now);
    expect(s.forming?.t).toBe(Date.parse('2026-12-16T12:00:00Z'));
    expect(s.completed).toHaveLength(CANDLES.limit);
    expect(s.completed.at(-1)!.t).toBe(Date.parse('2026-12-16T11:55:00Z'));
    expect(s.lastTradedAt).toBe(Date.parse('2026-12-16T12:00:00Z'));
  });

  it('keeps a closed last bar; freshness is tracked from the last traded bar, separately', () => {
    const k = bars(10, Date.parse('2026-12-16T11:40:00Z')); // last bar closed at 11:45
    const s = splitForming(k, now);
    expect(s.forming).toBeNull();
    expect(s.completed).toHaveLength(10);
    const sum = summarize(s.completed, now, { lastTradedAt: s.lastTradedAt, formingDropped: false });
    expect(sum.lastTradedAgeMin).toBe(23);
    expect(sum.formingDropped).toBe(false);
  });

  it('a pool with only a forming bar has no completed structure', () => {
    const s = splitForming([bar(Date.parse('2026-12-16T12:01:00Z'))], now);
    const sum = summarize(s.completed, now, { lastTradedAt: s.lastTradedAt, formingDropped: true });
    expect(sum.count).toBe(0);
    expect(sum.note).toMatch(/only a forming candle/);
    expect(sum.lastTradedAgeMin).toBe(2);
  });
});
