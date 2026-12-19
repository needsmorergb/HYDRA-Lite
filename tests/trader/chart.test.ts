import { afterEach, describe, expect, it, vi } from 'vitest';
import { chartCheck } from '../../src/cage/chart.js';
import { checkProposal } from '../../src/cage/index.js';
import { candleEvidence, ohlcvPath, summarize } from '../../src/scouts/candles.js';
import type { Candidate, Evidence, Proposal } from '../../src/types.js';
import { cand, candlesFrom, chartRows, HEALTHY_CLOSES, setup } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const GT: Evidence = { endpoint: '/onchain/networks/solana/tokens/{addr}/info', field: 'gt_score', value: 80 };
const withRows = (rows: Evidence[], extra: Evidence[] = []): Candidate => cand({ evidence: [GT, ...rows, ...extra] });
const chart = (closes: number[], opts?: Parameters<typeof candlesFrom>[3], shape?: Parameters<typeof candlesFrom>[2]) => {
  const now = Date.now();
  return withRows(chartRows(candlesFrom(closes, now, shape, opts), now));
};
const check = (c: Candidate) => chartCheck(c, Date.now());

/** +0.3% a candle with a few -0.1% blips and hairline wicks: the bot-ramp shape of the farm coins we held. */
const STAIRCASE = Array.from({ length: 24 }, (_, i) => 1 * 1.003 ** i * (i % 6 === 5 ? 0.996 : 1));
const SPIKE_AND_DUMP = [1, 1.1, 1.3, 1.6, 2.0, 1.9, 1.7, 1.5, 1.4, 1.35, 1.3, 1.32, 1.3, 1.28, 1.3, 1.27, 1.25, 1.26, 1.24, 1.25, 1.23, 1.24, 1.22, 1.23];
const PUMP_THEN_SLIDE = [1, 1.05, 1.1, 1.15, 1.2, 1.25, 1.3, 1.35, 1.4, 1.45, 1.5, 1.48, 1.46, 1.44, 1.45, 1.43, 1.41, 1.39, 1.37, 1.35, 1.33, 1.31, 1.29, 1.25];
const SLOW_BLEED = [1.0, 0.995, 1.0, 0.99, 0.985, 0.99, 0.98, 0.975, 0.98, 0.97, 0.965, 0.97, 0.96, 0.955, 0.96, 0.95, 0.945, 0.95, 0.94, 0.935, 0.93, 0.932, 0.925, 0.92];
const PULLBACK = [1.0, 1.03, 1.02, 1.06, 1.09, 1.07, 1.11, 1.14, 1.12, 1.16, 1.2, 1.18, 1.23, 1.27, 1.25, 1.3, 1.27, 1.24, 1.21, 1.19, 1.17, 1.18, 1.2, 1.21];

describe('chart rails: clean charts pass', () => {
  it('a healthy uptrend with real red pullback candles passes', () => {
    expect(check(chart(HEALTHY_CLOSES))).toBeNull();
  });
  it('a healthy pullback (-7% off the high) that is bouncing passes', () => {
    expect(check(chart(PULLBACK))).toBeNull();
  });
});

describe('chart rails: farm tokens', () => {
  it('chart_farm: a one-way staircase with no real red candle', () => {
    const r = check(chart(STAIRCASE, { wick: 0.002 }));
    expect(r?.code).toBe('chart_farm');
    expect(r?.detail).toMatch(/staircase/);
  });
  it('chart_farm: recent trades averaging cents are bot volume, even on a clean chart', () => {
    const trades: Evidence[] = [
      { endpoint: '/x', field: 'recent_trades.buy_count', value: 227 },
      { endpoint: '/x', field: 'recent_trades.sell_count', value: 73 },
      { endpoint: '/x', field: 'recent_trades.buy_usd', value: 180.85 },
      { endpoint: '/x', field: 'recent_trades.sell_usd', value: 0.83 },
    ];
    const now = Date.now();
    const r = check(withRows(chartRows(candlesFrom(HEALTHY_CLOSES, now), now), trades));
    expect(r?.code).toBe('chart_farm');
    expect(r?.detail).toMatch(/300 recent trades average \$0\.61/);
  });
  it('normal trade sizes on the same clean chart pass', () => {
    const trades: Evidence[] = [
      { endpoint: '/x', field: 'recent_trades.buy_count', value: 200 },
      { endpoint: '/x', field: 'recent_trades.sell_count', value: 100 },
      { endpoint: '/x', field: 'recent_trades.buy_usd', value: 18_000 },
      { endpoint: '/x', field: 'recent_trades.sell_usd', value: 12_000 },
    ];
    const now = Date.now();
    expect(check(withRows(chartRows(candlesFrom(HEALTHY_CLOSES, now), now), trades))).toBeNull();
  });
});

describe('chart rails: dumps, bleeds, distribution', () => {
  it('chart_dump: spike-and-dump, far under the 2h high', () => {
    const r = check(chart(SPIKE_AND_DUMP));
    expect(r?.code).toBe('chart_dump');
    expect(r?.detail).toMatch(/under the 2h high \(limit -25%\)/);
  });
  it('chart_dump: 15%+ under the high and still sliding', () => {
    const r = check(chart(PUMP_THEN_SLIDE));
    expect(r?.code).toBe('chart_dump');
    expect(r?.detail).toMatch(/still falling/);
  });
  it('chart_bleed: slow lower-high bleed with most of the last 6 candles red', () => {
    const r = check(chart(SLOW_BLEED));
    expect(r?.code).toBe('chart_bleed');
    expect(r?.detail).toMatch(/only 1 of the last 6 candles green/);
  });
  it('chart_distribution: heavy upper wicks on fading volume', () => {
    const blowoff = (i: number, k: { o: number; c: number }) => (i >= 21 ? { h: Math.max(k.o, k.c) * 1.025, v: 300 } : {});
    const r = check(chart(HEALTHY_CLOSES, undefined, blowoff));
    expect(r?.code).toBe('chart_distribution');
    expect(r?.detail).toMatch(/volume fading/);
    // The same wicks on rising volume are below the any-volume bar: buyers are still absorbing.
    const absorbed = (i: number, k: { o: number; c: number }) => (i >= 21 ? { h: Math.max(k.o, k.c) * 1.025, v: 3000 } : {});
    expect(check(chart(HEALTHY_CLOSES, undefined, absorbed))).toBeNull();
  });
});

describe('chart rails: no blind entries', () => {
  it('chart_unseen: candles never read', () => {
    expect(check(withRows([]))?.code).toBe('chart_unseen');
  });
  it('chart_unseen: the read failed (the note says why)', () => {
    const s = summarize([], Date.now());
    s.note = 'candles unavailable: CoinGecko 500 on /onchain/...';
    const r = check(withRows(candleEvidence(ohlcvPath('POOL'), s, Date.now())));
    expect(r).toEqual({ code: 'chart_unseen', detail: 'candles unavailable: CoinGecko 500 on /onchain/...' });
  });
  it('chart_unseen: sparse (fewer than 6 candles)', () => {
    const r = check(chart(HEALTHY_CLOSES.slice(0, 4)));
    expect(r).toEqual({ code: 'chart_unseen', detail: 'only 4 candles (need 6)' });
  });
  it('chart_unseen: candle rows read too long ago, or no trade for 15+ min', () => {
    const now = Date.now();
    const old = check(withRows(chartRows(candlesFrom(HEALTHY_CLOSES, now), now, now - 20 * 60_000)));
    expect(old?.detail).toMatch(/last read 20 min ago/);
    const quiet = check(withRows(chartRows(candlesFrom(HEALTHY_CLOSES, now - 30 * 60_000), now)));
    expect(quiet?.code).toBe('chart_unseen');
    expect(quiet?.detail).toMatch(/no live trading/);
  });
});

describe('chart rails in the cage', () => {
  const prop = (c: Candidate): Proposal => ({
    id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 40, reason: 'x', positionId: null, createdAt: Date.now(),
  });

  it('refuses a farm chart before any price or quote call', async () => {
    const { ctx } = setup();
    const c = chart(STAIRCASE, { wick: 0.002 });
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'chart_farm', sizeUsd: 0 });
    expect(ctx.store.callsToday()).toEqual([]);
  });

  it('only gates spot: a Tokenized Stock without candles is not chart-refused', async () => {
    const { ctx } = setup({ STOCKS_FROZEN: 'false' });
    const c = cand({ id: 'stock:x', kind: 'stock', evidence: [GT] });
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v.code).toBe('ok');
  });
});
