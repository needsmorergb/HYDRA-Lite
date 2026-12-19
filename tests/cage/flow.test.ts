import { afterEach, describe, expect, it, vi } from 'vitest';
import { buyFlowCheck } from '../../src/cage/flow.js';
import { checkProposal } from '../../src/cage/index.js';
import { traderTick } from '../../src/trader/index.js';
import { SYSTEM_PROMPT } from '../../src/trader/llm.js';
import type { Candidate, Proposal } from '../../src/types.js';
import { cand, makeCfg, MINT, perpCand, pos, setup, txRows } from '../trader/helpers.js';

afterEach(() => vi.unstubAllGlobals());

const cfg = makeCfg();
const check = (buys: number | null, sells: number | null) => buyFlowCheck(cfg, { evidence: txRows(buys, sells) });
const prop = (c: Candidate, over: Partial<Proposal> = {}): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 18, reason: 'liq 100000', positionId: null, createdAt: Date.now(), ...over,
});
/** A coin that passes every other rail, with these last-hour counts. */
const flowCand = (rows: Candidate['evidence'], over: Partial<Candidate> = {}) => {
  const c = cand(over);
  return { ...c, evidence: [...c.evidence.filter((e) => !e.field.startsWith('transactions.h1.')), ...rows] };
};

describe('buyFlowCheck: last-hour buys / sells', () => {
  it('defaults to 1.3', () => expect(cfg.SPOT_MIN_H1_BUY_SELL_RATIO).toBe(1.3));

  it('refuses under 1.3, including no buys at all', () => {
    expect(check(16, 16)).toEqual({ code: 'weak_buy_flow', detail: '1h buy/sell ratio 1 (16 buys, 16 sells) < 1.3' });
    expect(check(0, 12)?.code).toBe('weak_buy_flow');
    // Just under the line: the reason never rounds up to the minimum itself.
    expect(check(12_999, 10_000)).toEqual({ code: 'weak_buy_flow', detail: '1h buy/sell ratio 1.299 (12999 buys, 10000 sells) < 1.3' });
  });

  it('passes at exactly 1.3, whatever the counts, and above', () => {
    for (let k = 1; k <= 500; k++) expect(check(13 * k, 10 * k)).toBeNull();
    expect(check(60, 30)).toBeNull();
  });

  it('fails closed: missing, null, unusable or zero-sell counts', () => {
    const unknown: [number | null, number | null][] = [[null, 30], [60, null], [null, null], [Number.NaN, 30], [60, Number.POSITIVE_INFINITY], [60, -1], [60, 0], [0, 0]];
    for (const [b, s] of unknown) expect(check(b, s)?.code, `${b}/${s}`).toBe('buy_flow_unknown');
    expect(buyFlowCheck(cfg, { evidence: [] })).toEqual({ code: 'buy_flow_unknown', detail: '1h buys unknown, sells unknown: no buy/sell ratio to read (need 1.3+)' });
    expect(check(60, 0)?.detail).toBe('1h buys 60, sells 0: no two-sided trading to read (need 1.3+)');
  });
});

describe('buy-flow rail in the cage', () => {
  it('refuses weak or unknown flow before any price or quote call; allows 1.3+', async () => {
    for (const [rows, code] of [[txRows(129, 100), 'weak_buy_flow'], [txRows(60, 0), 'buy_flow_unknown'], [[], 'buy_flow_unknown']] as const) {
      const { ctx, store } = setup();
      const c = flowCand([...rows]);
      expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: false, code, sizeUsd: 0 });
      expect(store.callsToday()).toEqual([]);
    }
    const { ctx } = setup();
    const ok = flowCand(txRows(130, 100));
    expect(await checkProposal(ctx, prop(ok), ok, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('spot only: stocks and perps pass without counts', async () => {
    const { ctx } = setup({ STOCKS_FROZEN: 'false' });
    const stock = flowCand([], { id: 'stock:x', kind: 'stock' });
    expect((await checkProposal(ctx, prop(stock), stock, 'paper')).code).toBe('ok');
    const perp = perpCand();
    expect((await checkProposal(ctx, prop(perp), perp, 'paper')).code).toBe('ok');
  });

  it('never blocks an exit', async () => {
    const { ctx, store } = setup();
    const c = flowCand(txRows(1, 50));
    store.savePosition(pos({ id: 'held', candidateId: c.id }));
    expect(await checkProposal(ctx, prop(c, { action: 'exit', positionId: 'held' }), c, 'paper')).toMatchObject({ allowed: true, code: 'exit_ok' });
  });
});

describe('the trader and the buy-flow rail', () => {
  it('sees the minimum in the rails and the prompt; a weak coin it buys anyway opens nothing', async () => {
    expect(SYSTEM_PROMPT).toContain('at least rails.spotMinH1BuySellRatio (1.3)');
    const { ctx, store, market } = setup();
    store.upsertCandidate(flowCand(txRows(12, 10)));
    market.llmContent = JSON.stringify({ decisions: [{ candidateId: `spot:${MINT}`, action: 'enter', side: 'long', sizeUsd: 18, reason: 'liquidity 100000' }] });
    await traderTick(ctx);
    expect(market.llmBody).toContain('spotMinH1BuySellRatio\\":1.3');
    expect(store.listPositions()).toHaveLength(0);
    expect(store.recentDecisions()[0]!.verdict).toMatchObject({ allowed: false, code: 'weak_buy_flow' });
  });
});
