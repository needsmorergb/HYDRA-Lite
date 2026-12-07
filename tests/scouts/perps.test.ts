import { beforeEach, describe, expect, it } from 'vitest';
import { resetDerivativesCache } from '../../src/scouts/derivatives.js';
import { perpsTick } from '../../src/scouts/index.js';
import { perpScore, resetPerpsState, SOLANA_PERP_COINS } from '../../src/scouts/perps.js';
import { fixture, makeHarness } from './harness.js';

const solTicker = (over: Record<string, unknown>) => ({
  market: 'Drift Protocol', symbol: 'SOL-PERP', index_id: 'SOL', coin_id: 'solana', rwa_id: null, exchange_id: 'drift_protocol', price: '140',
  contract_type: 'perpetual', index: 140, basis: 0.1, spread: 0.02, funding_rate: 0.05, open_interest: 1_000_000, volume_24h: 5_000_000, ...over,
});

describe('perps scout', () => {
  beforeEach(() => {
    resetDerivativesCache();
    resetPerpsState();
  });

  it('writes verified perp candidates for watched coins from the real /derivatives shape', async () => {
    const h = makeHarness({ '/derivatives/exchanges/list': fixture('dexlist'), '/derivatives': fixture('derivatives') });
    await perpsTick(h.ctx);
    const perps = h.ctx.store.listCandidates({ kind: 'perp', limit: 100 });
    expect(perps.length).toBeGreaterThan(0);
    for (const p of perps) {
      expect(p).toMatchObject({ kind: 'perp', status: 'verified', mint: null, source: 'perps' });
      expect(p.perpMarket).toMatch(/@/);
      expect(p.id).toBe(`perp:${p.perpMarket}`);
      expect(SOLANA_PERP_COINS).toContain(p.symbol);
      expect(p.evidence.find((e) => e.field === 'funding_rate')?.endpoint).toBe('/derivatives');
    }
    const sol = perps.find((p) => p.symbol === 'SOL')!;
    expect(sol.perpMarket).toBe('SOLUSDT@binance_futures'); // deepest venue when no Solana venue lists it
  });

  it('prefers a Solana venue over a deeper one, and reads the venue list once a day', async () => {
    const rows = [...fixture('derivatives'), solTicker({})];
    const h = makeHarness({ '/derivatives/exchanges/list': fixture('dexlist'), '/derivatives': rows });
    await perpsTick(h.ctx);
    expect(h.ctx.store.getCandidate('perp:SOL-PERP@drift_protocol')).toMatchObject({ symbol: 'SOL', perpMarket: 'SOL-PERP@drift_protocol' });
    expect(h.ctx.store.getCandidate('perp:SOLUSDT@binance_futures')).toBeNull();
  });

  it('computes OI change against the previous snapshot and scores extreme funding', async () => {
    let oi = 1_000_000;
    const h = makeHarness({ '/derivatives/exchanges/list': fixture('dexlist'), '/derivatives': () => [solTicker({ open_interest: oi })] });
    await perpsTick(h.ctx);
    const first = h.ctx.store.getCandidate('perp:SOL-PERP@drift_protocol')!;
    expect(first.evidence.find((e) => e.field === 'open_interest_change_pct_since_last_tick')?.value).toBeNull();
    resetDerivativesCache(true);
    oi = 1_100_000;
    await perpsTick(h.ctx);
    const second = h.ctx.store.getCandidate('perp:SOL-PERP@drift_protocol')!;
    expect(second.evidence.find((e) => e.field === 'open_interest_change_pct_since_last_tick')?.value).toBeCloseTo(10, 3);
    expect(second.score).toBeGreaterThan(first.score);
    expect(second.firstSeenAt).toBe(first.firstSeenAt);
    expect(h.calls.filter((p) => p === '/derivatives/exchanges/list')).toHaveLength(1);
  });

  it('scores: extreme funding outranks calm', () => {
    expect(perpScore(0.08, null, 0, false)).toBeGreaterThan(perpScore(0.001, null, 0, false));
    expect(perpScore(0, null, null, true)).toBe(10);
  });

  it('skips the tick on 429', async () => {
    const h = makeHarness({ '/derivatives/exchanges/list': fixture('dexlist'), '/derivatives': 429 });
    await perpsTick(h.ctx);
    expect(h.ctx.store.listCandidates()).toHaveLength(0);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'rate_limited')).toBe(true);
  });
});
