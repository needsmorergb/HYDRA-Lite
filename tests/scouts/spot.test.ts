import { beforeEach, describe, expect, it } from 'vitest';
import { spotDiscoveryTick, spotVerifyTick } from '../../src/scouts/index.js';
import { AVA, AVA_POOL, fixture, info, makeHarness } from './harness.js';

const NET = '/onchain/networks/solana';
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

  it('demo tier never calls the pro-only megafilter; pro rotates through it', async () => {
    const demo = makeHarness(pro, 'demo');
    for (let i = 0; i < 6; i++) await spotDiscoveryTick(demo.ctx);
    expect(demo.calls.some((p) => p.includes('megafilter'))).toBe(false);
    const p = makeHarness(pro, 'pro');
    for (let i = 0; i < 4; i++) await spotDiscoveryTick(p.ctx);
    expect(p.calls.filter((x) => x.includes('megafilter'))).toHaveLength(1);
  });

  it('sends config-derived megafilter minimums', async () => {
    let seen: URL | null = null;
    const h = makeHarness({ ...pro, '/onchain/pools/megafilter': (u: URL) => ((seen = u), fixture('megafilter')) }, 'pro', { MIN_LIQUIDITY_USD: '31000' });
    for (let i = 0; i < 4; i++) await spotDiscoveryTick(h.ctx);
    expect(seen!.searchParams.get('reserve_in_usd_min')).toBe('31000');
    expect(seen!.searchParams.get('networks')).toBe('solana');
    expect(seen!.searchParams.get('checks')).toBe('good_gt_score');
    expect(seen!.searchParams.get('sort')).toBe('h6_trending');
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

  it('verifies a clean coin on pro using info, top holders, top traders and trades', async () => {
    const h = await seeded({});
    await spotVerifyTick(h.ctx);
    const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    expect(c.status).toBe('verified');
    expect(c.source).toBe('spot-verify');
    expect(c.score).toBeGreaterThan(40);
    expect(c.evidence.find((e) => e.field === 'traders_with_positive_realized_pnl')?.value).toBe(3);
    expect(c.evidence.find((e) => e.field === 'recent_trades.buy_count')?.value).toEqual(expect.any(Number));
    expect(c.evidence.find((e) => e.field === 'gt_score')?.value).toBeCloseTo(75.45, 1);
    // AVA: 4 calls. The other 4 'new' candidates have no info route, so they 404 and are rejected as no_token_info.
    expect(h.calls.filter((p) => p.includes(AVA))).toHaveLength(3);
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
    const h = await seeded({}, 'pro', { MIN_GT_SCORE: '80' });
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toMatch(/^gt_score_low: /);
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
});
