import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import { paperDeployment, slotCounts } from '../../src/cage/slots.js';
import { slotLane, type Candidate, type Proposal } from '../../src/types.js';
import { MarkBook } from '../../src/web/markbook.js';
import { dashboardView } from '../../src/web/view.js';
import { cand, pos, setup } from '../trader/helpers.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const MIN = 60_000;
const H = 60 * MIN;
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

const prop = (c: Candidate, sizeUsd = 40): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd, reason: 'liq 800000', positionId: null, createdAt: Date.now(),
});
const at = (t: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(t);
};
/** A store with `k` paper spot positions open since long before NOW. */
function seeded(env: Record<string, string> = {}, k = 5) {
  const s = setup(env);
  for (let i = 0; i < k; i++) s.store.savePosition(pos({ id: `open-${i}`, candidateId: `spot:open${i}`, openedAt: NOW - 30 * H - i * MIN }));
  return s;
}

describe('the cage enforces the fixed spot cap and the deployment cap', () => {
  it('allows the 5th spot entry and refuses the 6th, in paper and in real mode', async () => {
    at(NOW);
    const c = cand({ id: 'spot:new', liquidityUsd: 800_000 });
    const four = seeded({}, 4);
    four.store.upsertCandidate(c);
    expect(await checkProposal(four.ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
    const full = seeded();
    full.store.upsertCandidate(c);
    for (const mode of ['paper', 'real'] as const)
      expect(await checkProposal(full.ctx, prop(c), c, mode)).toMatchObject({ allowed: false, code: 'max_positions', detail: '5/5 spot positions open' });
  });

  it('a raised MAX_OPEN_POSITIONS never over-levers: entries are clamped to, then refused at, MAX_DEPLOYED_PCT of equity', async () => {
    at(NOW);
    // 5 x 50 USD open on 1,000 USD equity: 25% deployed
    const c = cand({ id: 'spot:new', liquidityUsd: 800_000 });
    const tight = seeded({ MAX_OPEN_POSITIONS: '6', MAX_DEPLOYED_PCT: '28' });
    tight.store.upsertCandidate(c);
    expect(paperDeployment(tight.store, tight.cfg)).toMatchObject({ deployedUsd: 250, equityUsd: 1000, capUsd: 280, roomUsd: 30 });
    expect(await checkProposal(tight.ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, sizeUsd: 30 });

    const full = seeded({ MAX_OPEN_POSITIONS: '6', MAX_DEPLOYED_PCT: '25' });
    full.store.upsertCandidate(c);
    const v = await checkProposal(full.ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'max_deployed' });
    expect(v.detail).toContain('cap 25% of 1000.00 USD equity');
  });

  it('the default deployment cap is 75% of equity', () => {
    const { store, cfg } = seeded();
    expect(cfg.MAX_DEPLOYED_PCT).toBe(75);
    expect(paperDeployment(store, cfg).capUsd).toBe(750);
  });
});

describe('spot and stocks have separate slot budgets', () => {
  const stockCand = (id = `stock:XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB`) => cand({ id, kind: 'stock', symbol: 'TSLAx', mint: 'So11111111111111111111111111111111111111112', liquidityUsd: 800_000, source: 'stocks' });
  const stockPos = (i: number) => pos({ id: `stock-${i}`, kind: 'stock', candidateId: `stock:open${i}`, symbol: `S${i}x`, openedAt: NOW - 30 * H });

  it('slotCounts splits open positions by budget; perps count in the spot budget', () => {
    const { cfg } = setup();
    const open = [{ kind: 'spot' as const }, { kind: 'perp' as const }, { kind: 'stock' as const }];
    expect(slotCounts(open, cfg)).toEqual({ spot: { open: 2, max: 5 }, stock: { open: 1, max: 2 } });
    expect(slotLane('stock')).toBe('stock');
    expect(slotLane('perp')).toBe('spot');
  });

  it('a full spot budget never blocks a stock, and full stocks never block spot', async () => {
    at(NOW);
    // 5 spot open: spot is full, stocks are empty.
    const s = seeded({ STOCKS_FROZEN: 'false' }); // the budget split itself, with stock entries allowed
    const stock = stockCand();
    s.store.upsertCandidate(stock);
    expect(await checkProposal(s.ctx, prop(stock), stock, 'paper')).toMatchObject({ allowed: true, code: 'ok' });

    // 2 stocks + 4 spot open: stocks are full, spot still has a slot.
    const t = setup({ STOCKS_FROZEN: 'false' });
    for (let i = 0; i < 4; i++) t.store.savePosition(pos({ id: `open-${i}`, candidateId: `spot:open${i}`, openedAt: NOW - 30 * H }));
    t.store.savePosition(stockPos(0));
    t.store.savePosition(stockPos(1));
    const spot = cand({ id: 'spot:new', liquidityUsd: 800_000 });
    t.store.upsertCandidate(spot);
    t.store.upsertCandidate(stock);
    expect(await checkProposal(t.ctx, prop(spot), spot, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
    const v = await checkProposal(t.ctx, prop(stock), stock, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'max_stock_positions', detail: "2/2 stock positions open (stocks' own budget)" });

    // Default (STOCKS_FROZEN on): an empty stock budget still takes no new stock.
    const f = seeded();
    f.store.upsertCandidate(stock);
    expect(await checkProposal(f.ctx, prop(stock), stock, 'paper')).toMatchObject({ allowed: false, code: 'stocks_frozen' });
  });

  it('the dashboard and its rails show both budgets', () => {
    const s = seeded();
    s.store.savePosition(stockPos(0));
    const v = dashboardView({ cfg: s.cfg, store: s.store, book: new MarkBook(':memory:') }, NOW + 60 * MIN);
    expect(v.rails).toMatchObject({ maxOpenPositions: 5, maxStockPositions: 2, maxDeployedPct: 75, spotSlots: { open: 5, max: 5 }, stockSlots: { open: 1, max: 2 }, spotStopLossPct: 7, stopLossPct: 15 });
  });
});
