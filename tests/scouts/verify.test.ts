import { beforeEach, describe, expect, it } from 'vitest';
import { spotDiscoveryTick, spotVerifyTick } from '../../src/scouts/index.js';
import { resetOptional404, verifiedScore } from '../../src/scouts/spot.js';
import { AVA, AVA_POOL, fixture, info, makeHarness } from './harness.js';

const NET = '/onchain/networks/solana';

const pro = {
  [`${NET}/trending_pools`]: fixture('trending_pools'),
  [`${NET}/tokens/${AVA}/info`]: info(),
  [`${NET}/tokens/${AVA}/top_holders`]: 404,
  [`${NET}/pools/${AVA_POOL}/trades`]: fixture('trades'),
};

describe('optional-endpoint 404 memo (no retry loop)', () => {
  beforeEach(() => resetOptional404());

  it('a top_holders 404 is null evidence, not a rejection, and is not asked again on the next verify', async () => {
    const h = makeHarness(pro);
    await spotDiscoveryTick(h.ctx);
    h.calls.length = 0;
    await spotVerifyTick(h.ctx);
    const c = h.ctx.store.getCandidate(`spot:${AVA}`)!;
    expect(c.status).toBe('verified');
    expect(c.evidence.find((e) => e.field === 'holders[0].percentage')?.value).toBeNull();
    expect(h.calls.filter((p) => p.endsWith('/top_holders'))).toHaveLength(1);
    // Re-verify the same coin: info and trades are read again, the 404'd optional read is skipped.
    h.ctx.store.upsertCandidate({ ...c, status: 'new' });
    h.calls.length = 0;
    await spotVerifyTick(h.ctx);
    expect(h.calls.filter((p) => p.endsWith(`${AVA}/info`))).toHaveLength(1);
    expect(h.calls.filter((p) => p.endsWith('/top_holders'))).toHaveLength(0);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.status).toBe('verified');
  });

  it('a 404 on the info read still rejects as no_token_info', async () => {
    const h = makeHarness({ ...pro, [`${NET}/tokens/${AVA}/info`]: 404 });
    await spotDiscoveryTick(h.ctx);
    await spotVerifyTick(h.ctx);
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)).toMatchObject({ status: 'rejected' });
    expect(h.ctx.store.getCandidate(`spot:${AVA}`)!.rejectReason).toMatch(/^no_token_info/);
  });

  it('verifiedScore tops out at 80 with no wallet bonus (GT 35 + liquidity 15 + spread 15 + flow 15)', () => {
    const h = makeHarness({});
    const s = verifiedScore(h.ctx, { gt: 100, top10: 0, liq: 1e12, buyUsd: 100, sellUsd: 0 });
    expect(s).toBe(80);
  });
});
