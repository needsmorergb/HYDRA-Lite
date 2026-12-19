import { describe, expect, it } from 'vitest';
import { Store } from '../../src/db.js';
import { MarkBook } from '../../src/web/markbook.js';
import { dashboardView } from '../../src/web/view.js';
import { makeCfg } from '../trader/helpers.js';

const NOW = Date.parse('2026-12-16T18:00:00Z');
const MIN = 60_000;
const AS_OF = NOW - 60 * MIN;

describe('dashboard CoinGecko budget', () => {
  it('shows the CoinGecko savings and the stocks freeze behind the 1h delay', () => {
    const cfg = makeCfg({ PAPER_START_USD: '1000' });
    const store = new Store(':memory:');
    const book = new MarkBook(':memory:');
    // Two call snapshots an hour apart on the same day: 600 calls in the hour → 14,400/day.
    book.record(AS_OF - 60 * MIN, 0, new Map(), [{ endpoint: '/simple/token_price', calls: 1000 }]);
    book.record(AS_OF, 0, new Map(), [{ endpoint: '/simple/token_price', calls: 1600 }]);
    // A snapshot after the watermark must not show.
    book.record(AS_OF + 30 * MIN, 0, new Map(), [{ endpoint: '/simple/token_price', calls: 99_999 }]);

    const v = dashboardView({ cfg, store, book }, NOW);
    expect(v.delayMin).toBe(60);
    expect(v.live).toBe(false);
    expect(v.rails.stocksFrozen).toBe(true);

    expect(v.cgBudget).toMatchObject({ callsToday: 1600, projectedPerDay: 14_400, basis: 'last_hour', baselinePerDay: 28_517, savedPerDay: 14_117 });
    expect(v.cgBudget!.savedPct).toBeCloseTo(49.5, 1);

  });

  it('has no budget line before the first call snapshot', () => {
    const v = dashboardView({ cfg: makeCfg({}), store: new Store(':memory:'), book: new MarkBook(':memory:') }, NOW);
    expect(v.cgBudget).toBeNull();
  });
});
