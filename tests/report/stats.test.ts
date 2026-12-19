import { describe, expect, it } from 'vitest';
import { Store } from '../../src/db.js';
import { scorecard, tradeRecords } from '../../src/stats.js';
import { MINT, pos } from '../trader/helpers.js';

const MIN = 60_000;
const H = 60 * MIN;
const OTHER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

/** A closed $50 spot paper trade, held 20 min. */
function closedTrade(store: Store, o: { id: string; coin: string; symbol: string; pnlUsd: number; closedAt: number; exit?: string }) {
  store.savePosition(
    pos({
      id: o.id, candidateId: `spot:${o.coin}`, symbol: o.symbol, mint: o.coin, status: 'closed', sizeUsd: 50,
      openedAt: o.closedAt - 20 * MIN, closedAt: o.closedAt, exitPrice: 1 + o.pnlUsd / 50, pnlUsd: o.pnlUsd,
      exitReason: o.exit ?? (o.pnlUsd > 0 ? 'take_profit' : 'trader: thesis broke'),
    }),
  );
}

describe('scorecard', () => {
  it('win rate, average win vs loss, expectancy, P&L by market and exit type, streak', () => {
    const store = new Store(':memory:');
    const t = Date.now() - 10 * H;
    closedTrade(store, { id: 'a', coin: 'A', symbol: 'A', pnlUsd: 4, closedAt: t });
    closedTrade(store, { id: 'b', coin: 'B', symbol: 'B', pnlUsd: 4, closedAt: t + H, exit: 'time_stop' });
    closedTrade(store, { id: 'c', coin: 'C', symbol: 'C', pnlUsd: -2, closedAt: t + 2 * H, exit: 'stop_loss' });
    closedTrade(store, { id: 'd', coin: 'D', symbol: 'D', pnlUsd: -1, closedAt: t + 3 * H });
    const sc = scorecard(tradeRecords(store, Date.now()));
    expect(sc).toMatchObject({ trades: 4, wins: 2, losses: 2, winRate: 0.5, avgWinUsd: 4, avgLossUsd: -1.5, expectancyUsd: 1.25, profitFactor: 2.67, realizedUsd: 5 });
    expect(sc.byExit).toEqual({
      take_profit: { trades: 1, wins: 1, pnlUsd: 4 },
      time_stop: { trades: 1, wins: 1, pnlUsd: 4 },
      stop_loss: { trades: 1, wins: 0, pnlUsd: -2 },
      trader: { trades: 1, wins: 0, pnlUsd: -1 },
    });
    expect(sc.byKind).toEqual({ spot: { trades: 4, wins: 2, pnlUsd: 5 } });
    expect(sc.streak).toEqual({ result: 'loss', n: 2 });
  });

  it('manual_farm_cleanup closes are kept out by default, and the report can still ask for them', () => {
    const store = new Store(':memory:');
    const t0 = Date.now() - 10 * H;
    closedTrade(store, { id: 'real', coin: MINT, symbol: 'WSOL', pnlUsd: 1, closedAt: t0 });
    closedTrade(store, { id: 'manual', coin: OTHER, symbol: 'FARM', pnlUsd: -3, closedAt: t0 + H, exit: 'manual_farm_cleanup' });
    expect(tradeRecords(store, Date.now()).map((r) => r.id)).toEqual(['real']);
    expect(tradeRecords(store, Date.now(), { includeManual: true }).map((r) => r.id).sort()).toEqual(['manual', 'real']);
    expect(scorecard(tradeRecords(store, Date.now())).trades).toBe(1);
  });
});
