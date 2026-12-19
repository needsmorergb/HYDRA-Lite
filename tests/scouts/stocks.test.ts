import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDerivativesCache } from '../../src/scouts/derivatives.js';
import { stocksTick } from '../../src/scouts/index.js';
import { FROZEN_MAP_TTL_MS, isStockMint } from '../../src/scouts/stocks.js';
import { fixture, makeHarness } from './harness.js';

const NET = '/onchain/networks/solana';
const TSLA = 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB';
const NVDA = 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKzUmNuEhc';

/** tokens/multi response for the two stocks, built from the real AVA capture (reserve overridden per mint). */
function multi(liq: Record<string, number>) {
  return (url: URL) => {
    const addrs = decodeURIComponent(url.pathname.split('/').pop()!).split(',');
    const doc = fixture('tokens_multi');
    const tmpl = doc.data[0];
    const pool = doc.included[0];
    const data: any[] = [];
    const included: any[] = [];
    for (const a of addrs) {
      if (!(a in liq)) continue; // unknown to GeckoTerminal
      const t = structuredClone(tmpl);
      t.id = `solana_${a}`;
      t.attributes.address = a;
      t.attributes.symbol = a === TSLA ? 'TSLAx' : 'NVDAx';
      t.attributes.name = a === TSLA ? 'Tesla xStock' : 'NVIDIA xStock';
      t.attributes.price_usd = a === TSLA ? '404' : '150';
      t.attributes.volume_usd = { h24: String(liq[a]! * 2) };
      const p = structuredClone(pool);
      p.id = `solana_pool_${a.slice(0, 6)}`;
      p.attributes.address = `pool_${a.slice(0, 6)}`;
      p.attributes.reserve_in_usd = String(liq[a]);
      t.relationships.top_pools.data = [{ id: p.id, type: 'pool' }];
      data.push(t);
      included.push(p);
    }
    return { data, included };
  };
}

function routes(liq: Record<string, number>, extra: Record<string, unknown> = {}) {
  return {
    '/rwas/list': fixture('rwas_list'),
    '/rwas/markets': fixture('rwas_markets'),
    '/rwas/tesla': fixture('rwa_tesla'),
    '/rwas/nvidia': fixture('rwa_nvidia'),
    '/derivatives': [],
    [`${NET}/tokens/multi/`]: multi(liq),
    ...extra,
  };
}

/** The pre-freeze scout: stocks open for new entries. */
const LIVE = { STOCKS_FROZEN: 'false' };

describe('stocks scout', () => {
  beforeEach(() => resetDerivativesCache());

  it('maps stocks to Solana mints and writes verified / rejected candidates by liquidity', async () => {
    const h = makeHarness(routes({ [TSLA]: 500_000, [NVDA]: 4_000 }), 'pro', LIVE);
    await stocksTick(h.ctx);
    const t = h.ctx.store.getCandidate(`stock:${TSLA}`)!;
    expect(t).toMatchObject({ kind: 'stock', status: 'verified', source: 'stocks', mint: TSLA, symbol: 'TSLAx', perpMarket: null });
    expect(t.liquidityUsd).toBe(500_000);
    expect(t.pool).toBe('pool_XsDoVf');
    expect(t.score).toBeGreaterThan(0);
    const n = h.ctx.store.getCandidate(`stock:${NVDA}`)!;
    expect(n.status).toBe('rejected');
    expect(n.rejectReason).toMatch(/^low_liquidity: /);
  });

  it('records the premium against the tokenized market and the underlying perp index as evidence', async () => {
    const perp = { market: 'Hyperliquid (Futures)', symbol: 'xyz:TSLA', index_id: 'TSLA', rwa_id: 'tesla', exchange_id: 'hyperliquid', price: '400', contract_type: 'perpetual', index: 400, basis: 0, spread: 0.01, funding_rate: 0.001, open_interest: 1e6, volume_24h: 1e7 };
    const h = makeHarness(routes({ [TSLA]: 500_000, [NVDA]: 500_000 }, { '/derivatives': [perp] }), 'pro', LIVE);
    await stocksTick(h.ctx);
    const ev = h.ctx.store.getCandidate(`stock:${TSLA}`)!.evidence;
    expect(ev.find((e) => e.field === 'premium_vs_tokenized_market_pct')?.value).toBeCloseTo(1, 2); // 404 vs 400
    expect(ev.find((e) => e.field === 'premium_vs_underlying_pct')?.value).toBeCloseTo(1, 2);
    expect(ev.find((e) => e.field === 'index (underlying reference price)')?.value).toBe(400);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'price_gap')).toBe(true);
  });

  it('caches the stock to mint map for 24 h (no /rwas/list or /rwas/{id} on the second tick)', async () => {
    const h = makeHarness(routes({ [TSLA]: 500_000, [NVDA]: 500_000 }), 'pro', LIVE);
    await stocksTick(h.ctx);
    expect(h.calls.filter((p) => p === '/rwas/list')).toHaveLength(1);
    expect(h.calls.filter((p) => p === '/rwas/tesla')).toHaveLength(1);
    h.calls.length = 0;
    await stocksTick(h.ctx);
    expect(h.calls.some((p) => p === '/rwas/list' || p === '/rwas/tesla' || p === '/rwas/nvidia')).toBe(false);
    expect(h.calls.filter((p) => p.includes('/tokens/multi/'))).toHaveLength(1);
  });

  it('survives missing reference data and a stock GeckoTerminal does not know', async () => {
    const h = makeHarness(routes({ [TSLA]: 500_000 }, { '/rwas/markets': 500, '/derivatives': 500 }), 'pro', LIVE);
    await stocksTick(h.ctx);
    expect(h.ctx.store.getCandidate(`stock:${TSLA}`)!.status).toBe('verified');
    expect(h.ctx.store.getCandidate(`stock:${NVDA}`)!.rejectReason).toMatch(/^no_onchain_market/);
  });

  it('skips the tick on 429', async () => {
    const h = makeHarness({ '/rwas/list': 429 });
    await stocksTick(h.ctx);
    expect(h.ctx.store.listCandidates()).toHaveLength(0);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'rate_limited')).toBe(true);
  });
});

describe('stocks frozen (default)', () => {
  beforeEach(() => resetDerivativesCache());

  it('keeps only the stock-to-mint map: no tokens/multi, no markets, no derivatives, no candidates', async () => {
    const h = makeHarness(routes({ [TSLA]: 500_000, [NVDA]: 500_000 }));
    expect(h.ctx.cfg.STOCKS_FROZEN).toBe(true);
    await stocksTick(h.ctx);
    expect(h.calls.filter((p) => p === '/rwas/list')).toHaveLength(1);
    expect(h.calls.some((p) => p.includes('/tokens/multi/') || p === '/rwas/markets' || p.startsWith('/derivatives'))).toBe(false);
    expect(h.ctx.store.listCandidates()).toHaveLength(0);
    // The map still classifies stock mints, so a stock never leaks into spot.
    expect(isStockMint(h.ctx.store, TSLA)).toBe(true);
    expect(isStockMint(h.ctx.store, 'So11111111111111111111111111111111111111112')).toBe(false);
  });

  it('refreshes the frozen map weekly, not daily', async () => {
    const h = makeHarness(routes({ [TSLA]: 500_000, [NVDA]: 500_000 }));
    await stocksTick(h.ctx);
    h.calls.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2 * 24 * 3600_000);
      await stocksTick(h.ctx);
      expect(h.calls).toHaveLength(0);
      vi.setSystemTime(Date.now() + FROZEN_MAP_TTL_MS);
      await stocksTick(h.ctx);
      expect(h.calls.filter((p) => p === '/rwas/list')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
