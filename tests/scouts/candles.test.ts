import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { CoinGecko } from '../../src/coingecko/client.js';
import { Store } from '../../src/db.js';
import { entryMetrics } from '../../src/learning/features.js';
import { CANDLES, OHLCV_FIELDS, parseOhlcv, refreshCandles, summarize, type Candle } from '../../src/scouts/candles.js';
import type { Candidate } from '../../src/types.js';
import { AVA, AVA_POOL, fixture, makeHarness } from './harness.js';

afterEach(() => vi.useRealTimers());

const MIN = 60_000;
const OHLCV = `/onchain/networks/solana/pools/${AVA_POOL}/ohlcv/minute`;
const COUNTED = '/onchain/networks/solana/pools/{addr}/ohlcv/minute';

/** Candles 5 min apart ending at `end`, from [o, h, l, c, v] rows (oldest first). */
function series(rows: [number, number, number, number, number][], end = Date.now()): Candle[] {
  return rows.map(([o, h, l, c, v], i) => ({ t: end - (rows.length - 1 - i) * 5 * MIN, o, h, l, c, v }));
}

function stock(over: Partial<Candidate> = {}): Candidate {
  const now = Date.now() - 10 * MIN;
  return {
    id: `stock:${AVA}`, kind: 'stock', symbol: 'AVA', name: 'AVA', mint: AVA, pool: AVA_POOL, perpMarket: null,
    priceUsd: 0.0075, liquidityUsd: 200_000, volume24hUsd: 300_000, status: 'verified', rejectReason: null, score: 70,
    evidence: [{ endpoint: '/x', field: 'gt_score', value: 70 }], source: 'stocks', firstSeenAt: now, updatedAt: now, ...over,
  };
}

const ev = (c: Candidate | null, field: string) => c?.evidence.find((e) => e.field === field)?.value;

describe('OHLCV parsing', () => {
  it('parses the real CoinGecko capture: 24 candles, oldest first, ms timestamps', () => {
    const cs = parseOhlcv(fixture('ohlcv'));
    expect(cs).toHaveLength(24);
    expect(cs[0]!.t).toBe(1797258900 * 1000);
    expect(cs.at(-1)!.t).toBe(1797265800 * 1000);
    for (let i = 1; i < cs.length; i++) expect(cs[i]!.t).toBeGreaterThan(cs[i - 1]!.t);
    expect(cs.at(-1)).toMatchObject({ o: 0.007516583233212835, h: 0.007550489017056995, c: 0.007550489017056995, v: 456.2040357439233 });
  });

  it('drops junk rows, dedupes timestamps, accepts numeric strings and never throws', () => {
    for (const bad of [null, undefined, 42, 'x', {}, { data: {} }, { data: { attributes: { ohlcv_list: 'no' } } }]) expect(parseOhlcv(bad)).toEqual([]);
    const cs = parseOhlcv({
      data: {
        attributes: {
          ohlcv_list: [
            [300, '1', '2', '0.5', '1.5', '10'], // strings are fine
            [300, 9, 9, 9, 9, 9], // duplicate t: one candle survives
            [200, 1, 1, 2, 1, 5], // high under low
            [100, -1, 2, 0.5, 1, 5], // negative price
            [50, 1, null, 0.5, 1, 5], // missing high
            [40, 1, 2], // short row
            'row',
            [10, 1, 2, 0.5, 1.5], // no volume: 0
            [20, 1, 2, 0.5, 1.5, -3], // negative volume: 0
          ],
        },
      },
    });
    expect(cs.map((k) => k.t)).toEqual([10_000, 20_000, 300_000]);
    expect(cs[0]!.v).toBe(0);
    expect(cs[1]!.v).toBe(0);
    expect(cs[2]!.h).toBeGreaterThanOrEqual(cs[2]!.l);
  });
});

describe('candle structure summary', () => {
  it('computes range, distance from high/low, momentum, wicks and volume trend', () => {
    const now = Date.now();
    // 12 candles: a slow base, then three green candles on rising volume.
    const rows: [number, number, number, number, number][] = [
      [1.0, 1.02, 0.98, 1.0, 100], [1.0, 1.01, 0.97, 0.99, 100], [0.99, 1.0, 0.96, 0.97, 100], [0.97, 0.99, 0.95, 0.98, 100],
      [0.98, 1.0, 0.97, 0.99, 100], [0.99, 1.01, 0.98, 1.0, 100], [1.0, 1.01, 0.98, 1.0, 100], [1.0, 1.02, 0.99, 1.01, 100],
      [1.01, 1.02, 1.0, 1.0, 100],
      [1.0, 1.06, 1.0, 1.05, 300], [1.05, 1.12, 1.05, 1.1, 300], [1.1, 1.2, 1.1, 1.12, 300],
    ];
    const s = summarize(series(rows, now), now);
    expect(s).toMatchObject({ count: 12, sparse: false, note: null, lastCandleAgeMin: 0, lastClose: 1.12, rangeHigh: 1.2, rangeLow: 0.95 });
    expect(s.fromHighPct).toBeCloseTo(((1.12 - 1.2) / 1.2) * 100, 2); // -6.67
    expect(s.fromLowPct).toBeCloseTo(((1.12 - 0.95) / 0.95) * 100, 2); // 17.89
    expect(s.rangePosPct).toBeCloseTo(68, 1); // (1.12-0.95)/(1.2-0.95)
    expect(s.mom3Pct).toBeCloseTo(12, 2); // 1.12 vs the open 3 candles ago (1.0)
    expect(s.mom6Pct).toBeCloseTo(12, 2); // vs 1.0 six candles ago
    expect(s.greenOf6).toBe(4);
    expect(s.direction).toBe('up');
    // upper wicks of the last 3: (1.06-1.05)/0.06, (1.12-1.1)/0.07, (1.2-1.12)/0.1
    const w = [(0.01 / 0.06) * 100, (0.02 / 0.07) * 100, (0.08 / 0.1) * 100];
    expect(s.upperWickPct).toBeCloseTo((w[0]! + w[1]! + w[2]!) / 3, 1);
    expect(s.lastUpperWickPct).toBeCloseTo(80, 1);
    expect(s.volTrendRatio).toBe(3);
    expect(s.volTrend).toBe('expanding');
  });

  it('flags a falling knife on fading volume as down and fading', () => {
    const now = Date.now();
    const rows: [number, number, number, number, number][] = [
      [2.0, 2.0, 1.9, 1.95, 500], [1.95, 1.96, 1.8, 1.82, 500], [1.82, 1.83, 1.7, 1.71, 500],
      [1.71, 1.72, 1.6, 1.62, 100], [1.62, 1.63, 1.5, 1.52, 100], [1.52, 1.53, 1.4, 1.41, 100],
    ];
    const s = summarize(series(rows, now), now);
    expect(s.direction).toBe('down');
    expect(s.mom3Pct).toBeCloseTo(((1.41 - 1.71) / 1.71) * 100, 2);
    expect(s.mom6Pct).toBeCloseTo(-29.5, 2);
    expect(s.greenOf6).toBe(0);
    expect(s.fromHighPct).toBeCloseTo(-29.5, 2);
    expect(s.rangePosPct).toBeCloseTo(1.7, 1);
    expect(s.volTrend).toBe('fading');
    expect(s.volTrendRatio).toBe(0.2);
  });

  it('a flat window sits mid-range with no volume trend when there was no prior volume', () => {
    const now = Date.now();
    const s = summarize(series(Array.from({ length: 6 }, () => [1, 1, 1, 1, 0] as [number, number, number, number, number]), now), now);
    expect(s).toMatchObject({ rangePosPct: 50, fromHighPct: 0, fromLowPct: 0, direction: 'flat', upperWickPct: 0, volTrendRatio: null, volTrend: null });
  });

  it('no candles (brand-new pool): every metric null and the note says so', () => {
    const s = summarize([], Date.now());
    expect(s.count).toBe(0);
    expect(s.sparse).toBe(true);
    expect(s.note).toMatch(/no candles returned/);
    for (const k of ['lastClose', 'fromHighPct', 'fromLowPct', 'rangePosPct', 'mom3Pct', 'mom6Pct', 'upperWickPct', 'volTrendRatio', 'direction'] as const) {
      expect(s[k]).toBeNull();
    }
  });

  it('sparse history: range metrics only, longer-window ones stay null, and the note says it is thin', () => {
    const now = Date.now();
    const s = summarize(series([[1, 1.1, 0.9, 1.05, 10], [1.05, 1.2, 1.0, 1.1, 20]], now), now);
    expect(s).toMatchObject({ count: 2, sparse: true, mom3Pct: null, mom6Pct: null, greenOf6: null, direction: null, volTrend: null });
    expect(s.fromLowPct).toBeCloseTo(22.22, 2);
    expect(s.note).toBe(`only 2 of ${CANDLES.limit} candles (new pool): structure is thin`);
  });

  it('notes a stale last candle (no recent trading)', () => {
    const now = Date.now();
    const rows = Array.from({ length: 8 }, () => [1, 1.01, 0.99, 1, 5] as [number, number, number, number, number]);
    const s = summarize(series(rows, now - 40 * MIN), now);
    expect(s.lastCandleAgeMin).toBe(40);
    expect(s.note).toBe('last candle 40 min old: little recent trading');
  });
});

describe('pre-entry candle refresh', () => {
  it('fetches 5m candles for the candidate token, writes ohlcv evidence, keeps updatedAt, and counts the call', async () => {
    let query: URLSearchParams | null = null;
    const h = makeHarness({ [OHLCV]: (u: URL) => ((query = u.searchParams), fixture('ohlcv')) });
    const c = stock();
    h.ctx.store.upsertCandidate(c);
    const now = Date.now();

    expect(await refreshCandles(h.ctx, [c], now)).toBe(1);
    expect(h.calls).toEqual([OHLCV]);
    expect(Object.fromEntries(query!)).toEqual({ aggregate: '5', limit: '24', currency: 'usd', token: AVA });

    const after = h.ctx.store.getCandidate(c.id)!;
    expect(after.updatedAt).toBe(c.updatedAt);
    expect(after.evidence.filter((e) => e.field === 'gt_score')).toHaveLength(1); // scout evidence kept
    expect(ev(after, 'ohlcv.timeframe')).toBe('5m');
    expect(ev(after, OHLCV_FIELDS.count)).toBe(24);
    expect(typeof ev(after, OHLCV_FIELDS.fromHighPct)).toBe('number');
    expect(after.evidence.find((e) => e.field === OHLCV_FIELDS.fromHighPct)!.endpoint).toBe(`/onchain/networks/solana/pools/${AVA_POOL}/ohlcv/minute`);
    expect(ev(after, OHLCV_FIELDS.sparse)).toBe(false);

    // Rate accounting: the OHLCV endpoint has its own row in the call counter.
    expect(h.ctx.store.callsToday()).toContainEqual({ endpoint: COUNTED, calls: 1 });

    // The entry snapshot (and so the learning loop) reads the same rows.
    const m = entryMetrics(after);
    expect(m.candleCount).toBe(24);
    expect(m.candleFromHighPct).toBe(ev(after, OHLCV_FIELDS.fromHighPct));
    expect(m.candleUpperWickPct).toBe(ev(after, OHLCV_FIELDS.upperWickPct));
  });

  it('fetches at most once per candle: fresh rows are reused, older ones refetched and replaced', async () => {
    const h = makeHarness({ [OHLCV]: fixture('ohlcv') });
    h.ctx.store.upsertCandidate(stock());
    const t0 = Date.now();
    await refreshCandles(h.ctx, [h.ctx.store.getCandidate(`stock:${AVA}`)!], t0);
    expect(await refreshCandles(h.ctx, [h.ctx.store.getCandidate(`stock:${AVA}`)!], t0 + 4 * MIN)).toBe(0);
    expect(await refreshCandles(h.ctx, [h.ctx.store.getCandidate(`stock:${AVA}`)!], Date.now() + 6 * MIN)).toBe(1);
    expect(h.calls).toHaveLength(2);
    const after = h.ctx.store.getCandidate(`stock:${AVA}`)!;
    expect(after.evidence.filter((e) => e.field === OHLCV_FIELDS.count)).toHaveLength(1);
    expect(h.ctx.store.callsToday()).toContainEqual({ endpoint: COUNTED, calls: 2 });
  });

  it('a scout rewriting the candidate keeps its candle rows, so the cage and the next tick still see them', async () => {
    const h = makeHarness({ [OHLCV]: fixture('ohlcv') });
    h.ctx.store.upsertCandidate(stock());
    const t0 = Date.now();
    await refreshCandles(h.ctx, [stock()], t0);
    // the stocks scout writes the candidate again from its own data (no ohlcv rows)
    h.ctx.store.upsertCandidate(stock({ score: 75, evidence: [{ endpoint: '/x', field: 'gt_score', value: 75 }], updatedAt: t0 + MIN }));
    const after = h.ctx.store.getCandidate(`stock:${AVA}`)!;
    expect(after.score).toBe(75);
    expect(ev(after, 'gt_score')).toBe(75);
    expect(ev(after, OHLCV_FIELDS.count)).toBe(24);
    expect(after.evidence.filter((e) => e.field === OHLCV_FIELDS.count)).toHaveLength(1);
    expect(await refreshCandles(h.ctx, [after], t0 + 2 * MIN)).toBe(0); // still fresh: no refetch
    expect(h.calls).toHaveLength(1);
  });

  it('an empty candle list (brand-new pool) is written as an explicit note, not a crash', async () => {
    const h = makeHarness({ [OHLCV]: { data: { attributes: { ohlcv_list: [] } } } });
    h.ctx.store.upsertCandidate(stock());
    await refreshCandles(h.ctx, [stock()]);
    const after = h.ctx.store.getCandidate(`stock:${AVA}`)!;
    expect(ev(after, OHLCV_FIELDS.count)).toBe(0);
    expect(ev(after, OHLCV_FIELDS.sparse)).toBe(true);
    expect(ev(after, OHLCV_FIELDS.fromHighPct)).toBeNull();
    expect(String(ev(after, 'ohlcv.note'))).toMatch(/no candles returned/);
    expect(entryMetrics(after).candleFromHighPct).toBeNull();
  });

  it('no pool: a note and no call; perps are skipped; a non-verified candidate is not written', async () => {
    const h = makeHarness({ [OHLCV]: fixture('ohlcv') });
    const noPool = stock({ id: 'spot:NOPOOL', kind: 'spot', pool: null });
    const perp = stock({ id: 'perp:SOL-PERP', kind: 'perp', pool: null, mint: null });
    const rejected = stock({ id: 'stock:GONE', status: 'rejected' });
    for (const c of [noPool, perp, rejected]) h.ctx.store.upsertCandidate(c);
    expect(await refreshCandles(h.ctx, [noPool, perp, rejected])).toBe(0);
    expect(h.calls).toEqual([]);
    expect(String(ev(h.ctx.store.getCandidate('spot:NOPOOL'), 'ohlcv.note'))).toBe('no pool address known: candles unavailable');
    expect(h.ctx.store.getCandidate('perp:SOL-PERP')!.evidence.some((e) => e.field.startsWith('ohlcv.'))).toBe(false);
    expect(h.ctx.store.getCandidate('stock:GONE')!.evidence.some((e) => e.field.startsWith('ohlcv.'))).toBe(false);
  });

  it('a failed read is written as unavailable; a 429 stops the round', async () => {
    const other = 'HGQRUYv2jJ3ZgPJmTWcYxQEvLJqaEwyPfUe6hvLYLm8Y';
    const h = makeHarness({ [OHLCV]: 404, [`/onchain/networks/solana/pools/${other}/ohlcv/minute`]: 429 });
    const a = stock();
    const b = stock({ id: 'stock:B', pool: other });
    const c = stock({ id: 'stock:C', pool: other });
    for (const x of [a, b, c]) h.ctx.store.upsertCandidate(x);
    expect(await refreshCandles(h.ctx, [a, b, c])).toBe(2);
    expect(String(ev(h.ctx.store.getCandidate(a.id), 'ohlcv.note'))).toMatch(/^candles unavailable: CoinGecko 404/);
    expect(h.ctx.store.getCandidate('stock:B')!.evidence.some((e) => e.field.startsWith('ohlcv.'))).toBe(false); // retried next tick
    expect(h.logs.some((l) => l.includes('rate limited'))).toBe(true);
  });
});

describe('shared rate limiter', () => {
  it('candle reads wait behind exits when the bucket is empty, and both are counted', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const f = (async (input: URL | string) => {
      order.push(new URL(String(input)).pathname);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const store = new Store(':memory:');
    // 60/min: a 10-call burst that refills one call a second. Drain it, then queue a candle read before an exit read.
    const cfg = loadConfig({ COINGECKO_API_KEY: 'k', COINGECKO_API_TIER: 'pro', COINGECKO_CALLS_PER_MIN: '60', LLM_API_KEY: 'x' });
    const cg = new CoinGecko(cfg, store, f);
    for (let i = 0; i < 10; i++) await cg.get('/first', {}, 'discovery');
    const candles = cg.get(`/onchain/networks/solana/pools/${AVA_POOL}/ohlcv/minute`, {}, 'candles');
    const exits = cg.get('/onchain/simple/networks/solana/token_price/' + AVA, {}, 'exits');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(order).toHaveLength(11); // one token: the exit read went first
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([candles, exits]);
    cg.stop();
    expect(order.slice(9).map((p) => p.replace('/api/v3', ''))).toEqual([
      '/first',
      `/onchain/simple/networks/solana/token_price/${AVA}`,
      `/onchain/networks/solana/pools/${AVA_POOL}/ohlcv/minute`,
    ]);
    expect(store.callsToday()).toContainEqual({ endpoint: COUNTED, calls: 1 });
  });
});
