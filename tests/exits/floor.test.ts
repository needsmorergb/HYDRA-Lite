import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import { exitTick } from '../../src/exits/index.js';
import { floorBreakEvenPct, peakOf, SPOT_FLOOR_STEPS, troughOf, winnerFloor } from '../../src/exits/marks.js';
import { traderTick } from '../../src/trader/index.js';
import { SYSTEM_PROMPT } from '../../src/trader/llm.js';
import { makeCfg, pos, setup } from '../trader/helpers.js';

afterEach(() => vi.unstubAllGlobals());

const TRAIL = { TRAIL_ARM_PCT: 3, TRAIL_BE_PCT: 0.5, TRAIL_GIVEBACK_PCT: 8 };
const COST = { PAPER_COST_FALLBACK_SPOT_BPS: 100, PAPER_COST_FALLBACK_STOCK_BPS: 30, PAPER_SLIPPAGE_BUFFER_BPS: 15, PAPER_TX_FEE_USD: 0.005 };
const CFG = { ...TRAIL, ...COST };
const long = (peakPrice?: number | null) => ({ side: 'long' as const, entryPrice: 1, peakPrice });
const short = (peakPrice?: number | null) => ({ side: 'short' as const, kind: 'perp' as const, entryPrice: 1, peakPrice });

describe('winnerFloor (pure)', () => {
  it('stock and perp defaults are arm +3%, break-even +0.5%, trail 8%', () => {
    const cfg = makeCfg();
    expect({ TRAIL_ARM_PCT: cfg.TRAIL_ARM_PCT, TRAIL_BE_PCT: cfg.TRAIL_BE_PCT, TRAIL_GIVEBACK_PCT: cfg.TRAIL_GIVEBACK_PCT }).toEqual(TRAIL);
  });

  it('spot steps are +5% → +1%, +8% → +3%, +15% → +10%, +25% → +20%', () => {
    expect(SPOT_FLOOR_STEPS.map((x) => [x.peakPct, x.floorPct, x.trailPct])).toEqual([[5, 1, 7], [8, 3, 5], [15, 10, 5], [25, 20, 7]]);
  });

  it('spot: no floor below a +5% peak', () => {
    const f = winnerFloor(long(1.049), CFG, 1.03);
    expect(f).toMatchObject({ armed: false, floorPct: null, floorPrice: null, peakPrice: 1.049 });
    expect(f.peakPct).toBeCloseTo(4.9, 6);
    expect(f.fromPeakPct).toBeCloseTo(1.9, 6);
  });

  it.each([
    // peak %, floor %
    [5, 1], // break-even
    [7.9, 1],
    [8, 3], // tier 1
    [12, 7],
    [14, 9],
    [15, 10], // tier 2
    [20, 15],
    [24.9, 19.9],
    [25, 20], // tier 3
    [29, 22],
    [40, 33], // with a take-profit set above +30%, a runner trails 7 points under its peak
  ])('spot: a +%d%% peak floors at +%d%%', (peak, floor) => {
    const f = winnerFloor(long(1 + peak / 100), CFG, 1.05);
    expect(f.armed).toBe(true);
    expect(f.floorPct).toBeCloseTo(floor, 6);
    expect(f.floorPrice).toBeCloseTo(1 + floor / 100, 9);
  });

  it('spot: the floor never steps down as the peak rises from +5% to +40%, with or without costs', () => {
    for (const cost of [{}, { mode: 'paper' as const, kind: 'spot' as const, sizeUsd: 50, costBps: 80 }, { mode: 'paper' as const, kind: 'spot' as const, sizeUsd: 50, costBps: 700 }]) {
      let prev = 0;
      for (let bp = 500; bp <= 4000; bp++) {
        const { floorPct } = winnerFloor({ ...long(1 + bp / 10_000), ...cost }, CFG);
        expect(floorPct, `peak +${bp / 100}%`).not.toBeNull();
        expect(floorPct!, `peak +${bp / 100}%`).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = floorPct!;
      }
    }
  });

  it('spot: a floor never sits under the execution cost, however thin the pool', () => {
    const p = { ...long(1.08), mode: 'paper' as const, kind: 'spot' as const, sizeUsd: 50, costBps: 700 };
    expect(winnerFloor(p, CFG).floorPct).toBeCloseTo(floorBreakEvenPct(p, CFG), 9);
    expect(floorBreakEvenPct(p, CFG)).toBeGreaterThan(3);
  });

  it('stocks and perps keep the TRAIL_* floor: armed at +3%, 8% of price under the peak', () => {
    for (const kind of ['stock', 'perp'] as const) {
      expect(winnerFloor({ ...long(1.029), kind }, CFG)).toMatchObject({ armed: false, floorPct: null });
      expect(winnerFloor({ ...long(1.03), kind }, CFG).floorPct).toBeCloseTo(0.5, 6);
      expect(winnerFloor({ ...long(1.2), kind }, CFG).floorPct).toBeCloseTo(10.4, 6);
    }
  });

  it('the peak only ratchets in the position’s favour', () => {
    expect(peakOf(long(1.1), 1.05)).toBe(1.1);
    expect(peakOf(long(1.1), 1.2)).toBe(1.2);
    expect(peakOf(short(0.9), 0.95)).toBe(0.9);
    expect(peakOf(short(0.9), 0.8)).toBe(0.8);
    expect(peakOf(long(), undefined)).toBe(1);
    expect(peakOf(long(), 0)).toBe(1); // a bad mark never moves the peak
  });

  it('mirrors for a short', () => {
    const f = winnerFloor(short(0.8), CFG, 0.85);
    expect(f.armed).toBe(true);
    expect(f.peakPct).toBeCloseTo(20, 6);
    expect(f.floorPrice).toBeCloseTo(0.864, 9); // 8% above the low, still under entry - 0.5%
    expect(f.floorPct).toBeCloseTo(13.6, 6);
    const be = winnerFloor(short(), CFG, 0.97);
    expect(be.floorPrice).toBeCloseTo(0.995, 9);
    expect(be.floorPct).toBeCloseTo(0.5, 6);
  });

  it('the break-even floor sits above the round-trip execution cost, so a protected winner never closes net negative', () => {
    const paper = { side: 'long' as const, entryPrice: 1, mode: 'paper' as const, sizeUsd: 50 };
    // not quoted: the 1.0% spot fallback (0.3% stocks) + the 0.1% margin
    expect(floorBreakEvenPct({ ...paper, kind: 'spot' }, CFG)).toBeCloseTo(1.1, 9);
    expect(floorBreakEvenPct({ ...paper, kind: 'stock' }, CFG)).toBeCloseTo(0.5, 9); // 0.4% < TRAIL_BE_PCT
    // quoted (80 bps round trip): 15 bps buffer + 2 bps tx fees charged, plus the 40 bps exit leg the quote embeds
    expect(floorBreakEvenPct({ ...paper, kind: 'spot', costBps: 80 }, CFG)).toBeCloseTo(0.67, 9);
    // real mode pays no paper cost: the plain TRAIL_BE_PCT unless the exit leg needs more
    expect(floorBreakEvenPct({ ...paper, mode: 'real', kind: 'spot' }, CFG)).toBeCloseTo(0.5, 9);
    expect(winnerFloor({ ...paper, kind: 'perp', peakPrice: 1.05 }, CFG, 1.02).floorPrice).toBeCloseTo(1.011, 9);
  });

  it('troughOf folds the worst mark (lower for a long, higher for a short)', () => {
    expect(troughOf({ side: 'long', entryPrice: 1, troughPrice: null })).toBe(1);
    expect(troughOf({ side: 'long', entryPrice: 1, troughPrice: 0.95 }, 0.97)).toBe(0.95);
    expect(troughOf({ side: 'long', entryPrice: 1, troughPrice: 0.95 }, 0.9)).toBe(0.9);
    expect(troughOf({ side: 'short', entryPrice: 1, troughPrice: 1.02 }, 1.05)).toBe(1.05);
    expect(troughOf({ side: 'short', entryPrice: 1, troughPrice: 1.02 }, 0.99)).toBe(1.02);
  });

  it('TRAIL_ARM_PCT 0 turns it off', () => {
    const f = winnerFloor(long(1.5), { ...CFG, TRAIL_ARM_PCT: 0 }, 1.01);
    expect(f).toMatchObject({ armed: false, floorPct: null });
  });

  it('a position without peakPrice (opened before the floor) reads its peak as entry', () => {
    const f = winnerFloor({ side: 'long', entryPrice: 2 }, CFG);
    expect(f).toMatchObject({ peakPrice: 2, peakPct: 0, fromPeakPct: null, armed: false });
    expect(winnerFloor(long(null), CFG).peakPrice).toBe(1);
  });
});

describe('profit floor in the exit watcher', () => {
  const mark = (m: { cgPrice: number | null; jupPrice: number }, px: number) => {
    m.cgPrice = px;
    m.jupPrice = px;
  };

  it('records the peak on a mark, then closes with trail_stop when the mark falls to the floor', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'w' }));
    mark(market, 1.1);
    await exitTick(ctx);
    const open = store.listPositions('open');
    expect(open).toHaveLength(1);
    expect(open[0]!.peakPrice).toBeCloseTo(1.1, 9);

    mark(market, 1.06); // above the +5% floor: stays open, peak unchanged
    await exitTick(ctx);
    expect(store.listPositions('open')[0]!.peakPrice).toBeCloseTo(1.1, 9);

    mark(market, 1.049);
    await exitTick(ctx);
    const closed = store.listPositions('closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ id: 'w', exitReason: 'trail_stop', peakPrice: 1.1 });
    expect(closed[0]!.pnlUsd!).toBeGreaterThan(0); // a +10% winner keeps a net gain
    expect(store.recentEvents().some((e) => e.kind === 'closed' && (e.body as { reason?: string }).reason === 'trail_stop')).toBe(true);
  });

  it.each([
    // peak, a mark just above the floor, a mark just under it
    [1.05, 1.012, 1.01], // 1.0% unquoted cost + the 0.1% margin
    [1.08, 1.031, 1.029],
    [1.15, 1.101, 1.099],
    [1.25, 1.201, 1.199],
  ])('a spot winner that peaked at %d stays open at %d and closes at %d', async (peakPrice, above, under) => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'r', peakPrice }));
    mark(market, above);
    await exitTick(ctx);
    expect(store.listPositions('open')).toHaveLength(1);
    mark(market, under);
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'trail_stop' });
  });

  it('an unarmed position is left alone, and an old position without peakPrice keeps working', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'o' })); // no peakPrice: as rows written before the floor existed
    mark(market, 1.02);
    await exitTick(ctx);
    mark(market, 0.99);
    await exitTick(ctx);
    const p = store.listPositions('open')[0]!;
    expect(p.peakPrice).toBeCloseTo(1.02, 9);
    expect(store.listPositions('closed')).toHaveLength(0);
  });

  it('stop-loss keeps priority over the floor', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 's', peakPrice: 1.1 }));
    mark(market, 0.5);
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'stop_loss' });
  });

  it('the floor still fires under the kill switch (exits are never blocked)', async () => {
    const { ctx, store, market } = setup({ KILL_SWITCH: 'true' });
    store.savePosition(pos({ id: 'k', peakPrice: 1.09 }));
    mark(market, 1.0);
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'trail_stop' });
  });

  it('a protected winner that falls to its floor closes at or above break-even after costs', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'be' })); // paper spot $50, no quote: 1.0% fallback cost
    mark(market, 1.08);
    await exitTick(ctx);
    mark(market, 1.029); // under the +3% floor
    await exitTick(ctx);
    const [c] = store.listPositions('closed');
    expect(c).toMatchObject({ id: 'be', exitReason: 'trail_stop' });
    expect(c!.pnlUsd!).toBeGreaterThanOrEqual(0);
  });

  it('every mark records the MAE trough, its time and the mark time on the open position', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 't' }));
    mark(market, 0.97);
    const t0 = Date.now();
    await exitTick(ctx);
    const a = store.listPositions('open')[0]!;
    expect(a.troughPrice).toBeCloseTo(0.97, 9);
    expect(a.troughAt!).toBeGreaterThanOrEqual(t0);
    expect(a.lastMarkAt!).toBeGreaterThanOrEqual(t0);
    mark(market, 1.02);
    await exitTick(ctx);
    const b = store.listPositions('open')[0]!;
    expect(b.troughPrice).toBeCloseTo(0.97, 9); // the trough only ratchets down
    expect(b.troughAt).toBe(a.troughAt);
    expect(b.peakPrice).toBeCloseTo(1.02, 9);
    expect(b.lastMarkAt!).toBeGreaterThanOrEqual(a.lastMarkAt!);
  });

  it('TRAIL_ARM_PCT=0 turns the floor off', async () => {
    const { ctx, store, market } = setup({ TRAIL_ARM_PCT: '0' });
    store.savePosition(pos({ id: 'x', peakPrice: 1.2 }));
    mark(market, 1.0);
    await exitTick(ctx);
    expect(store.listPositions('open')).toHaveLength(1);
  });

  it('noteExtremes never touches a closed position', () => {
    const { store } = setup();
    store.savePosition(pos({ id: 'c', status: 'closed', exitReason: 'trader: done', closedAt: Date.now(), exitPrice: 1, pnlUsd: 0 }));
    store.noteExtremes('c', { peakPrice: 9, troughPrice: 0.1, lastMarkAt: Date.now() });
    const c = store.listPositions('closed')[0]!;
    expect(c.status).toBe('closed');
    expect(c.peakPrice ?? null).toBeNull();
  });
});

describe('profit floor in the trader’s view', () => {
  it('each position carries peakPct, fromPeakPct, floorArmed and floorPct; rails carry the floor settings', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'v', peakPrice: 1.2 }));
    market.cgPrice = 1.15;
    market.jupPrice = 1.15;
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);
    const body = JSON.parse(market.llmBody!) as { messages: { content: string }[] };
    const payload = JSON.parse(body.messages[1]!.content) as {
      rails: { profitFloor: unknown; spotMinGreenExitPct: number };
      positions: { id: string; peakPct: number; fromPeakPct: number | null; floorArmed: boolean; floorPct: number | null }[];
    };
    expect(payload.rails.profitFloor).toEqual({ spotSteps: SPOT_FLOOR_STEPS, stockPerp: { armAtPct: 3, breakEvenPct: 0.5, givebackPct: 8 } });
    expect(payload.rails.spotMinGreenExitPct).toBe(10);
    expect(payload.positions[0]).toMatchObject({ id: 'v', peakPct: 20, fromPeakPct: 5, floorArmed: true, floorPct: 15 });
  });

  it('the prompt says code manages the profit floor', () => {
    expect(SYSTEM_PROMPT).toMatch(/Code manages a profit floor on winners \(rails\.profitFloor\)/);
    expect(SYSTEM_PROMPT).toMatch(/peakPct, fromPeakPct, floorArmed and floorPct/);
    // The numbers the prompt quotes are the steps in code.
    for (const x of SPOT_FLOOR_STEPS) expect(SYSTEM_PROMPT).toMatch(new RegExp(`\\+${x.peakPct}%(?: peak)? locks \\+${x.floorPct}%`));
    expect(SYSTEM_PROMPT).toContain(`under rails.spotMinGreenExitPct (+${makeCfg().SPOT_MIN_GREEN_EXIT_PCT}%) is dropped`);
  });

  it('the cage still never blocks an exit', async () => {
    const { ctx, store } = setup({ KILL_SWITCH: 'true' });
    store.savePosition(pos({ id: 'e', peakPrice: 1.2 }));
    const v = await checkProposal(ctx, { id: 'pr', action: 'exit', positionId: 'e' } as never, null, 'paper');
    expect(v).toMatchObject({ allowed: true, code: 'exit_ok', detail: 'exits are never blocked' });
  });
});
