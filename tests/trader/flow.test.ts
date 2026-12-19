import { resetDerivativesCache } from '../../src/scouts/derivatives.js';
import { Keypair } from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paperCash } from '../../src/account.js';
import { exitTick } from '../../src/exits/index.js';
import { exitArguesToHold, isHardThesisBreak } from '../../src/trader/exit-reason.js';
import { traderTick } from '../../src/trader/index.js';
import { SYSTEM_PROMPT } from '../../src/trader/llm.js';
import type { Position } from '../../src/types.js';
import { cand, fakeSwapTx, MINT, perpCand, pos, setup, txRows } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const llm = (decisions: unknown[]) => JSON.stringify({ decisions });
const enter = (candidateId: string, extra: Record<string, unknown> = {}) => ({
  candidateId, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liquidity 100000 USD, gt_score 80, volume 500000', ...extra,
});

/** Verbatim from the paper run: sent as an exit at +6.9% although it says "holding". */
const FARTCOIN = 'Thesis not broken: pnlPct 6.29 with peakPct 6.8 and the profit floor armed at 0.5, so the code manages the exit; holding.';

describe('trader tick', () => {
  it('invalid LLM output places no trade and logs invalid_output', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand());
    for (const bad of ['not json at all', JSON.stringify({ decisions: 'buy everything' }), JSON.stringify({ decisions: [{ action: 'yolo', reason: 'x' }] })]) {
      market.llmContent = bad;
      await traderTick(ctx);
    }
    expect(store.listPositions()).toHaveLength(0);
    expect(store.recentEvents().filter((e) => e.kind === 'invalid_output')).toHaveLength(3);
    expect(store.recentDecisions()).toHaveLength(0);
  });

  it('does not call the LLM when there is nothing to look at', async () => {
    const { ctx, market } = setup();
    await traderTick(ctx);
    expect(market.llmCalls).toBe(0);
  });

  it('happy path: paper entry at the quote, then stop-loss exit with correct P&L, net of the measured round trip', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand({ liquidityUsd: 800_000 }));
    market.sellLoss = 0.006; // the pool's round trip: 60 bps
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    await traderTick(ctx);

    const [p] = store.listPositions('open');
    expect(p).toBeDefined();
    expect(p).toMatchObject({ mode: 'paper', side: 'long', sizeUsd: 40, entryTx: null });
    expect(p!.qty).toBeCloseTo(40, 6);
    expect(p!.entryPrice).toBeCloseTo(1, 6);
    expect(p!.costBps).toBeCloseTo(60, 0); // the round trip the cage measured rides on the position
    expect(store.recentDecisions()[0]?.verdict).toMatchObject({ allowed: true, code: 'ok' });
    expect(paperCash(store, ctx.cfg)).toBeCloseTo(960, 6);

    // -8% breaches the 7% spot stop (stocks and perps keep 15%)
    market.cgPrice = 0.92;
    market.jupPrice = 0.92;
    market.sellLoss = 0;
    await exitTick(ctx);
    const closed = store.listPositions('closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ exitReason: 'stop_loss', status: 'closed' });
    expect(closed[0]!.exitPrice).toBeCloseTo(0.92, 6);
    expect(closed[0]!.grossPnlUsd).toBeCloseTo(-3.2, 6);
    // The quoted fills already priced the 60 bps round trip in; the close pays only the 15 bps buffer + 2 x 0.005 tx fees.
    expect(closed[0]!.feeUsd).toBeCloseTo(0.07, 6);
    expect(closed[0]!.pnlUsd).toBeCloseTo(-3.27, 6);
    expect(paperCash(store, ctx.cfg)).toBeCloseTo(996.73, 6);
    const ev = store.recentEvents().find((e) => e.kind === 'closed')!.body as Record<string, number>;
    expect(ev).toMatchObject({ grossPnlUsd: expect.closeTo(-3.2, 6), feeUsd: expect.closeTo(0.07, 6), quoted: true, measuredRoundTripBps: expect.closeTo(60, 0), stopPct: -7, exitPct: expect.closeTo(-8, 6), stopSlipPts: expect.closeTo(1, 6), markAtTrigger: expect.closeTo(0.92, 6), exitSlipBps: expect.closeTo(0, 6), lane: 'spot' });
  });

  it('checks pool candles before entry: ohlcv numbers reach the prompt and the stored evidence', async () => {
    const { ctx, store, market } = setup();
    const POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
    store.upsertCandidate(cand({ pool: POOL, evidence: [{ endpoint: '/onchain/networks/solana/tokens/{addr}/info', field: 'gt_score', value: 80 }, ...txRows(60, 30)] })); // no candle rows yet: the tick fetches them
    const now = Math.floor(Date.now() / 1000);
    // newest first, like CoinGecko: a steady climb over the last 8 candles
    market.ohlcv = { data: { attributes: { ohlcv_list: Array.from({ length: 8 }, (_, i) => [now - i * 300, 1 - i * 0.01, 1.01 - i * 0.01, 0.99 - i * 0.01, 1 - i * 0.01 + 0.005, 1000]) } } };
    market.llmContent = llm([enter(`spot:${MINT}`, { reason: 'liquidity 100000, ohlcv from_high_pct -0.5, mom3 +2' })]);
    await traderTick(ctx);

    expect(SYSTEM_PROMPT).toMatch(/ohlcv/);
    expect(market.llmBody).toContain('ohlcv.from_high_pct');
    expect(market.llmBody).toContain('ohlcv.upper_wick_pct');
    expect(store.listPositions('open')).toHaveLength(1);
    const rows = new Map(store.getCandidate(`spot:${MINT}`)!.evidence.map((e) => [e.field, e.value]));
    expect(rows.get('ohlcv.count')).toBe(7); // the newest of the 8 is still forming: only completed bars count
    expect(rows.get('ohlcv.from_high_pct')).toEqual(expect.any(Number));
    expect(Number(rows.get('ohlcv.mom3_pct'))).toBeGreaterThan(0);
    expect(store.callsToday()).toContainEqual({ endpoint: '/onchain/networks/solana/pools/{addr}/ohlcv/minute', calls: 1 });

    // Next tick inside the same 5-minute candle reuses the rows: no second OHLCV call.
    market.llmContent = llm([]);
    await traderTick(ctx);
    expect(store.callsToday()).toContainEqual({ endpoint: '/onchain/networks/solana/pools/{addr}/ohlcv/minute', calls: 1 });
  });

  it('a pool with no candles still reaches the trader with the note, and the cage refuses the blind spot buy', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand({ pool: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2', evidence: [{ endpoint: '/onchain/networks/solana/tokens/{addr}/info', field: 'gt_score', value: 80 }] }));
    market.ohlcv = { data: { attributes: { ohlcv_list: [] } } };
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    await traderTick(ctx);
    expect(market.llmCalls).toBe(1);
    expect(market.llmBody).toContain('no candles returned');
    expect(store.listPositions()).toHaveLength(0);
    const v = store.recentDecisions()[0]!.verdict!;
    expect(v.code).toBe('chart_unseen');
    expect(v.detail).toMatch(/no candles returned/);
  });

  it('take profit and time stop; nothing happens inside the bands', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos({ id: 'a' }));
    market.cgPrice = 1.1;
    market.jupPrice = 1.1;
    await exitTick(ctx);
    expect(store.listPositions('open')).toHaveLength(1);
    market.cgPrice = 1.4;
    market.jupPrice = 1.4;
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'take_profit', grossPnlUsd: expect.closeTo(20, 6) });
    // A position with no measured round trip pays the 100 bps spot fallback: 0.5 USD on 50.
    expect(store.listPositions('closed')[0]).toMatchObject({ feeUsd: expect.closeTo(0.5, 6), pnlUsd: expect.closeTo(19.5, 6) });

    market.cgPrice = 1;
    market.jupPrice = 1;
    store.savePosition(pos({ id: 'b', candidateId: 'spot:b', openedAt: Date.now() - 241 * 60_000 }));
    await exitTick(ctx);
    expect(store.listPositions('closed').some((p) => p.exitReason === 'time_stop')).toBe(true);
  });

  it('exits run under the kill switch', async () => {
    const { ctx, store, market } = setup({ KILL_SWITCH: 'true' });
    store.savePosition(pos());
    market.cgPrice = 0.5;
    market.jupPrice = 0.5;
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'stop_loss' });
  });

  it('a failed sell keeps the position open and logs', async () => {
    const { ctx, store, market } = setup();
    store.savePosition(pos());
    market.cgPrice = 0.5;
    market.sellRoute = false;
    await exitTick(ctx);
    expect(store.listPositions('open')).toHaveLength(1);
    expect(store.recentEvents().some((e) => e.kind === 'sell_failed')).toBe(true);
  });

  it('short perp: P&L sign is inverted, entry fills at the derivatives price', async () => {
    // The re-entry right after the stop is what the post-exit cooldown refuses; this test is about P&L sign, so it is off.
    const { ctx, store, market } = setup({ COOLDOWN_MIN: '0', COOLDOWN_AFTER_LOSS_MIN: '0', COOLDOWN_LOSS_STREAK_MIN: '0' });
    store.upsertCandidate(perpCand());
    market.perpPrice = 100;
    resetDerivativesCache(true); // marks share the scouts' 60 s /derivatives cache
    market.llmContent = llm([enter('perp:SOL-PERP', { side: 'short', sizeUsd: 50, reason: 'funding 0.02, price 100, volume 500000' })]);
    await traderTick(ctx);
    const [p] = store.listPositions('open');
    expect(p).toMatchObject({ kind: 'perp', side: 'short', mode: 'paper' });
    expect(p!.qty).toBeCloseTo(0.5, 6);

    market.perpPrice = 120; // against the short: -20% -> stop
    resetDerivativesCache(true); // marks share the scouts' 60 s /derivatives cache
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'stop_loss', grossPnlUsd: expect.closeTo(-10, 6) });
    expect(store.listPositions('closed')[0]!.pnlUsd).toBeCloseTo(-10.5, 6); // perps pay the 100 bps fallback

    store.upsertCandidate(perpCand({ updatedAt: Date.now() }));
    market.perpPrice = 100;
    resetDerivativesCache(true); // marks share the scouts' 60 s /derivatives cache
    market.llmContent = llm([enter('perp:SOL-PERP', { side: 'short', sizeUsd: 50, reason: 'entry again at price 100, volume 500000' })]);
    await traderTick(ctx);
    market.perpPrice = 60; // 40% in favour of the short
    resetDerivativesCache(true); // marks share the scouts' 60 s /derivatives cache
    await exitTick(ctx);
    const wins = store.listPositions('closed').filter((x) => x.exitReason === 'take_profit');
    expect(wins).toHaveLength(1);
    expect(wins[0]!.pnlUsd).toBeCloseTo(19.5, 6);
  });

  it('cage refusals are logged with their code and skips are logged with the reason', async () => {
    const { ctx, store, market } = setup();
    // Volume kept under 50x liquidity: a wash-traded coin would be hidden from the trader before the cage sees it.
    store.upsertCandidate(cand({ liquidityUsd: 500, volume24hUsd: 5_000 }));
    market.llmContent = llm([
      enter(`spot:${MINT}`),
      { candidateId: 'spot:zzz', action: 'skip', reason: 'liquidity too thin at 500 USD' },
      enter('spot:made-up'),
      enter(`spot:${MINT}`, { reason: 'looks great' }),
    ]);
    await traderTick(ctx);
    const ev = store.recentEvents();
    expect(ev.find((e) => e.kind === 'refused')?.body).toMatchObject({ code: 'low_liquidity' });
    expect(ev.find((e) => e.kind === 'skip')?.body).toMatchObject({ reason: 'liquidity too thin at 500 USD' });
    expect(ev.filter((e) => e.kind === 'dropped')).toHaveLength(2); // unknown candidate + no evidence numbers
    expect(store.listPositions()).toHaveLength(0);
  });

  it('caps entries per tick at 3 and exits through the cage', async () => {
    const { ctx, store, market } = setup({ MAX_OPEN_POSITIONS: '10' });
    for (const i of [1, 2, 3, 4]) store.upsertCandidate(cand({ id: `spot:c${i}` }));
    market.llmContent = llm([1, 2, 3, 4].map((i) => enter(`spot:c${i}`, { sizeUsd: 10 })));
    await traderTick(ctx);
    expect(store.listPositions('open')).toHaveLength(3);

    const target = store.listPositions('open')[0]!;
    market.llmContent = llm([{ action: 'exit', positionId: target.id, reason: 'thesis broke, volume fell 60% to 200000' }]);
    await traderTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ id: target.id });
    expect(store.listPositions('closed')[0]!.exitReason).toContain('thesis broke');
  });

  it('drops an exit whose own reason argues for holding (the DOOMSDAY case) and keeps the position open', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`, { sizeUsd: 10 })]);
    await traderTick(ctx);
    const p = store.listPositions('open')[0]!;
    // Verbatim from the paper run: the model had no "hold" action and sent this as an exit.
    const hold =
      'Holding DOOMSDAY at +6.01% after 171 min, below the 240 min time stop and well short of the +30% take-profit, with no thesis break in the data, so I am keeping it open rather than exiting.';
    market.llmContent = llm([{ action: 'exit', positionId: p.id, reason: hold }]);
    await traderTick(ctx);
    expect(store.listPositions('open').map((x) => x.id)).toEqual([p.id]);
    expect(store.listPositions('closed')).toHaveLength(0);
    expect(store.recentEvents().find((e) => e.kind === 'dropped')?.body).toMatchObject({ why: 'exit reason argues for holding', positionId: p.id });

    // A real exit on the same position still goes through.
    market.llmContent = llm([{ action: 'exit', positionId: p.id, reason: 'Thesis broken: down 9.23% after 53 min, mom6_pct -4.57, sellers in control' }]);
    await traderTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ id: p.id });
  });

  it('exitArguesToHold flags hold rationales only, never the real exits from the paper run', () => {
    const holds = [
      'Holding DOOMSDAY at +6.01% after 171 min, with no thesis break in the data, so I am keeping it open rather than exiting.',
      'Thesis is still intact at +3% after 40 min; continue to hold.',
      'Up 2.1% after 30 min, no reason to exit yet.',
      'Keep holding: flow is 120 buys vs 80 sells.',
      FARTCOIN,
      'The thesis hasn\u2019t broken at +2% after 40 min.',
      'Thesis is not yet broken at +4%, 60 min in.',
      'Armed at +5.1%, so the floor manages the exit.',
      'P&L +1.2% after 30 min; still holding for now.',
    ];
    const exits = [
      'PENGUIN is down 9.23% after 53 min against a -15% stop, and its 5m candles are all red, so sellers are still in control and the bounce thesis has broken.',
      'Held 234 min against the 240 min hold limit with P&L at -0.37%, and the scout score has fallen to 45.53, so the thesis has no remaining edge.',
      'CATE is flat at pnlPct 0.02% after heldMin 190, close to the 240-minute time stop, and it is occupying one of 5 open slots with no momentum to justify it.',
      'UGR is up 24.39% after 232 of 240 max-hold minutes, so the time stop is about to close it anyway and taking the gain now locks in most of the move.',
      'Thesis broke: Punch 1h transactions show 269 sells vs 218 buys; the position is +4.49% after 124 min, with no stop or target hit.',
      'TWO is down -5.12% after 106 minutes held with no supporting thesis data, freeing one of the five slots for STONK.',
      'Down 2% after 90 min and no longer worth holding.',
      'Flat at 0.1% after 200 min; holding is not justified.',
      'vol_trend 0.4 and no fresh candle evidence supports holding.',
      'Up 1% with fading volume; holding this adds risk for no visible upside.',
      'Momentum is gone at -1.2%, so I exit rather than holding into the time stop.',
      'Sellers stay in control: 180 sells vs 99 buys, price is not close to recovering, -3% after 60 min.',
    ];
    for (const r of holds) expect(exitArguesToHold(r), r).toBe(true);
    for (const r of exits) expect(exitArguesToHold(r), r).toBe(false);
  });
});

// Verbatim exits of armed winners from the paper run: [peak %, P&L %, reason].
const ARMED_EXITS: [number, number, string][] = [
  [8.3, 4.0, 'Thesis weakening: the position peaked at +8.25% and is now +4.02% (fromPeakPct 4.23). Volume is fading (vol_trend_ratio 0.41).'],
  [18.4, 18.0, 'WOULD is +18.41% after 192 min, but the latest 5m candle has a 59% upper wick, so sellers are rejecting the highs; banking the gain now rather than waiting for the 8.93% floor.'],
  [6.7, 1.7, 'Thesis has weakened: the 5m candles show direction down with mom3_pct -3.01 and from_high_pct -7.54.'],
  [6.1, 5.6, 'STONK is +5.63% with peak 6.12%, sellers are rejecting the highs; banking the gain now is better than waiting for the 0.5% floor.'],
  [6.8, 6.3, FARTCOIN],
  [6.8, 3.5, 'Thesis has broken: ohlcv.mom3_pct is -2.58, direction is down. The position has already given back 3.27% from its 6.82% peak, so I am taking the +3.54% gain now rather than waiting for the 0.5% floor.'],
];

const SCALP = 'green scalp: spot exits under +10% need a hard thesis break';
const SOFT_EXIT = 'Volume fading at 0.41 with a 59% upper wick; closing what is left.';

describe('winners are left to run', () => {
  it('isHardThesisBreak: only an unsafe token or pool, or a thesis stated as broken with no profit-taking', () => {
    const hard = [
      'Liquidity was pulled: reserve fell from 250000 to 9000 USD.',
      'Pool drained 92% in 10 min, banking the gain now.',
      'Token now flags as a honeypot, sells fail at 100%.',
      'Mint authority is active again, GT score 12.',
      'Thesis broken: 1h flow flipped to 400 sells vs 20 buys.',
      'Hard thesis break: the deployer sold 30% of supply.',
    ];
    const soft = [
      ...ARMED_EXITS.map(([, , reason]) => reason),
      'No liquidity pulled, but momentum fades at +6%.',
      'If the thesis is broken by 10 more red candles it gets worse; +5% now.',
      'There is a risk of liquidity removed at 100000 USD.',
      'Up 9% after 120 min; 45% upper wick.',
    ];
    for (const r of hard) expect(isHardThesisBreak(r), r).toBe(true);
    for (const r of soft) expect(isHardThesisBreak(r), r).toBe(false);
  });

  /** One open position that peaked at `peak` %, marked at `pnl` %, and an LLM exit with `reason`. */
  async function exitAt(peak: number, pnl: number, reason: string, over: Record<string, string> = {}, p: Partial<Position> = {}) {
    const s = setup(over);
    s.store.savePosition(pos({ id: 'w', peakPrice: 1 + peak / 100, ...p }));
    s.market.cgPrice = s.market.jupPrice = 1 + pnl / 100;
    s.market.llmContent = llm([{ action: 'exit', positionId: 'w', reason }]);
    await traderTick(s.ctx);
    return { ...s, open: s.store.listPositions('open').length, dropped: s.store.recentEvents().find((e) => e.kind === 'dropped')?.body as { why: string } | undefined };
  }

  it('drops every early green exit from the paper run and keeps the position open', async () => {
    for (const [peak, pnl, reason] of ARMED_EXITS) {
      const r = await exitAt(peak, pnl, reason);
      expect(r.open, reason).toBe(1);
      const why = peak >= 5 ? 'armed winner: the profit floor manages this exit' : SCALP;
      expect(r.dropped?.why, reason).toBe(reason === FARTCOIN ? 'exit reason argues for holding' : why);
    }
  });

  it('a hard thesis break still exits an armed winner and a small green position', async () => {
    for (const [peak, pnl] of [[10, 8], [4, 3]] as const) {
      const r = await exitAt(peak, pnl, 'Liquidity was pulled: reserve fell from 250000 to 9000 USD.');
      expect(r.open).toBe(0);
      expect(r.store.listPositions('closed')[0]!.exitReason).toContain('Liquidity was pulled');
    }
    expect((await exitAt(4, 3, 'Thesis broken: 1h flow flipped to 400 sells vs 20 buys.')).open).toBe(0);
  });

  it('blocks a green spot scalp under +10%, armed or not, and even with the floor turned off', async () => {
    for (const [peak, pnl, over] of [[2, 1, {}], [4.9, 4, {}], [6, 0.5, {}], [10, 0.1, {}], [12, 9.9, { TRAIL_ARM_PCT: '0' }]] as const) {
      const r = await exitAt(peak, pnl, SOFT_EXIT, over);
      expect(r.open, `${peak}/${pnl}`).toBe(1);
      expect(r.dropped?.why, `${peak}/${pnl}`).toBe(SCALP);
    }
  });

  it('never blocks a red or flat exit, a green one from +10% without a floor over it, or a stock', async () => {
    expect((await exitAt(2, -0.5, SOFT_EXIT)).open).toBe(0);
    expect((await exitAt(7, -5, SOFT_EXIT)).open).toBe(0);
    expect((await exitAt(2, 0, SOFT_EXIT)).open).toBe(0);
    expect((await exitAt(18, 12, SOFT_EXIT)).open).toBe(0); // under its +13% floor
    expect((await exitAt(12, 10.5, SOFT_EXIT, { TRAIL_ARM_PCT: '0' })).open).toBe(0);
    expect((await exitAt(4, 3, SOFT_EXIT, { SPOT_MIN_GREEN_EXIT_PCT: '0' })).open).toBe(0);
    expect((await exitAt(2, 1, SOFT_EXIT, {}, { kind: 'stock' })).open).toBe(0);
  });
});

describe('real mode', () => {
  const kp = Keypair.generate();
  const realCfg = { REAL_TRADING: 'true', SOLANA_KEYPAIR_PATH: '/unused.json', REAL_MAX_TRADE_USD: '10', REAL_DAILY_CAP_USD: '20' };
  /** Fake wallet: balance moves only when a swap is "sent". */
  const wallet = (buyReceives: bigint) => {
    const w = { bal: 0n, sent: 0 };
    return {
      w,
      deps: {
        keypair: kp,
        getBalance: async () => w.bal,
        sendTx: async () => {
          w.sent++;
          if (w.sent === 1) w.bal += buyReceives;
          return `SIG_${w.sent}`;
        },
      },
    };
  };

  it('clamps to the real cap, records the on-chain balance delta as qty, and sells min(qty, balance)', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`, { sizeUsd: 50 })]);
    // quote would give 10_000_000 units (10 tokens at $1); the chain delivered 9_800_000 after slippage
    const { w, deps } = wallet(9_800_000n);
    await traderTick(ctx, deps);
    const [p] = store.listPositions('open');
    expect(p).toMatchObject({ mode: 'real', sizeUsd: 10, entryTx: 'SIG_1' });
    expect(p!.qty).toBeCloseTo(9.8, 6);
    expect(p!.entryPrice).toBeCloseTo(10 / 9.8, 6);
    expect(store.recentEvents().find((e) => e.kind === 'real_buy_fill')?.body).toMatchObject({ source: 'onchain_balance_delta', received: '9800000' });

    // wallet now holds less than the position says (e.g. 9.5): the sell must clamp
    w.bal = 9_500_000n;
    market.cgPrice = 0.5;
    market.jupPrice = 0.5;
    await exitTick(ctx, deps);
    const closed = store.listPositions('closed')[0]!;
    expect(closed).toMatchObject({ exitTx: 'SIG_2', exitReason: 'stop_loss' });
    expect(closed.exitPrice).toBeCloseTo(0.5, 6);
    expect(store.recentEvents().find((e) => e.kind === 'real_sell_fill')?.body).toMatchObject({ sold: '9500000', onchainBalance: '9500000', clamped: true });
  });

  it('falls back to the quote amount (and says so) when the balance read fails', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`, { sizeUsd: 10 })]);
    let reads = 0;
    await traderTick(ctx, {
      keypair: kp,
      sendTx: async () => 'S',
      getBalance: async () => {
        if (reads++ > 0) throw new Error('rpc lag');
        return 0n;
      },
    });
    expect(store.listPositions('open')[0]!.qty).toBeCloseTo(10, 6);
    expect(store.recentEvents().find((e) => e.kind === 'real_buy_fill')?.body).toMatchObject({ source: 'quote_fallback' });
  });

  it('refuses to sign when the fee payer is not our key and records no position', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(Keypair.generate().publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    const sendTx = vi.fn(async () => 'X');
    await traderTick(ctx, { keypair: kp, sendTx, getBalance: async () => 0n });
    expect(sendTx).not.toHaveBeenCalled();
    expect(store.listPositions()).toHaveLength(0);
    expect(store.recentEvents().some((e) => e.kind === 'exec_failed')).toBe(true);
  });

  it('refuses to sign a tx that calls a program outside the allowlist', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey, Keypair.generate().publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    const sendTx = vi.fn(async () => 'X');
    await traderTick(ctx, { keypair: kp, sendTx, getBalance: async () => 0n });
    expect(sendTx).not.toHaveBeenCalled();
    expect(store.listPositions()).toHaveLength(0);
    expect(JSON.stringify(store.recentEvents().find((e) => e.kind === 'exec_failed')?.body)).toContain('allowlist');
  });

  it('a send error leaves no position; perps stay paper even with REAL_TRADING on', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey);
    store.upsertCandidate(cand());
    store.upsertCandidate(perpCand());
    market.llmContent = llm([enter(`spot:${MINT}`), enter('perp:SOL-PERP', { side: 'long', reason: 'price 100, volume 500000' })]);
    await traderTick(ctx, { keypair: kp, getBalance: async () => 0n, sendTx: async () => { throw new Error('rpc down'); } });
    expect(store.listPositions('open').map((p) => [p.kind, p.mode])).toEqual([['perp', 'paper']]);
  });
});
