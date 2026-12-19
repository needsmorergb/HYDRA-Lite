import { resetDerivativesCache } from '../../src/scouts/derivatives.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import type { Candidate, Proposal } from '../../src/types.js';
import { cand, liquidCand, MINT, perpCand, pos, setup } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const prop = (c: Candidate, over: Partial<Proposal> = {}): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liq 100000', positionId: null, createdAt: Date.now(), ...over,
});

describe('cage entry refusals', () => {
  it('allows a clean spot entry and clamps size to MAX_POSITION_USD', async () => {
    const { ctx } = setup();
    const c = cand({ liquidityUsd: 800_000 });
    const v = await checkProposal(ctx, prop(c, { sizeUsd: 500 }), c, 'paper');
    expect(v).toMatchObject({ allowed: true, code: 'ok', sizeUsd: 50 });
    expect(v.detail).not.toMatch(/half size/);
  });

  it('kill_switch', async () => {
    const { ctx } = setup({ KILL_SWITCH: 'true' });
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('kill_switch');
  });

  it('daily_loss', async () => {
    const { ctx, store } = setup();
    store.savePosition(pos({ status: 'closed', pnlUsd: -100, closedAt: Date.now(), exitPrice: 0.5 }));
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('daily_loss');
  });

  it('bad_size, not_verified, stale_candidate', async () => {
    const { ctx } = setup();
    const c = cand();
    expect((await checkProposal(ctx, prop(c, { sizeUsd: 0 }), c, 'paper')).code).toBe('bad_size');
    const n = cand({ status: 'new' });
    expect((await checkProposal(ctx, prop(n), n, 'paper')).code).toBe('not_verified');
    expect((await checkProposal(ctx, prop(c), null, 'paper')).code).toBe('not_verified');
    const old = cand({ updatedAt: Date.now() - 16 * 60_000 });
    expect((await checkProposal(ctx, prop(old), old, 'paper')).code).toBe('stale_candidate');
  });

  it('side_not_allowed: short on spot', async () => {
    const { ctx } = setup();
    const c = cand();
    expect((await checkProposal(ctx, prop(c, { side: 'short' }), c, 'paper')).code).toBe('side_not_allowed');
  });

  it('already_open and max_positions', async () => {
    const { ctx, store } = setup({ MAX_OPEN_POSITIONS: '2' });
    const c = cand();
    store.savePosition(pos({ candidateId: c.id, sizeUsd: 10 }));
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('already_open');
    store.savePosition(pos({ candidateId: 'spot:other', sizeUsd: 10 }));
    const d = cand({ id: 'spot:third' });
    expect((await checkProposal(ctx, prop(d), d, 'paper')).code).toBe('max_positions');
  });

  it('low_liquidity and low_gt_score', async () => {
    const { ctx } = setup();
    const thin = cand({ liquidityUsd: 1000 });
    expect((await checkProposal(ctx, prop(thin), thin, 'paper')).code).toBe('low_liquidity');
    const unknown = cand({ liquidityUsd: null });
    expect((await checkProposal(ctx, prop(unknown), unknown, 'paper')).code).toBe('low_liquidity');
    const weak = cand({ evidence: [{ endpoint: 'x', field: 'gt_score', value: 10 }] });
    expect(await checkProposal(ctx, prop(weak), weak, 'paper')).toMatchObject({ code: 'low_gt_score', detail: 'gt_score 10 < 50 (strict tier)' });
  });

  it('GT floor: a liquid, active coin at GT 47.5 passes the GT rail and is allowed', async () => {
    const { ctx } = setup();
    const c = liquidCand(47.5);
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('GT floor: the same coin thinned (liquidity, h1 txns or volume) is low_gt_score on the strict tier', async () => {
    const { ctx } = setup();
    const thinned = [liquidCand(47.5, { liquidityUsd: 200_000 }), liquidCand(47.5, {}, { buys: 10, sells: 40 }), liquidCand(47.5, { volume24hUsd: 50_000 })];
    for (const c of thinned) {
      expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: false, code: 'low_gt_score', detail: 'gt_score 47.5 < 50 (strict tier)' });
    }
  });

  it('GT floor: a liquid coin at GT 39 is low_gt_score on the liquid tier', async () => {
    const { ctx } = setup();
    const c = liquidCand(39);
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: false, code: 'low_gt_score', detail: 'gt_score 39 < 40 (liquid tier)' });
  });

  it('GT floor: a thin coin at GT 55 is allowed, as before', async () => {
    const { ctx } = setup();
    const c = liquidCand(55, { liquidityUsd: 100_000 });
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('no_cash when paper cash is below $5, and clamps to available cash', async () => {
    // MAX_DEPLOYED_PCT 100: only cash binds here (the deployment cap has its own tests in tests/cage/slots.test.ts)
    const { ctx, store } = setup({ PAPER_START_USD: '100', MAX_POSITION_USD: '100', MAX_DEPLOYED_PCT: '100' });
    store.savePosition(pos({ candidateId: 'spot:x', sizeUsd: 98 }));
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('no_cash');
    const { ctx: ctx2, store: s2 } = setup({ PAPER_START_USD: '100', MAX_POSITION_USD: '100', MAX_DEPLOYED_PCT: '100' });
    s2.savePosition(pos({ candidateId: 'spot:x', sizeUsd: 70 }));
    const v = await checkProposal(ctx2, prop(c, { sizeUsd: 90 }), c, 'paper');
    expect(v).toMatchObject({ allowed: true, sizeUsd: 30 });
  });

  it('no_mint', async () => {
    const { ctx } = setup();
    const c = cand({ mint: null });
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('no_mint');
  });

  it('no_reference_price when CoinGecko has no price', async () => {
    const { ctx, market } = setup();
    market.cgPrice = null;
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('no_reference_price');
  });

  it('no_buy_route', async () => {
    const { ctx, market } = setup();
    market.buyRoute = false;
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('no_buy_route');
  });

  it('price_gap when quote differs from CoinGecko by more than MAX_PRICE_GAP_BPS', async () => {
    const { ctx, market } = setup();
    market.cgPrice = 1;
    market.jupPrice = 1.1; // 1000 bps
    const c = cand();
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('price_gap');
  });

  it('no_sell_route (honeypot-style) and sell_impact', async () => {
    const { ctx, market } = setup();
    const c = cand();
    market.sellRoute = false;
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('no_sell_route');
    market.sellRoute = true;
    market.sellLoss = 0.05; // 500 bps > 2 x 150
    expect((await checkProposal(ctx, prop(c), c, 'paper')).code).toBe('sell_impact');
    market.sellLoss = 0.01; // 100 bps, under 300
    expect((await checkProposal(ctx, prop(c), c, 'paper')).allowed).toBe(true);
  });

  it('perps: short allowed, no_perp_price when the market has no price', async () => {
    const { ctx, market } = setup();
    const c = perpCand();
    expect(await checkProposal(ctx, prop(c, { side: 'short' }), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
    market.perpPrice = null;
    resetDerivativesCache(true); // marks share the scouts' 60 s /derivatives cache
    expect((await checkProposal(ctx, prop(c, { side: 'short' }), c, 'paper')).code).toBe('no_perp_price');
  });
});

describe('cage real mode', () => {
  const real = { REAL_TRADING: 'true', SOLANA_KEYPAIR_PATH: '/nonexistent.json', REAL_MAX_TRADE_USD: '10', REAL_DAILY_CAP_USD: '20' };

  it('clamps to REAL_MAX_TRADE_USD', async () => {
    const { ctx } = setup(real);
    const c = cand();
    expect(await checkProposal(ctx, prop(c, { sizeUsd: 50 }), c, 'real')).toMatchObject({ allowed: true, sizeUsd: 10 });
  });

  it('refuses perps (perp_not_real)', async () => {
    const { ctx } = setup(real);
    const c = perpCand();
    expect((await checkProposal(ctx, prop(c), c, 'real')).code).toBe('perp_not_real');
  });

  it('real_daily_cap once the day is spent, and clamps to the remaining room', async () => {
    const { ctx, store } = setup(real);
    const c = cand();
    store.savePosition(pos({ mode: 'real', candidateId: 'spot:a', sizeUsd: 10 }));
    store.savePosition(pos({ mode: 'real', candidateId: 'spot:b', sizeUsd: 6, status: 'closed', closedAt: Date.now(), pnlUsd: 0 }));
    expect((await checkProposal(ctx, prop(c), c, 'real')).code).toBe('real_daily_cap'); // 16 spent, 4 left < $5
    const { ctx: ctx2, store: s2 } = setup({ ...real, REAL_DAILY_CAP_USD: '30' });
    s2.savePosition(pos({ mode: 'real', candidateId: 'spot:a', sizeUsd: 10 }));
    s2.savePosition(pos({ mode: 'real', candidateId: 'spot:b', sizeUsd: 6 }));
    expect(await checkProposal(ctx2, prop(c, { sizeUsd: 50 }), c, 'real')).toMatchObject({ allowed: true, sizeUsd: 10 });
    s2.savePosition(pos({ mode: 'real', candidateId: 'spot:c', sizeUsd: 6 }));
    expect(await checkProposal(ctx2, prop(c, { sizeUsd: 50 }), c, 'real')).toMatchObject({ allowed: true, sizeUsd: 8 });
  });
});

describe('cage exits', () => {
  it('exits are allowed under the kill switch and a daily loss halt', async () => {
    const { ctx, store } = setup({ KILL_SWITCH: 'true' });
    store.savePosition(pos({ status: 'closed', pnlUsd: -500, closedAt: Date.now(), exitPrice: 0.1 }));
    const p = pos({ id: 'open-1', candidateId: `spot:${MINT}` });
    store.savePosition(p);
    const c = cand();
    const v = await checkProposal(ctx, prop(c, { action: 'exit', positionId: 'open-1', sizeUsd: 50 }), c, 'paper');
    expect(v).toMatchObject({ allowed: true, code: 'exit_ok', sizeUsd: 50 });
  });

  it('refuses an exit for a position that is not open', async () => {
    const { ctx } = setup();
    const c = cand();
    expect((await checkProposal(ctx, prop(c, { action: 'exit', positionId: 'nope' }), c, 'paper')).code).toBe('no_such_position');
  });
});
