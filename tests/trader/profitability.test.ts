import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import { closeCostUsd, executionCost, quotedFills } from '../../src/exec/index.js';
import { closePosition } from '../../src/exits/close.js';
import { exitTick } from '../../src/exits/index.js';
import { stopLossPctFor } from '../../src/exits/marks.js';
import { SYSTEM_PROMPT } from '../../src/trader/llm.js';
import { traderTick } from '../../src/trader/index.js';
import type { Candidate, Proposal } from '../../src/types.js';
import { cand, makeCfg, MINT, pos, setup } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const prop = (c: Candidate, sizeUsd = 40): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd, reason: 'liq 100000', positionId: null, createdAt: Date.now(),
});

describe('defaults of the profitability bundle', () => {
  it('stocks 2 slots, spot stop 7%, quoted fills pay a 15 bps buffer + tx fees (fallback 100/30 bps), 2 losses per coin per 24 h', () => {
    const cfg = makeCfg();
    expect(cfg).toMatchObject({
      MAX_OPEN_POSITIONS: 5, MAX_STOCK_POSITIONS: 2, MAX_DEPLOYED_PCT: 75,
      SPOT_STOP_LOSS_PCT: 7, STOP_LOSS_PCT: 15,
      PAPER_COST_FALLBACK_SPOT_BPS: 100, PAPER_COST_FALLBACK_STOCK_BPS: 30, PAPER_SLIPPAGE_BUFFER_BPS: 15, PAPER_TX_FEE_USD: 0.005,
      COIN_MAX_LOSSES_24H: 2,
      DAILY_LOSS_LIMIT_USD: 20, SPOT_MAX_ENTRIES_48H: 2, SPOT_LOSS_STREAK: 3, SPOT_LOSS_PAUSE_MIN: 60,
      SPOT_MIN_H1_BUY_SELL_RATIO: 1.3,
    });
    // The old <$500k half size and the 300 bps cost clamp are gone.
    expect(cfg).not.toHaveProperty('SPOT_HALF_SIZE_LIQ_USD');
    expect(cfg).not.toHaveProperty('PAPER_COST_MAX_BPS');
  });

  it('the trader is told about both budgets, the per-market stop, paper costs and the per-coin loss cap', () => {
    expect(SYSTEM_PROMPT).toContain('rails.maxStockPositions');
    expect(SYSTEM_PROMPT).toMatch(/An open stock never takes a spot slot/);
    expect(SYSTEM_PROMPT).toContain("each position's stopLossPct; rails.stopLossPct per market: spot 7%, stocks and perps 15%");
    expect(SYSTEM_PROMPT).toContain('rails.paperCost');
    expect(SYSTEM_PROMPT).not.toContain('spotHalfSizeBelowLiquidityUsd');
    for (const rule of ['coin_loss_cap', 'coin_entry_cap', 'spot_loss_pause']) expect(SYSTEM_PROMPT).toContain(rule);
    expect(SYSTEM_PROMPT).toMatch(/An exit on one is dropped unless its reason states a hard thesis break/);
  });

  it('every tick shows the trader both budgets and the per-market stop', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 's1', kind: 'stock', candidateId: 'stock:a', symbol: 'AAPLx' }));
    store.savePosition(pos({ id: 'p1' }));
    store.upsertCandidate(cand());
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);
    const payload = JSON.parse((JSON.parse(market.llmBody!) as { messages: { content: string }[] }).messages[1]!.content);
    expect(payload.rails).toMatchObject({
      maxOpenPositions: 5, maxStockPositions: 2,
      slots: { spot: { open: 1, max: 5 }, stock: { open: 1, max: 2 } },
      stopLossPct: { spot: 7, stock: 15, perp: 15 },
      paperCost: { quoted: { slippageBufferBps: 15, txFeeUsdPerSwap: 0.005 }, notQuotedBps: { spot: 100, stock: 30, perp: 100 } },
    });
    expect(payload.rails).not.toHaveProperty('spotHalfSizeBelowLiquidityUsd');
    expect(payload.account).toMatchObject({ openPositions: 2, openSpot: 1, openStock: 1 });
    expect(payload.positions.map((p: { kind: string }) => p.kind).sort()).toEqual(['spot', 'stock']);
    // Each position and candidate carries its own market's stop, not a flat 15%.
    const stops = Object.fromEntries(payload.positions.map((p: { kind: string; stopLossPct: number }) => [p.kind, p.stopLossPct]));
    expect(stops).toEqual({ spot: 7, stock: 15 });
    expect(payload.candidates.map((c: { stopLossPct: number }) => c.stopLossPct)).toEqual([7]);
  });
});

describe('spot stop-loss at -7%', () => {
  it('per market: spot 7%, stocks and perps 15%', () => {
    const cfg = makeCfg();
    expect(stopLossPctFor(cfg, 'spot')).toBe(7);
    expect(stopLossPctFor(cfg, 'stock')).toBe(15);
    expect(stopLossPctFor(cfg, 'perp')).toBe(15);
  });

  it('a spot position stops at -7.5%; a stock at the same mark stays open', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'spot' }));
    store.savePosition(pos({ id: 'stock', kind: 'stock', candidateId: `stock:${MINT}` }));
    market.cgPrice = 0.925;
    market.jupPrice = 0.925;
    await exitTick(ctx);
    expect(store.listPositions('closed').map((p) => [p.id, p.exitReason])).toEqual([['spot', 'stop_loss']]);
    expect(store.listPositions('open').map((p) => p.id)).toEqual(['stock']);

    market.cgPrice = 0.95; // -5%: inside the spot stop
    market.jupPrice = 0.95;
    store.savePosition(pos({ id: 'spot2', candidateId: 'spot:two' }));
    await exitTick(ctx);
    expect(store.listPositions('open').map((p) => p.id).sort()).toEqual(['spot2', 'stock']);
  });
});

describe('paper execution cost', () => {
  const cfg = makeCfg();

  it('a quoted fill already has pool fees and impact in its price: it pays only the 15 bps buffer and two tx fees', () => {
    expect(quotedFills({ kind: 'spot', costBps: 42 })).toBe(true);
    expect(quotedFills({ kind: 'stock', costBps: 0 })).toBe(true);
    expect(quotedFills({ kind: 'spot', costBps: null })).toBe(false);
    expect(quotedFills({ kind: 'spot', costBps: Number.NaN })).toBe(false);
    expect(quotedFills({ kind: 'perp', costBps: 42 })).toBe(false); // perps fill at the oracle, never a quote
    const q = executionCost(cfg, { mode: 'paper', kind: 'spot', sizeUsd: 40, costBps: 600 });
    expect(q.quoted).toBe(true);
    expect(q.usd).toBeCloseTo(40 * 0.0015 + 0.01, 9); // 0.07: the measured 600 bps round trip is not charged again
    expect(q.bps).toBeCloseTo(17.5, 9);
  });

  it('the full fallback only when no quote priced the fill: spot and perps 100 bps, stocks 30 bps', () => {
    expect(executionCost(cfg, { mode: 'paper', kind: 'spot', sizeUsd: 40, costBps: null })).toMatchObject({ usd: expect.closeTo(0.4, 9), bps: expect.closeTo(100, 9), quoted: false });
    expect(executionCost(cfg, { mode: 'paper', kind: 'stock', sizeUsd: 40, costBps: undefined })).toMatchObject({ usd: expect.closeTo(0.12, 9), quoted: false });
    expect(executionCost(cfg, { mode: 'paper', kind: 'perp', sizeUsd: 40, costBps: 20 })).toMatchObject({ usd: expect.closeTo(0.4, 9), quoted: false });
  });

  it('only paper closes pay it: a real fill already paid its own costs', () => {
    expect(closeCostUsd(cfg, { mode: 'paper', kind: 'spot', sizeUsd: 40, costBps: 50 })).toBeCloseTo(0.07, 9);
    expect(closeCostUsd(cfg, { mode: 'paper', kind: 'stock', sizeUsd: 40, costBps: null })).toBeCloseTo(0.12, 9);
    expect(closeCostUsd(cfg, { mode: 'real', kind: 'spot', sizeUsd: 40, costBps: 50 })).toBe(0);
    expect(closeCostUsd(cfg, { mode: 'paper', kind: 'spot', sizeUsd: 0, costBps: 50 })).toBe(0);
  });

  it('a +0.2% quoted paper "win" closes as a net loss once the friction is paid; gross, fee, net and telemetry are recorded', async () => {
    const { ctx, store, market } = setup();
    const p = pos({ id: 'tiny', costBps: 80 });
    store.savePosition(p);
    market.jupPrice = 1.001;
    const closed = (await closePosition(ctx, p, 'trader: thesis broke'))!;
    expect(closed.grossPnlUsd).toBeCloseTo(0.05, 4);
    expect(closed.feeUsd).toBeCloseTo(0.085, 6); // 50 USD x 15 bps + 2 x 0.005
    expect(closed.pnlUsd).toBeCloseTo(-0.035, 4);
    expect(store.listPositions('closed')[0]).toMatchObject({ grossPnlUsd: expect.closeTo(0.05, 4), feeUsd: expect.closeTo(0.085, 6), pnlUsd: expect.closeTo(-0.035, 4) });
    const ev = store.recentEvents().find((e) => e.kind === 'closed')!.body as Record<string, unknown>;
    expect(ev).toMatchObject({ costBps: expect.closeTo(17, 0), quoted: true, measuredRoundTripBps: 80, feeUsd: expect.closeTo(0.085, 6), lane: 'spot' });
  });

  it('the cage records the round trip it measured on the verdict', async () => {
    const { ctx, store, market } = setup();
    market.sellLoss = 0.012;
    const c = cand({ liquidityUsd: 800_000 });
    store.upsertCandidate(c);
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: true, code: 'ok' });
    expect(v.costBps).toBeCloseTo(120, 0);
    expect(v.detail).toMatch(/round trip 120 bps/);
  });
});

describe('entry size in the cage', () => {
  it('liquidity does not shrink an entry: a thin pool still takes the full size', async () => {
    const { ctx, store } = setup();
    const thin = cand({ liquidityUsd: 300_000 });
    store.upsertCandidate(thin);
    expect(await checkProposal(ctx, prop(thin, 40), thin, 'paper')).toMatchObject({ allowed: true, sizeUsd: 40 });
  });
});
