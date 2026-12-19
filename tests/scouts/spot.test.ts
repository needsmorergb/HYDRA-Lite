import { beforeEach, describe, expect, it } from 'vitest';
import { spotDiscoveryTick, spotVerifyTick } from '../../src/scouts/index.js';
import { AVA, AVA_POOL, fixture, info, makeHarness, type Harness } from './harness.js';
import type { Candidate } from '../../src/types.js';

const NET = '/onchain/networks/solana';
/** Mints from the real established-lane capture (fixtures/established.json). */
const BIRB = 'G7vQWurMkMMm2dU3iZpXYFTHT9Biio4F4gZCrwFpKNwG';
const SPYX = 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W';
const pro = {
  [`${NET}/trending_pools`]: fixture('trending_pools'),
  [`${NET}/new_pools`]: fixture('new_pools'),
  '/onchain/pools/megafilter': fixture('megafilter'),
  [`${NET}/tokens/${AVA}/info`]: info(),
  [`${NET}/tokens/${AVA}/top_holders`]: fixture('top_holders'),
  [`${NET}/tokens/${AVA}/top_traders`]: fixture('top_traders'),
  [`${NET}/pools/${AVA_POOL}/trades`]: fixture('trades'),
};

describe('spot discovery', () => {
  it('writes the non-quote token of each pool as a new spot candidate with evidence', async () => {
    const h = makeHarness(pro);
    await spotDiscoveryTick(h.ctx); // first source: trending 5m
    const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    expect(c).toMatchObject({ kind: 'spot', status: 'new', source: 'spot-discovery', mint: AVA, pool: AVA_POOL, symbol: 'AVA' });
    expect(c.liquidityUsd).toBeCloseTo(869533.88, 1);
    expect(c.priceUsd).toBeGreaterThan(0);
    expect(c.score).toBeGreaterThan(0);
    expect(c.evidence.find((e) => e.field === 'reserve_in_usd')).toMatchObject({ endpoint: `${NET}/trending_pools`, value: expect.any(Number) });
    expect(h.ctx.store.listCandidates({ kind: 'spot' })).toHaveLength(5);
    expect(h.calls).toHaveLength(1);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'candidate_found')).toBe(true);
  });

  it('handles quote/base inversion and skips SOL/USDC pairs', async () => {
    const doc = fixture('trending_pools');
    const sol = doc.included.find((i: any) => i.attributes.address === 'So11111111111111111111111111111111111111112');
    const first = doc.data[0];
    // invert the first pool: SOL becomes base, AVA becomes quote
    const b = first.relationships.base_token.data;
    first.relationships.base_token.data = first.relationships.quote_token.data;
    first.relationships.quote_token.data = b;
    first.attributes.quote_token_price_usd = '0.0066';
    // a SOL/USDC pool must be skipped entirely
    const usdc = { id: 'solana_EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', type: 'token', attributes: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', name: 'USD Coin' } };
    doc.included.push(usdc);
    const stable = structuredClone(doc.data[1]);
    stable.id = 'solana_stablepool';
    stable.relationships.base_token.data = { id: sol.id, type: 'token' };
    stable.relationships.quote_token.data = { id: usdc.id, type: 'token' };
    doc.data.push(stable);
    const h = makeHarness({ [`${NET}/trending_pools`]: doc });
    await spotDiscoveryTick(h.ctx);
    const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    expect(c.mint).toBe(AVA);
    expect(c.priceUsd).toBeCloseTo(0.0066, 6);
    expect(h.ctx.store.getCandidate('spot:So11111111111111111111111111111111111111112')).toBeNull();
    expect(h.ctx.store.listCandidates({ kind: 'spot' }).every((x) => x.mint !== 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')).toBe(true);
  });

  it('keeps one row per mint, leaves a fresh verdict alone, requeues a stale one', async () => {
    const h = makeHarness(pro, 'demo');
    await spotDiscoveryTick(h.ctx);
    const base = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    h.ctx.store.upsertCandidate({ ...base, status: 'verified', score: 77, updatedAt: Date.now() - 10 * 60_000 });
    await spotDiscoveryTick(h.ctx); // source 2 (new_pools) has no AVA; rerun trending later
    await spotDiscoveryTick(h.ctx); // trending 1h
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)).toMatchObject({ status: 'verified', score: 77 });
    h.ctx.store.upsertCandidate({ ...base, status: 'rejected', rejectReason: 'x', updatedAt: Date.now() - 61 * 60_000, firstSeenAt: 123 });
    await spotDiscoveryTick(h.ctx); // trending 5m again
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)).toMatchObject({ status: 'new', rejectReason: null, firstSeenAt: 123 });
    expect(h.ctx.store.listCandidates({ kind: 'spot', limit: 100 }).filter((c) => c.mint === AVA)).toHaveLength(1);
  });

  it('demo tier never calls the pro-only megafilter lanes; pro rotates through both', async () => {
    const demo = makeHarness(pro, 'demo');
    for (let i = 0; i < 6; i++) await spotDiscoveryTick(demo.ctx);
    expect(demo.calls.some((p) => p.includes('megafilter'))).toBe(false);
    const p = makeHarness(pro, 'pro');
    for (let i = 0; i < 5; i++) await spotDiscoveryTick(p.ctx); // established (tick 2) + megafilter (tick 5)
    expect(p.calls.filter((x) => x.includes('megafilter'))).toHaveLength(2);
  });

  it('sends config-derived megafilter minimums', async () => {
    let seen: URL | null = null;
    const h = makeHarness({ ...pro, '/onchain/pools/megafilter': (u: URL) => ((seen = u), fixture('megafilter')) }, 'pro', { MIN_LIQUIDITY_USD: '31000' });
    for (let i = 0; i < 5; i++) await spotDiscoveryTick(h.ctx); // megafilter is 5th on pro
    expect(seen!.searchParams.get('reserve_in_usd_min')).toBe('31000');
    expect(seen!.searchParams.get('networks')).toBe('solana');
    expect(seen!.searchParams.get('checks')).toBe('good_gt_score');
    expect(seen!.searchParams.get('sort')).toBe('h6_trending');
  });

  it('established lane: pro-only, second in rotation, exact params and no GT check', async () => {
    const seen: URL[] = [];
    const h = makeHarness({ ...pro, '/onchain/pools/megafilter': (u: URL) => (seen.push(u), fixture('established')) }, 'pro');
    await spotDiscoveryTick(h.ctx);
    await spotDiscoveryTick(h.ctx);
    expect(h.calls).toEqual([`${NET}/trending_pools`, '/onchain/pools/megafilter']);
    expect(Object.fromEntries(seen[0]!.searchParams)).toEqual({
      networks: 'solana',
      include: 'base_token,quote_token',
      sort: 'h24_tx_count_desc',
      reserve_in_usd_min: '250000',
      h24_volume_usd_min: '500000',
      pool_created_hour_min: '24',
      fdv_usd_max: '300000000',
      tx_count_min: '2000',
      tx_count_duration: '24h',
    });
    expect(seen[0]!.searchParams.has('checks')).toBe(false);
    expect(h.logs.some((l) => /^spot-discovery: established: \d+ candidates, \d+ written/.test(l))).toBe(true);
    // the liquidity floor follows LIQUID_TIER_USD
    const tuned = makeHarness({ ...pro, '/onchain/pools/megafilter': (u: URL) => (seen.push(u), fixture('established')) }, 'pro', { LIQUID_TIER_USD: '400000' });
    await spotDiscoveryTick(tuned.ctx);
    await spotDiscoveryTick(tuned.ctx);
    expect(seen[1]!.searchParams.get('reserve_in_usd_min')).toBe('400000');
    // demo: established never runs, second slot is new_pools
    const demo = makeHarness(pro, 'demo');
    await spotDiscoveryTick(demo.ctx);
    await spotDiscoveryTick(demo.ctx);
    expect(demo.calls).toEqual([`${NET}/trending_pools`, `${NET}/new_pools`]);
  });

  it('new_pools drops pools under MIN_LIQUIDITY_USD or with no reserve before they become candidates', async () => {
    const doc = fixture('new_pools');
    const reserves = [null, '24999.99', '25000', '', '66494.9252'];
    doc.data.forEach((p: any, i: number) => (p.attributes.reserve_in_usd = reserves[i]));
    const mints: string[] = doc.data.map((p: any) => p.relationships.base_token.data.id.replace(/^solana_/, ''));
    const h = makeHarness({ [`${NET}/trending_pools`]: { data: [], included: [] }, [`${NET}/new_pools`]: doc }, 'demo');
    await spotDiscoveryTick(h.ctx); // trending 5m (empty)
    await spotDiscoveryTick(h.ctx); // new_pools
    const kept = h.ctx.store.listCandidates({ kind: 'spot', limit: 100 }).map((c) => c.mint).sort();
    expect(kept).toEqual([mints[2], mints[4]].sort());
    expect(h.logs).toContain('spot-discovery: new_pools: 2 candidates, 2 written, 3 under floor');
    // nothing under the floor reaches verify
    h.calls.length = 0;
    await spotVerifyTick(h.ctx);
    expect(h.calls.filter((p) => p.endsWith('/info'))).toHaveLength(2);
  });

  it('records pool_created_at and 24h transactions as evidence', async () => {
    const h = makeHarness({ ...pro, '/onchain/pools/megafilter': fixture('established') }, 'pro');
    await spotDiscoveryTick(h.ctx);
    await spotDiscoveryTick(h.ctx);
    const doc = fixture('established');
    const pool = doc.data.find((p: any) => p.relationships.base_token.data.id === `solana_${BIRB}`);
    const c = h.ctx.store.getCandidate(`spot:${BIRB}`)!;
    const ev = (f: string) => c.evidence.find((e) => e.field === f);
    expect(ev('pool_created_at')).toMatchObject({ endpoint: '/onchain/pools/megafilter', value: pool.attributes.pool_created_at });
    expect(ev('transactions.h24')).toMatchObject({ endpoint: '/onchain/pools/megafilter', value: pool.attributes.transactions.h24.buys + pool.attributes.transactions.h24.sells });
    expect(typeof ev('pool_created_at')!.value).toBe('string');
    // the fields the shared GT floor reads keep their names
    expect(ev('transactions.h1.buys')!.value).toBe(pool.attributes.transactions.h1.buys);
    expect(ev('transactions.h1.sells')!.value).toBe(pool.attributes.transactions.h1.sells);
  });

  it('skips a mint the stock scout already holds as stock:<mint>', async () => {
    const h = makeHarness({ ...pro, '/onchain/pools/megafilter': fixture('established') }, 'pro');
    const now = Date.now();
    const stock: Candidate = {
      id: `stock:${SPYX}`, kind: 'stock', symbol: 'SPYx', name: 'SP500 xStock', mint: SPYX, pool: null, perpMarket: null,
      priceUsd: null, liquidityUsd: null, volume24hUsd: null, status: 'verified', rejectReason: null, score: 50,
      evidence: [], source: 'stocks', firstSeenAt: now, updatedAt: now,
    };
    h.ctx.store.upsertCandidate(stock);
    await spotDiscoveryTick(h.ctx);
    await spotDiscoveryTick(h.ctx); // established: SPYx is in the capture
    expect(h.ctx.store.getCandidate(`spot:${SPYX}`)).toBeNull();
    expect(h.ctx.store.getCandidate(`spot:${BIRB}`)).not.toBeNull();
    expect(h.ctx.store.getCandidate(`stock:${SPYX}`)).toMatchObject({ status: 'verified', source: 'stocks' });
    expect(h.logs.some((l) => l.includes('established:') && l.endsWith(', 1 stock skipped'))).toBe(true);
  });

  it('skips the rest of the tick on 429', async () => {
    const h = makeHarness({ [`${NET}/trending_pools`]: 429 });
    await spotDiscoveryTick(h.ctx);
    expect(h.ctx.store.listCandidates()).toHaveLength(0);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'rate_limited')).toBe(true);
  });
});

async function seeded(routes: Record<string, unknown>, tier: 'pro' | 'demo' = 'pro', env: Record<string, string> = {}) {
  const h = makeHarness({ ...pro, ...routes }, tier, env);
  await spotDiscoveryTick(h.ctx); // writes the 5 candidates, AVA scores highest
  h.calls.length = 0;
  return h;
}

describe('spot verify', () => {
  beforeEach(() => undefined);

  it('verifies a clean coin on pro using info, top holders and trades (top traders no longer polled)', async () => {
    const h = await seeded({});
    await spotVerifyTick(h.ctx);
    const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    expect(c.status).toBe('verified');
    expect(c.source).toBe('spot-verify');
    expect(c.score).toBeGreaterThan(40);
    expect(c.evidence.find((e) => e.field === 'traders_with_positive_realized_pnl')).toBeUndefined();
    expect(h.calls.some((p) => p.includes('top_traders'))).toBe(false);
    expect(c.evidence.find((e) => e.field === 'recent_trades.buy_count')?.value).toEqual(expect.any(Number));
    expect(c.evidence.find((e) => e.field === 'gt_score')?.value).toBeCloseTo(75.45, 1);
    // AVA: info + top holders by mint, trades by pool. The other 4 'new' candidates have no info route, so they 404
    // and are rejected as no_token_info.
    expect(h.calls.filter((p) => p.includes(AVA))).toHaveLength(2);
    expect(h.calls.filter((p) => p.includes(AVA_POOL))).toHaveLength(1);
  });

  it('demo tier makes only the info call per candidate', async () => {
    const h = await seeded({}, 'demo');
    await spotVerifyTick(h.ctx);
    expect(h.calls.filter((p) => p.includes(AVA))).toHaveLength(1);
    expect(h.calls.some((p) => p.includes('top_holders') || p.includes('top_traders') || p.includes('/trades'))).toBe(false);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.status).toBe('verified');
  });

  const cases: [string, Record<string, unknown>, number, string][] = [
    ['mint authority not revoked', { mint_authority: 'yes' }, 30, 'mint_authority_active'],
    ['mint authority an address', { mint_authority: 'AbCdEf1111111111111111111111111111111111111' }, 30, 'mint_authority_active'],
    ['freeze authority not revoked', { freeze_authority: 'yes' }, 30, 'freeze_authority_active'],
    ['freeze authority unreported', { freeze_authority: null }, 30, 'freeze_authority_unknown'],
    ['low GT score', { gt_score: 20 }, 30, 'gt_score_low'],
    ['concentrated top 10', {}, 61, 'top10_concentrated'],
    ['honeypot', { is_honeypot: true }, 30, 'honeypot'],
  ];
  for (const [label, over, top10, code] of cases) {
    it(`rejects: ${label}`, async () => {
      const h = await seeded({ [`${NET}/tokens/${AVA}/info`]: info(over, top10) });
      await spotVerifyTick(h.ctx);
      const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
      expect(c.status).toBe('rejected');
      expect(c.rejectReason).toMatch(new RegExp(`^${code}: `));
      // a rejection on info skips the pro-only calls
      expect(h.calls.some((p) => p.includes(`${AVA}/top_holders`))).toBe(false);
    });
  }

  it('rejects below MIN_LIQUIDITY_USD', async () => {
    const h = await seeded({}, 'pro', { MIN_LIQUIDITY_USD: '900000' });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toMatch(/^low_liquidity: /);
  });

  it('honors MIN_GT_SCORE from config', async () => {
    // AVA (~$870k, ~2.5k h1 txns) is liquid-tier by default; lift LIQUID_TIER_USD so the strict floor applies.
    const h = await seeded({}, 'pro', { MIN_GT_SCORE: '80', LIQUID_TIER_USD: '1000000' });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toBe('gt_score_low: gt_score=75.449512987013 < 80 (strict tier)');
  });

  it('honors MIN_GT_SCORE_LIQUID from config', async () => {
    const h = await seeded({}, 'pro', { MIN_GT_SCORE: '90', MIN_GT_SCORE_LIQUID: '78' });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toBe('gt_score_low: gt_score=75.449512987013 < 78 (liquid tier)');
  });

  it('verifies at most 5 per tick, highest score first', async () => {
    const h = await seeded({});
    const top = h.ctx.store.listCandidates({ kind: 'spot', limit: 100 }).sort((a, b) => b.score - a.score)[0]!;
    await spotVerifyTick(h.ctx);
    const calls = h.calls.filter((p) => p.endsWith('/info'));
    expect(calls.length).toBe(5);
    expect(calls[0]).toContain(top.mint!);
  });

  it('stops the tick on 429 and leaves the rest as new', async () => {
    const h = await seeded({ [`${NET}/tokens/`]: 429 });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.listCandidates({ kind: 'spot', status: 'new' })).toHaveLength(5);
    expect(h.calls.filter((p) => p.endsWith('/info'))).toHaveLength(1);
    expect(h.ctx.store.recentEvents().some((e) => e.kind === 'rate_limited')).toBe(true);
  });

  it('rejects a token CoinGecko has no info for', async () => {
    const h = await seeded({ [`${NET}/tokens/${AVA}/info`]: 404 });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toMatch(/^no_token_info: /);
  });

  describe('shared GT floor (gtFloor) on the scout screen', () => {
    /** AVA re-shaped into a GIGA-like coin: GT 47.5, top-10 38%, authorities revoked, liquid-tier pool numbers. */
    async function giga(o: { liq?: number; turnover?: number; tx1h?: number; gt?: number } = {}): Promise<{ h: Harness; c: Candidate }> {
      const liq = o.liq ?? 934_000;
      const tx = o.tx1h ?? 120;
      const h = await seeded({ [`${NET}/tokens/${AVA}/info`]: info({ gt_score: o.gt ?? 47.5, mint_authority: 'no', freeze_authority: 'no' }, 38) });
      const base = h.ctx.store.getCandidate(`spot:${AVA}`)!;
      const evidence = base.evidence.map((e) =>
        e.field === 'transactions.h1.buys' ? { ...e, value: Math.ceil(tx / 2) } : e.field === 'transactions.h1.sells' ? { ...e, value: Math.floor(tx / 2) } : e,
      );
      h.ctx.store.upsertCandidate({ ...base, liquidityUsd: liq, volume24hUsd: liq * (o.turnover ?? 0.2), evidence });
      await spotVerifyTick(h.ctx);
      return { h, c: h.ctx.store.getCandidate(`spot:${AVA}`)! };
    }

    it('verifies a GIGA-like liquid coin at GT 47.5', async () => {
      const { c } = await giga();
      expect(c.status).toBe('verified');
      expect(c.evidence.find((e) => e.field === 'gt_score')?.value).toBe(47.5);
    });

    const strict: [string, Parameters<typeof giga>[0]][] = [
      ['liquidity $200k', { liq: 200_000 }],
      ['50 txns in the last hour', { tx1h: 50 }],
      ['24h volume 5% of liquidity', { turnover: 0.05 }],
    ];
    for (const [label, o] of strict) {
      it(`rejects the same coin gt_score_low at ${label} (strict tier)`, async () => {
        const { c } = await giga(o);
        expect(c.status).toBe('rejected');
        expect(c.rejectReason).toBe('gt_score_low: gt_score=47.5 < 50 (strict tier)');
      });
    }

    it('rejects a liquid coin at GT 39', async () => {
      const { c } = await giga({ gt: 39 });
      expect(c.status).toBe('rejected');
      expect(c.rejectReason).toBe('gt_score_low: gt_score=39 < 40 (liquid tier)');
    });

    it('still verifies a thin coin at GT 55 on the strict floor', async () => {
      const { c } = await giga({ gt: 55, liq: 30_000, tx1h: 10 });
      expect(c.status).toBe('verified');
    });
  });
});
