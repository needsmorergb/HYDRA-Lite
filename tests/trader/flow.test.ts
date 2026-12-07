import { Keypair } from '@solana/web3.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { paperCash } from '../../src/account.js';
import { exitTick } from '../../src/exits/index.js';
import { traderTick } from '../../src/trader/index.js';
import { cand, fakeSwapTx, MINT, perpCand, pos, setup } from './helpers.js';

afterEach(() => vi.unstubAllGlobals());

const llm = (decisions: unknown[]) => JSON.stringify({ decisions });
const enter = (candidateId: string, extra: Record<string, unknown> = {}) => ({
  candidateId, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liquidity 100000 USD, gt_score 80, volume 500000', ...extra,
});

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

  it('happy path: paper entry at the quote, then stop-loss exit with correct P&L', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    await traderTick(ctx);

    const [p] = store.listPositions('open');
    expect(p).toBeDefined();
    expect(p).toMatchObject({ mode: 'paper', side: 'long', sizeUsd: 40, entryTx: null });
    expect(p!.qty).toBeCloseTo(40, 6);
    expect(p!.entryPrice).toBeCloseTo(1, 6);
    expect(store.recentDecisions()[0]?.verdict).toMatchObject({ allowed: true, code: 'ok' });
    expect(paperCash(store, ctx.cfg)).toBeCloseTo(960, 6);

    // -20% breaches the 15% stop
    market.cgPrice = 0.8;
    market.jupPrice = 0.8;
    await exitTick(ctx);
    const closed = store.listPositions('closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ exitReason: 'stop_loss', status: 'closed' });
    expect(closed[0]!.exitPrice).toBeCloseTo(0.8, 6);
    expect(closed[0]!.pnlUsd).toBeCloseTo(-8, 6);
    expect(paperCash(store, ctx.cfg)).toBeCloseTo(992, 6);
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
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'take_profit' });
    expect(store.listPositions('closed')[0]!.pnlUsd).toBeCloseTo(20, 6);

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
    const { ctx, store, market } = setup();
    store.upsertCandidate(perpCand());
    market.perpPrice = 100;
    market.llmContent = llm([enter('perp:SOL-PERP', { side: 'short', sizeUsd: 50, reason: 'funding 0.02, price 100, volume 500000' })]);
    await traderTick(ctx);
    const [p] = store.listPositions('open');
    expect(p).toMatchObject({ kind: 'perp', side: 'short', mode: 'paper' });
    expect(p!.qty).toBeCloseTo(0.5, 6);

    market.perpPrice = 120; // against the short: -20% -> stop
    await exitTick(ctx);
    expect(store.listPositions('closed')[0]).toMatchObject({ exitReason: 'stop_loss' });
    expect(store.listPositions('closed')[0]!.pnlUsd).toBeCloseTo(-10, 6);

    store.upsertCandidate(perpCand({ updatedAt: Date.now() }));
    market.perpPrice = 100;
    market.llmContent = llm([enter('perp:SOL-PERP', { side: 'short', sizeUsd: 50, reason: 'entry again at price 100, volume 500000' })]);
    await traderTick(ctx);
    market.perpPrice = 60; // 40% in favour of the short
    await exitTick(ctx);
    const wins = store.listPositions('closed').filter((x) => x.exitReason === 'take_profit');
    expect(wins).toHaveLength(1);
    expect(wins[0]!.pnlUsd).toBeCloseTo(20, 6);
  });

  it('cage refusals are logged with their code and skips are logged with the reason', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand({ liquidityUsd: 500 }));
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
});

describe('real mode', () => {
  const kp = Keypair.generate();
  const realCfg = { REAL_TRADING: 'true', SOLANA_KEYPAIR_PATH: '/unused.json', REAL_MAX_TRADE_USD: '10', REAL_DAILY_CAP_USD: '20' };

  it('clamps to the real cap, signs with our key and records the signature (injected sender)', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`, { sizeUsd: 50 })]);
    const sent: unknown[] = [];
    await traderTick(ctx, { keypair: kp, sendTx: async (tx) => (sent.push(tx), 'SIG_ENTRY') });
    const [p] = store.listPositions('open');
    expect(p).toMatchObject({ mode: 'real', sizeUsd: 10, entryTx: 'SIG_ENTRY' });
    expect(sent).toHaveLength(1);

    market.cgPrice = 0.5;
    market.jupPrice = 0.5;
    await exitTick(ctx, { keypair: kp, sendTx: async () => 'SIG_EXIT' });
    expect(store.listPositions('closed')[0]).toMatchObject({ exitTx: 'SIG_EXIT', exitReason: 'stop_loss' });
  });

  it('refuses to sign when the fee payer is not our key and records no position', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(Keypair.generate().publicKey);
    store.upsertCandidate(cand());
    market.llmContent = llm([enter(`spot:${MINT}`)]);
    const sendTx = vi.fn(async () => 'X');
    await traderTick(ctx, { keypair: kp, sendTx });
    expect(sendTx).not.toHaveBeenCalled();
    expect(store.listPositions()).toHaveLength(0);
    expect(store.recentEvents().some((e) => e.kind === 'exec_failed')).toBe(true);
  });

  it('a send error leaves no position; perps stay paper even with REAL_TRADING on', async () => {
    const { ctx, store, market } = setup(realCfg);
    market.swapTx = fakeSwapTx(kp.publicKey);
    store.upsertCandidate(cand());
    store.upsertCandidate(perpCand());
    market.llmContent = llm([enter(`spot:${MINT}`), enter('perp:SOL-PERP', { side: 'long', reason: 'price 100, volume 500000' })]);
    await traderTick(ctx, { keypair: kp, sendTx: async () => { throw new Error('rpc down'); } });
    expect(store.listPositions('open').map((p) => [p.kind, p.mode])).toEqual([['perp', 'paper']]);
  });
});
