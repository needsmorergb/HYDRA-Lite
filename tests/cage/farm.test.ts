import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import type { Store } from '../../src/db.js';
import { bundleCheck, chartFarm, FARM_RULES, farmQuarantine } from '../../src/scouts/farm.js';
import { traderTick } from '../../src/trader/index.js';
import type { Candidate, Proposal } from '../../src/types.js';
import { cand, pos, setup } from '../trader/helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const MIN = 60_000;
const H = 60 * MIN;
const INFO = '/onchain/networks/solana/tokens/{addr}/info';
const OTHER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

const prop = (c: Candidate, over: Partial<Proposal> = {}): Proposal => ({
  id: 'p-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liq 100000', positionId: null, createdAt: Date.now(), ...over,
});
/** Runs `fn` with Date.now() pinned to `at` (store.event / addVerdict stamp rows with it). */
const at = <T,>(t: number, fn: () => T): T => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
  try {
    return fn();
  } finally {
    vi.useRealTimers();
  }
};

describe('farm rules (scouts/farm.ts): one deterministic set', () => {
  it('bundleCheck: under 500 holders is a bundle, 50x+ volume/liquidity is wash; unknowns pass', () => {
    const holders = (n: number) => cand({ evidence: [{ endpoint: INFO, field: 'holders.count', value: n }] });
    expect(bundleCheck(holders(218))).toMatchObject({ code: 'thin_holders' });
    expect(bundleCheck(holders(FARM_RULES.minHolders))).toBeNull();
    expect(bundleCheck(cand({ liquidityUsd: 10_000, volume24hUsd: 600_000 }))).toMatchObject({ code: 'wash_volume' });
    expect(bundleCheck(cand({ liquidityUsd: 10_000, volume24hUsd: 400_000 }))).toBeNull();
    expect(bundleCheck(cand({ liquidityUsd: null, volume24hUsd: 9e9, evidence: [] }))).toBeNull();
  });

  it('chartFarm: recent trades averaging a few dollars are bot volume; a healthy chart is not a farm', () => {
    const p = '/onchain/networks/solana/pools/{addr}/trades';
    const bots = cand({ evidence: [
      { endpoint: p, field: 'recent_trades.buy_count', value: 40 }, { endpoint: p, field: 'recent_trades.sell_count', value: 20 },
      { endpoint: p, field: 'recent_trades.buy_usd', value: 300 }, { endpoint: p, field: 'recent_trades.sell_usd', value: 200 },
    ] });
    expect(chartFarm(bots)).toMatchObject({ code: 'chart_farm' });
    expect(chartFarm(bots)!.detail).toMatch(/average \$8\.33.*bot volume/);
    expect(chartFarm(cand())).toBeNull();
  });
});

describe('cage: the same heuristics guard live entries', () => {
  it('refuses a bundled (under 500 holders) or wash-traded (50x volume/liquidity) entry', async () => {
    const { ctx } = setup();
    const thin = cand({ evidence: [...cand().evidence, { endpoint: INFO, field: 'holders.count', value: 220 }] });
    expect(await checkProposal(ctx, prop(thin), thin, 'paper')).toMatchObject({ allowed: false, code: 'thin_holders', sizeUsd: 0 });
    const wash = cand({ liquidityUsd: 100_000, volume24hUsd: 6_000_000 });
    expect(await checkProposal(ctx, prop(wash, { id: 'p-2' }), wash, 'paper')).toMatchObject({ allowed: false, code: 'wash_volume' });
    expect(await checkProposal(ctx, prop(cand(), { id: 'p-3' }), cand(), 'paper')).toMatchObject({ allowed: true });
  });

  it('a verify top10_concentrated rejection quarantines the coin 24 h even when the next read lands just under 60%', async () => {
    const { ctx, store } = setup();
    const c = cand();
    at(Date.now() - 2 * H, () => store.event('spot-verify', 'rejected', { id: c.id, symbol: c.symbol, mint: c.mint, code: 'top10_concentrated', detail: 'top-10 own 61%' }));
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'farm_quarantine' });
    expect(v.detail).toMatch(/^verify rejected it as top10_concentrated at .* quarantined 24 h$/);
    // a data gap is not sticky, and the quarantine lapses after 24 h
    const s2 = setup();
    at(Date.now() - 2 * H, () => s2.store.event('spot-verify', 'rejected', { id: c.id, code: 'holders_unknown', detail: 'no holders' }));
    expect(farmQuarantine(s2.store, c)).toBeNull();
    expect(farmQuarantine(store, c, Date.now() + 21 * H)).not.toBeNull(); // refused 2 h ago: 22 h in
    expect(farmQuarantine(store, c, Date.now() + 23 * H)).toBeNull(); // 25 h after: lapsed
  });
});

describe('farm quarantine (cage rail)', () => {
  const farmVerdict = (store: Store, c: Candidate, at = Date.now() - 60 * MIN) => {
    const p = prop(c, { id: 'farm-1', createdAt: at });
    store.addProposal(p);
    store.addVerdict({ proposalId: p.id, allowed: false, code: 'chart_farm', detail: '300 recent trades average $8.31 each (under $10): bot volume', sizeUsd: 0 });
  };

  it('once the cage refused a mint as chart_farm, it stays quarantined (and hidden) even when its chart looks clean', async () => {
    const { ctx, store, market } = setup();
    const c = cand();
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
    farmVerdict(store, c);
    const v = await checkProposal(ctx, prop(c, { id: 'prop-2' }), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'farm_quarantine', sizeUsd: 0 });
    expect(v.detail).toMatch(/^cage refused it as chart_farm at .*bot volume.*quarantined 24 h$/);
    store.upsertCandidate(c);
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);
    expect(market.llmCalls).toBe(0); // the only candidate is hidden and nothing is open
    // Another mint is unaffected; an allowed or other-code verdict never flags.
    const d = cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'OK' });
    store.addProposal(prop(d, { id: 'other' }));
    store.addVerdict({ proposalId: 'other', allowed: false, code: 'chart_bleed', detail: 'down', sizeUsd: 0 });
    expect(farmQuarantine(store, d)).toBeNull();
    expect(store.refusalHistory(d.id, 0).map((r) => r.code)).toEqual(['chart_bleed']);
    expect((await checkProposal(ctx, prop(d, { id: 'd-2' }), d, 'paper')).code).not.toBe('farm_quarantine');
  });

  it('exits of a flagged mint are never blocked', async () => {
    const { ctx, store } = setup();
    const c = cand();
    farmVerdict(store, c);
    const open = pos({ id: 'held' });
    store.savePosition(open);
    const x = prop(c, { id: 'exit-1', action: 'exit', positionId: open.id });
    expect(await checkProposal(ctx, x, c, 'paper')).toMatchObject({ allowed: true });
  });
});
