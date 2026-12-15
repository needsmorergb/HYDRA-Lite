import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import type { Config } from '../../src/config.js';
import { Store } from '../../src/db.js';
import type { MissedRunner } from '../../src/learning/counterfactual.js';
import { cooldownFor, entryMetrics, lessonMatches } from '../../src/learning/features.js';
import { selectivityCheck } from '../../src/learning/gate.js';
import { traderMemory } from '../../src/learning/memory.js';
import {
  learningTick, MAX_UNIVERSE_COVERAGE, mine, MIN_UNIVERSE, PERIODIC_MS, reflect, scorecard, tradeRecords, UNIVERSE_WINDOW_MS,
} from '../../src/learning/reflect.js';
import type { Features } from '../../src/learning/types.js';
import { traderTick } from '../../src/trader/index.js';
import { stripFences, SYSTEM_PROMPT } from '../../src/trader/llm.js';
import type { AssetKind, Candidate, Position, Proposal } from '../../src/types.js';
import { cand, makeCfg, MINT, pos, setup } from '../trader/helpers.js';

afterEach(() => vi.unstubAllGlobals());

const MIN = 60_000;
const H = 60 * MIN;
const OTHER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

/** A closed paper trade with an entry snapshot event (the same record the trader writes on entry). */
function closedTrade(
  store: Store,
  o: { id: string; coin: string; symbol: string; pnlUsd: number; closedAt: number; top10?: number; gtScore?: number; exit?: string; candles?: Record<string, number>; kind?: AssetKind },
): Position {
  const p = pos({
    id: o.id,
    kind: o.kind ?? 'spot',
    candidateId: `${o.kind ?? 'spot'}:${o.coin}`,
    symbol: o.symbol,
    mint: o.coin,
    status: 'closed',
    sizeUsd: 50,
    openedAt: o.closedAt - 20 * MIN,
    closedAt: o.closedAt,
    exitPrice: 1 + o.pnlUsd / 50,
    exitReason: o.exit ?? (o.pnlUsd > 0 ? 'take_profit' : 'trader: thesis broke'),
    pnlUsd: o.pnlUsd,
  });
  store.savePosition(p);
  if (o.top10 !== undefined) {
    const candles = o.candles ? Object.entries({ 'ohlcv.fetched_at': o.closedAt - 21 * MIN, ...o.candles }).map(([field, value]) => ({ endpoint: '/onchain/networks/solana/pools/{addr}/ohlcv/minute', field, value })) : [];
    const gt = o.gtScore === undefined ? [] : [{ endpoint: '/x', field: 'gt_score', value: o.gtScore }];
    const c = cand({ evidence: [{ endpoint: '/x', field: 'holders.distribution_percentage.top_10', value: o.top10 }, ...gt, ...candles] }); // no default chart: only these rows
    store.event('trader', 'entered', { positionId: p.id, candidateId: p.candidateId, entryMetrics: entryMetrics(c) });
  }
  return p;
}

/**
 * Twelve trades, long ago (outside today's loss window and every cooldown): WSOL (the test MINT) lost four times in a
 * row with heavy top-10 concentration; four other coins won; two small losers; two more concentrated coins, 1W/1L.
 */
function history(store: Store, base = Date.now() - 48 * H) {
  const bad = [0, 1, 2, 3].map((i) => closedTrade(store, { id: `bad-${i}`, coin: MINT, symbol: 'WSOL', pnlUsd: -3, closedAt: base + i * 8 * H, top10: 40 }));
  const good = [0, 1, 2, 3].map((i) =>
    closedTrade(store, { id: `good-${i}`, coin: `GOOD${i}`, symbol: `G${i}`, pnlUsd: 4, closedAt: base + i * 8 * H + H, top10: 10 }),
  );
  const meh = [0, 1].map((i) => closedTrade(store, { id: `meh-${i}`, coin: `MEH${i}`, symbol: `M${i}`, pnlUsd: -1, closedAt: base + i * 8 * H + 2 * H, top10: 12 }));
  // Two more concentrated coins (one small win) make heavy top-10 concentration a cross-coin pattern, not just WSOL's.
  const heavy = [-2, 1].map((pnlUsd, i) =>
    closedTrade(store, { id: `heavy-${i}`, coin: `HEAVY${i}`, symbol: `HV${i}`, pnlUsd, closedAt: base + i * 8 * H + 3 * H, top10: 45 }),
  );
  return { bad, good, meh, heavy };
}

/** A tracked skip priced at 1, re-checked at +1 h and +2 h with these moves (plain object, as the tracker stores it). */
function missedRow(o: { mint: string; symbol: string; skipAt: number; moves: [number, number]; stage?: MissedRunner['stage']; code?: string }): MissedRunner {
  const checks = [60, 120].map((offsetMin, k) => ({ offsetMin, dueAt: o.skipAt + offsetMin * MIN, at: o.skipAt + offsetMin * MIN, price: 1 + o.moves[k]! / 100, movePct: o.moves[k]!, reserveUsd: 100_000 }));
  const maxMovePct = Math.max(...o.moves);
  return {
    id: `${o.mint}:${o.skipAt}`, candidateId: `spot:${o.mint}`, mint: o.mint, symbol: o.symbol, pool: null, stage: o.stage ?? 'trader', code: o.code ?? 'skip',
    detail: 'd', skipAt: o.skipAt, lastMissAt: o.skipAt, misses: 1, basePrice: 1, basePriceAt: o.skipAt + MIN, checks,
    maxMovePct, minMovePct: Math.min(...o.moves), isRunner: maxMovePct >= 25, enteredAt: null,
  };
}

const prop = (c: Candidate, over: Partial<Proposal> = {}): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liq 100000', positionId: null, createdAt: Date.now(), ...over,
});

describe('post-trade reflection', () => {
  it('turns a repeat loser into an evidence-cited block lesson', () => {
    const store = new Store(':memory:');
    const cfg = makeCfg();
    const { bad } = history(store);
    const run = reflect(store, cfg, Date.now(), 'backfill');

    expect(run.closedSeen).toBe(12);
    const coin = run.lessons.find((l) => l.predicate.feature === 'candidateId');
    expect(coin).toMatchObject({ kind: 'anti_pattern', severity: 'block', status: 'active', trades: 4, wins: 0, losses: 4, pnlUsd: -12, market: 'spot' });
    expect(coin!.tradeIds.sort()).toEqual(bad.map((p) => p.id).sort());
    expect(coin!.text).toMatch(/^Block entering WSOL again: 0W\/4L, -\$12\.00/);
    expect(coin!.evidence[0]).toMatchObject({ symbol: 'WSOL', exit: 'trader', pnlUsd: -3, pnlPct: -6 });
    expect(coin!.evidence[0]!.entryMetrics.top10Pct).toBe(40);
    // Every lesson cites trades that actually exist and closed before the reflection.
    const ids = new Set(store.listPositions('closed').map((p) => p.id));
    for (const l of run.lessons) for (const id of l.tradeIds) expect(ids.has(id)).toBe(true);
    // Stored, and logged.
    expect(store.listLessons('active').map((l) => l.id).sort()).toEqual(run.lessons.map((l) => l.id).sort());
    expect(store.recentEvents().some((e) => e.unit === 'learning' && e.kind === 'reflected')).toBe(true);
  });

  it('entry metrics come from the entry snapshot, else the scout verify event before entry', () => {
    const store = new Store(':memory:');
    const t0 = Date.now() - 10 * H;
    closedTrade(store, { id: 'snap', coin: MINT, symbol: 'WSOL', pnlUsd: 1, closedAt: t0, top10: 33 });
    store.event('spot-verify', 'verified', { id: `spot:${OTHER}`, gtScore: 71, top10: 22, profitable: 9, score: 64 });
    closedTrade(store, { id: 'old', coin: OTHER, symbol: 'OLD', pnlUsd: -1, closedAt: Date.now() + 25 * MIN }); // opened after the verify
    const [a, b] = tradeRecords(store, Date.now() + H);
    expect(a).toMatchObject({ id: 'snap', metricsSource: 'entry_snapshot' });
    expect(a!.features.top10Pct).toBe(33);
    expect(b).toMatchObject({ id: 'old', metricsSource: 'verify_event' });
    expect(b!.features).toMatchObject({ gtScore: 71, top10Pct: 22, profitableTraders: 9, scoutScore: 64 });
  });

  it('dedupes to one anti-pattern and one rule per feature, one lesson per coin, and caps at LEARNING_MAX_LESSONS', () => {
    const store = new Store(':memory:');
    history(store);
    const all = reflect(store, makeCfg(), Date.now(), 'backfill').lessons;
    const slots = all.map((l) => (l.predicate.feature === 'candidateId' ? `coin:${l.predicate.value}` : `${l.kind}:${l.predicate.feature}`));
    expect(new Set(slots).size).toBe(slots.length);
    expect(new Set(all.map((l) => l.id)).size).toBe(all.length);

    const store2 = new Store(':memory:');
    history(store2);
    const capped = reflect(store2, makeCfg({ LEARNING_MAX_LESSONS: '1' }), Date.now(), 'backfill').lessons;
    expect(capped).toHaveLength(1);
    expect(capped[0]!.id).toBe(all[0]!.id); // blocks first, then by score
    expect(all[0]!.severity).toBe('block');
  });

  it('retires lessons that drop out, keeping their record and first-seen time', () => {
    const store = new Store(':memory:');
    history(store);
    const t1 = Date.now();
    const first = reflect(store, makeCfg(), t1, 'backfill');
    expect(first.lessons.length).toBeGreaterThan(1);
    const second = reflect(store, makeCfg({ LEARNING_MAX_LESSONS: '1' }), t1 + MIN, 'periodic');
    expect(second.retired.length).toBe(first.lessons.length - 1);
    expect(second.added).toEqual([]);
    expect(second.lessons[0]!.createdAt).toBe(t1);
    const retired = store.listLessons('retired');
    expect(retired.map((l) => l.id).sort()).toEqual(second.retired.sort());
    expect(retired.every((l) => l.retiredAt === t1 + MIN)).toBe(true);
  });

  it('learns from candle setups: chasing vertical moves becomes a lesson that cites the candle feature', () => {
    const store = new Store(':memory:');
    const base = Date.now() - 48 * H;
    // Four coins bought after a big run off the 2h low all lost; four bought near the low all won.
    [0, 1, 2, 3].forEach((i) =>
      closedTrade(store, { id: `chase-${i}`, coin: `CHASE${i}`, symbol: `CH${i}`, pnlUsd: -3, closedAt: base + i * 4 * H, top10: 20, candles: { 'ohlcv.from_low_pct': 60 + i * 5, 'ohlcv.count': 24 } }),
    );
    [0, 1, 2, 3].forEach((i) =>
      closedTrade(store, { id: `base-${i}`, coin: `BASE${i}`, symbol: `BS${i}`, pnlUsd: 3, closedAt: base + i * 4 * H + H, top10: 20, candles: { 'ohlcv.from_low_pct': 3 + i, 'ohlcv.count': 24 } }),
    );
    const [rec] = tradeRecords(store, Date.now());
    expect(rec!.features.candleFromLowPct).toBe(60);
    const lessons = reflect(store, makeCfg(), Date.now(), 'backfill').lessons;
    const chase = lessons.find((l) => l.kind === 'anti_pattern' && l.predicate.feature === 'candleFromLowPct');
    expect(chase).toBeDefined();
    expect(chase!.predicate.op).toBe('gte');
    expect(chase!.tradeIds.sort()).toEqual(['chase-0', 'chase-1', 'chase-2', 'chase-3']);
    expect(chase!.text).toMatch(/above the 2h candle low/);
    const prefer = lessons.find((l) => l.kind === 'rule' && l.predicate.feature === 'candleFromLowPct');
    expect(prefer?.predicate.op).toBe('lt');
  });

  it('counts coins by symbol: a pattern one symbol dominates (> 50%, even across mints) is not a lesson', () => {
    // Six winners at top-10 0.5%, six spread losers at 30%. Winners: UGR under two mints (4 trades) + DOOM (2).
    const build = (winners: [string, string][]) => {
      const store = new Store(':memory:');
      const base = Date.now() - 48 * H;
      winners.forEach(([coin, symbol], i) => closedTrade(store, { id: `w${i}`, coin, symbol, pnlUsd: 4, closedAt: base + i * 2 * H, top10: 0.5 }));
      for (let i = 0; i < 6; i++) closedTrade(store, { id: `l${i}`, coin: `LOSE${i}`, symbol: `L${i}`, pnlUsd: -1, closedAt: base + i * 2 * H + H, top10: 30 });
      return mine(tradeRecords(store, Date.now()), makeCfg(), Date.now());
    };
    const farmed = build([['UGRa', 'UGR'], ['UGRa', 'UGR'], ['UGRb', 'ugr'], ['UGRb', 'UGR'], ['DOOM', 'DOOM'], ['DOOM', 'DOOM']]);
    expect(farmed.find((l) => l.kind === 'rule')).toBeUndefined(); // UGR holds 4/6 of every winning pattern
    expect(farmed.find((l) => l.id === 'AP:top10Pct')).toBeDefined(); // the spread losers still teach

    const spread = build([['A', 'A'], ['A', 'A'], ['B', 'B'], ['B', 'B'], ['C', 'C'], ['C', 'C']]);
    expect(spread.find((l) => l.id === 'R:top10Pct')).toMatchObject({ kind: 'rule', wins: 6, losses: 0 });
  });

  it('dominance is judged over what makes the case: a rule whose wins one coin holds is dropped, even when its losses are spread', () => {
    // The live R:scoutScore case: every win is UGR (two mints) or DOOMSDAY, but losers spread over other coins keep the
    // coin share of the whole group under 50%, so a members-only check let it through as a "prefer" rule.
    const build = (winners: [string, string][]) => {
      const store = new Store(':memory:');
      const base = Date.now() - 48 * H;
      winners.forEach(([coin, symbol], i) => closedTrade(store, { id: `w${i}`, coin, symbol, pnlUsd: 4, closedAt: base + i * 2 * H, top10: 0.5 }));
      for (let i = 0; i < 3; i++) closedTrade(store, { id: `in${i}`, coin: `IN${i}`, symbol: `IN${i}`, pnlUsd: -1, closedAt: base + i * 2 * H + H, top10: 0.5 });
      for (let i = 0; i < 6; i++) closedTrade(store, { id: `out${i}`, coin: `OUT${i}`, symbol: `O${i}`, pnlUsd: -1, closedAt: base + i * 2 * H + 30 * MIN, top10: 30 });
      return mine(tradeRecords(store, Date.now()), makeCfg(), Date.now());
    };
    const farmed = build([['UGRa', 'UGR'], ['UGRa', 'UGR'], ['UGRb', 'UGR'], ['UGRb', 'UGR'], ['DOOM', 'DOOMSDAY'], ['DOOM', 'DOOMSDAY']]);
    expect(farmed.filter((l) => l.kind === 'rule')).toEqual([]); // UGR is 4/9 of the group but 4/6 of its wins
    const spread = build([['A', 'A'], ['A', 'A'], ['B', 'B'], ['B', 'B'], ['C', 'C'], ['C', 'C']]);
    expect(spread.find((l) => l.id === 'R:top10Pct')).toMatchObject({ kind: 'rule', severity: 'prefer', wins: 6, losses: 3 });
  });

  it('an anti-pattern whose losses one coin holds is that coin\'s lesson, not a feature lesson', () => {
    const build = (losers: [string, string][]) => {
      const store = new Store(':memory:');
      const base = Date.now() - 48 * H;
      losers.forEach(([coin, symbol], i) => closedTrade(store, { id: `l${i}`, coin, symbol, pnlUsd: -3, closedAt: base + i * 2 * H, top10: 40 }));
      for (let i = 0; i < 3; i++) closedTrade(store, { id: `in${i}`, coin: `WIN${i}`, symbol: `W${i}`, pnlUsd: 1, closedAt: base + i * 2 * H + H, top10: 40 });
      for (let i = 0; i < 6; i++) closedTrade(store, { id: `out${i}`, coin: `OUT${i}`, symbol: `O${i}`, pnlUsd: 2, closedAt: base + i * 2 * H + 30 * MIN, top10: 10 });
      return mine(tradeRecords(store, Date.now()), makeCfg(), Date.now());
    };
    // PUNCH is 3/7 of the concentrated group (under 50%) but 3/4 of its losses.
    const farmed = build([['PUNCHa', 'Punch'], ['PUNCHa', 'Punch'], ['PUNCHb', 'PUNCH'], ['X', 'X']]);
    expect(farmed.find((l) => l.kind === 'anti_pattern' && l.predicate.feature === 'top10Pct')).toBeUndefined();
    const spread = build([['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D']]);
    expect(spread.find((l) => l.id === 'AP:top10Pct')).toMatchObject({ kind: 'anti_pattern', losses: 4, wins: 3 });
  });

  /**
   * The live AP:gtScore case: Punch (4 losses, plus a clone under another mint) at gt_score 90, among six other coins at 90
   * (2W/4L) and eight at 70 (4W/4L). `spread` gives Punch's four losses to four different coins instead, so no coin lesson.
   */
  const punch = (spread = false) => {
    const store = new Store(':memory:');
    const base = Date.now() - 48 * H;
    const t = (id: string, coin: string, symbol: string, pnlUsd: number, gtScore: number, i: number) =>
      closedTrade(store, { id, coin, symbol, pnlUsd, gtScore, top10: 20, closedAt: base + i * H });
    [0, 1, 2, 3].forEach((i) => t(`punch-${i}`, spread ? `P${i}` : 'PUNCHa', spread ? `P${i}` : 'Punch', -3, 90, i));
    t('punch-clone', spread ? 'PX' : 'PUNCHb', spread ? 'PX' : 'PUNCH', -3, 70, 4);
    [-1, -1, -1, -1, 2, 2].forEach((pnl, i) => t(`hi-${i}`, `HI${i}`, `HI${i}`, pnl, 90, 5 + i));
    [-1, -1, -1, -1, 2, 2, 2, 2].forEach((pnl, i) => t(`lo-${i}`, `LO${i}`, `LO${i}`, pnl, 70, 11 + i));
    return { store, trades: tradeRecords(store, Date.now()) };
  };

  it('no double counting: a coin with its own lesson teaches nothing more through a feature lesson', () => {
    // Spread over four coins, Punch's losses make gt_score ≥ 80 an anti-pattern (2W/8L vs 32% overall).
    const spread = mine(punch(true).trades, makeCfg(), Date.now());
    expect(spread.find((l) => l.id === 'AP:gtScore')).toMatchObject({ predicate: { feature: 'gtScore', op: 'gte', value: 80 }, wins: 2, losses: 8 });
    expect(spread.filter((l) => l.predicate.feature === 'candidateId')).toEqual([]);

    // As one coin they are Punch's block lesson, and only that: the feature lesson was Punch counted twice.
    const lessons = mine(punch().trades, makeCfg(), Date.now());
    expect(lessons.find((l) => l.id.startsWith('AP:coin:Punch'))).toMatchObject({ severity: 'block', wins: 0, losses: 4 });
    expect(lessons.find((l) => l.id === 'AP:gtScore')).toBeUndefined();
    const features = lessons.filter((l) => l.predicate.feature !== 'candidateId');
    expect(features.length).toBeGreaterThan(0);
    for (const l of features) {
      expect(l.tradeIds.some((id) => id.startsWith('punch'))).toBe(false); // the clone under another mint is Punch too
      expect(l.baseline.winRate).toBeCloseTo(6 / 14, 4); // measured against the 14 trades left, not all 19
    }
  });

  it('feature lessons need MIN_TRADES_TO_LEARN trades left once coin lessons take theirs', () => {
    const store = new Store(':memory:');
    const base = Date.now() - 48 * H;
    // WSOL's four losses are its block; the five trades left are too few for any feature lesson.
    [0, 1, 2, 3].forEach((i) => closedTrade(store, { id: `bad-${i}`, coin: MINT, symbol: 'WSOL', pnlUsd: -3, closedAt: base + i * H, top10: 40 }));
    [-1, -1, -1, 2, 2].forEach((pnlUsd, i) => closedTrade(store, { id: `o${i}`, coin: `O${i}`, symbol: `O${i}`, pnlUsd, closedAt: base + (5 + i) * H, top10: i < 3 ? 45 : 10 }));
    const lessons = mine(tradeRecords(store, Date.now()), makeCfg(), Date.now());
    expect(lessons.map((l) => l.predicate.feature)).toEqual(['candidateId']);
  });

  it('universe cap: a feature lesson tagging more than 60% of the verified universe is dropped; under 10 candidates the cap is skipped', () => {
    expect(MAX_UNIVERSE_COVERAGE).toBe(0.6);
    expect(MIN_UNIVERSE).toBe(10);
    const { trades } = punch(true);
    const at = (gt: number): Features => ({ ...trades[0]!.features, candidateId: `spot:U${gt}`, gtScore: gt });
    const universe = (hi: number, n: number) => ({ spot: Array.from({ length: n }, (_, i) => at(i < hi ? 95 : 50)) });
    const ap = (u?: ReturnType<typeof universe>) => mine(trades, makeCfg(), Date.now(), u).find((l) => l.id === 'AP:gtScore');

    expect(ap()).toBeDefined(); // no universe: no cap
    expect(ap(universe(7, 10))).toBeUndefined(); // 70% of verified spot would be tagged: it means "don't trade spot"
    expect(ap(universe(6, 10))).toMatchObject({ predicate: { feature: 'gtScore', op: 'gte', value: 80 } }); // 60% is allowed
    expect(ap(universe(9, 9))).toBeDefined(); // 9 candidates are too few to judge coverage
    // Coverage is per market: a stock universe never caps a spot lesson.
    expect(mine(trades, makeCfg(), Date.now(), { stock: universe(10, 10).spot.map((f) => ({ ...f, kind: 'stock' as const })) }).find((l) => l.id === 'AP:gtScore')).toBeDefined();
  });

  it('coin block lessons survive both rules, even against a universe they cover entirely', () => {
    const { trades } = punch();
    const punchFeatures = trades.find((t) => t.id === 'punch-0')!.features;
    const everywhere = { spot: Array.from({ length: 20 }, () => punchFeatures) }; // every candidate is Punch at gt_score 90
    const lessons = mine(trades, makeCfg(), Date.now(), everywhere);
    expect(lessons.find((l) => l.id.startsWith('AP:coin:Punch'))).toMatchObject({ severity: 'block', trades: 4 });
    expect(lessons.find((l) => l.id === 'AP:gtScore')).toBeUndefined();
    // Every feature lesson that survives tags at most 60% of that universe (here: none of it).
    for (const l of lessons.filter((x) => x.predicate.feature !== 'candidateId')) expect(everywhere.spot.some((f) => lessonMatches(l, f))).toBe(false);
  });

  it('reflect caps against the market\'s candidates verified in the last 24h, read from the store', () => {
    const verified = (updatedAt: number) => {
      const { store } = punch(true);
      for (let i = 0; i < 10; i++) {
        store.upsertCandidate(cand({ id: `spot:V${i}`, mint: `V${i}`, symbol: `V${i}`, updatedAt, evidence: [{ endpoint: '/x', field: 'gt_score', value: 95 }] }));
      }
      store.upsertCandidate(cand({ id: 'spot:R', mint: 'R', symbol: 'R', status: 'rejected', evidence: [{ endpoint: '/x', field: 'gt_score', value: 50 }] }));
      return reflect(store, makeCfg(), Date.now(), 'backfill').lessons.find((l) => l.id === 'AP:gtScore');
    };
    expect(verified(Date.now() - H)).toBeUndefined(); // all 10 recent verified candidates match: dropped
    expect(verified(Date.now() - UNIVERSE_WINDOW_MS - H)).toBeDefined(); // verified too long ago: no universe, no cap
  });

  it('mines each market from its own trades: every lesson names one market and cites only its trades', () => {
    const store = new Store(':memory:');
    const base = Date.now() - 48 * H;
    // The same concentration pattern loses in spot and in stocks; each market learns it on its own.
    for (const kind of ['spot', 'stock'] as const) {
      for (let i = 0; i < 4; i++) closedTrade(store, { id: `${kind}-bad${i}`, kind, coin: `${kind}B${i}`, symbol: `${kind}B${i}`, pnlUsd: -2, closedAt: base + i * 2 * H, top10: 40 });
      for (let i = 0; i < 4; i++) closedTrade(store, { id: `${kind}-ok${i}`, kind, coin: `${kind}G${i}`, symbol: `${kind}G${i}`, pnlUsd: 2, closedAt: base + i * 2 * H + H, top10: 10 });
    }
    closedTrade(store, { id: 'perp-1', kind: 'perp', coin: 'SOL', symbol: 'SOL-PERP', pnlUsd: -5, closedAt: base, top10: 40 }); // too few perps to learn from
    const lessons = mine(tradeRecords(store, Date.now()), makeCfg(), Date.now());
    expect(lessons.find((l) => l.id === 'AP:top10Pct')).toMatchObject({ market: 'spot', trades: 4 });
    expect(lessons.find((l) => l.id === 'AP:top10Pct:stock')).toMatchObject({ market: 'stock', trades: 4 });
    for (const l of lessons) {
      expect(l.market).not.toBe('all');
      expect(l.market).not.toBe('perp');
      for (const id of l.tradeIds) expect(id.startsWith(`${l.market}-`)).toBe(true);
    }
  });

  it('a spot lesson never tags, hides or blocks a tokenized stock or a perp', () => {
    const store = new Store(':memory:');
    const cfg = makeCfg();
    history(store);
    // Two more concentrated losers, so concentration loses across coins other than WSOL (WSOL's own lesson keeps its trades out of feature lessons).
    [2, 3].forEach((i) => closedTrade(store, { id: `heavy-${i}`, coin: `HEAVY${i}`, symbol: `HV${i}`, pnlUsd: -1, closedAt: Date.now() - 40 * H + i * H, top10: 45 }));
    reflect(store, cfg, Date.now(), 'backfill');
    const ap = store.listLessons('active').find((l) => l.id === 'AP:top10Pct')!;
    expect(ap).toMatchObject({ market: 'spot', predicate: { feature: 'top10Pct', op: 'gte' } });
    store.saveLesson({ ...ap, severity: 'block' }); // make it a block, so the gate would refuse a match
    const concentrated = [{ endpoint: '/x', field: 'holders.distribution_percentage.top_10', value: 45 }];
    const spot = cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'HOT', evidence: concentrated });
    const stock = cand({ id: 'stock:NVDAx', kind: 'stock', symbol: 'NVDAx', mint: OTHER, evidence: concentrated });
    const perp = cand({ id: 'perp:SOL-PERP', kind: 'perp', symbol: 'SOL-PERP', mint: null, perpMarket: 'SOL-PERP@drift_protocol', evidence: concentrated });
    const mem = traderMemory(store, cfg, [spot, stock, perp]);
    expect(mem.tags.get(spot.id)).toContain('AP:top10Pct');
    expect(mem.hidden.has(spot.id)).toBe(true);
    for (const c of [stock, perp]) {
      expect(mem.tags.get(c.id) ?? []).not.toContain('AP:top10Pct');
      expect(mem.hidden.has(c.id)).toBe(false);
      expect(selectivityCheck(store, cfg, c)).toBeNull();
    }
    expect(selectivityCheck(store, cfg, spot)?.code).toBe('learned_block');
    expect(mem.learning.antiPatterns.find((a) => a.id === 'AP:top10Pct')?.market).toBe('spot'); // the prompt names the market
  });

  it('learns nothing from fewer than six closed trades', () => {
    const store = new Store(':memory:');
    for (let i = 0; i < 5; i++) closedTrade(store, { id: `t${i}`, coin: MINT, symbol: 'WSOL', pnlUsd: -1, closedAt: Date.now() - (10 - i) * H });
    expect(reflect(store, makeCfg(), Date.now(), 'backfill').lessons).toEqual([]);
  });

  it('learningTick backfills on first run, reflects after each close and every 30 min, else waits', async () => {
    const store = new Store(':memory:');
    const cfg = makeCfg();
    const log = () => {};
    history(store);
    const t = Date.now();
    await learningTick({ store, cfg, log }, t);
    expect(store.lastLearningRun()).toMatchObject({ trigger: 'backfill', closedSeen: 12 });
    expect(store.lastLearningRun()!.lessons.length).toBeGreaterThan(0);

    await learningTick({ store, cfg, log }, t + MIN);
    expect(store.learningRuns()).toHaveLength(1);

    closedTrade(store, { id: 'new', coin: 'NEW', symbol: 'NEW', pnlUsd: 2, closedAt: t + MIN });
    await learningTick({ store, cfg, log }, t + 2 * MIN);
    expect(store.lastLearningRun()).toMatchObject({ trigger: 'close', closedSeen: 13 });

    await learningTick({ store, cfg, log }, t + 2 * MIN + PERIODIC_MS);
    expect(store.lastLearningRun()).toMatchObject({ trigger: 'periodic' });
    expect(store.learningRuns()).toHaveLength(3);
  });
});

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
});

describe('post-exit mint cooldown', () => {
  const cfg = makeCfg(); // 30 min after any exit, 120 after a loss, 360 after two losses in a row
  const now = Date.now();
  const closed = (pnlUsd: number, minAgo: number, id = 'spot:X') => ({ candidateId: id, closedAt: now - minAgo * MIN, pnlUsd });

  it('30 min after a win, 120 after a loss, 360 after two losses in a row; none for other coins', () => {
    expect(cooldownFor([closed(5, 10)], 'spot:X', now, cfg)).toMatchObject({ rule: 'after_exit', minutesLeft: 20 });
    expect(cooldownFor([closed(5, 31)], 'spot:X', now, cfg)).toBeNull();
    expect(cooldownFor([closed(-1, 100)], 'spot:X', now, cfg)).toMatchObject({ rule: 'after_loss', minutesLeft: 20, lastPnlUsd: -1 });
    expect(cooldownFor([closed(-1, 121)], 'spot:X', now, cfg)).toBeNull();
    expect(cooldownFor([closed(-1, 200), closed(-1, 300)], 'spot:X', now, cfg)).toMatchObject({ rule: 'loss_streak', minutesLeft: 160 });
    expect(cooldownFor([closed(-1, 200), closed(3, 300)], 'spot:X', now, cfg)).toBeNull(); // last loss 200 min ago > 120
    expect(cooldownFor([closed(-1, 10, 'spot:Y')], 'spot:X', now, cfg)).toBeNull();
    expect(cooldownFor([], 'spot:X', now, cfg)).toBeNull();
  });

  it('the cage refuses a re-entry inside the cooldown with code cooldown, and allows it after', async () => {
    const { ctx, store } = setup();
    const c = cand();
    store.savePosition(pos({ id: 'lost', status: 'closed', pnlUsd: -2, exitPrice: 0.96, openedAt: Date.now() - 50 * MIN, closedAt: Date.now() - 10 * MIN }));
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'cooldown' });
    expect(v.detail).toMatch(/after_loss.*110 min/);

    const { ctx: ctx2, store: store2 } = setup();
    store2.savePosition(pos({ id: 'lost', status: 'closed', pnlUsd: -2, exitPrice: 0.96, openedAt: Date.now() - 200 * MIN, closedAt: Date.now() - 121 * MIN }));
    expect(await checkProposal(ctx2, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('the trader never sees a coin that is cooling down', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand());
    store.savePosition(pos({ id: 'won', status: 'closed', pnlUsd: 2, exitPrice: 1.04, openedAt: Date.now() - 30 * MIN, closedAt: Date.now() - 5 * MIN }));
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);
    expect(market.llmCalls).toBe(0); // the only candidate is hidden and nothing is open
  });
});

describe('learned block', () => {
  it('the cage refuses a coin matching an active block lesson with code learned_block', async () => {
    const { ctx, store } = setup();
    history(store);
    reflect(store, ctx.cfg, Date.now(), 'backfill');
    const c = cand();
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'learned_block', sizeUsd: 0 });
    expect(v.detail).toMatch(/^AP:coin:WSOL/);
    // Another coin is unaffected.
    const d = cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'OK' });
    expect(selectivityCheck(store, ctx.cfg, d)).toBeNull();
  });
});

describe('sticky farm flag', () => {
  const farmVerdict = (store: Store, c: Candidate, at = Date.now() - 60 * MIN) => {
    const p = prop(c, { id: 'farm-1', createdAt: at });
    store.addProposal(p);
    store.addVerdict({ proposalId: p.id, allowed: false, code: 'chart_farm', detail: '300 recent trades average $8.31 each (under $10): bot volume', sizeUsd: 0 });
  };

  it('once the cage refused a mint as chart_farm, it stays refused (and hidden) even when its chart looks clean', async () => {
    const { ctx, store } = setup();
    const c = cand();
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
    farmVerdict(store, c);
    const v = await checkProposal(ctx, prop(c, { id: 'prop-2' }), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'chart_farm', sizeUsd: 0 });
    expect(v.detail).toMatch(/^flagged as a farm at .*bot volume.*stays refused this run$/);
    expect(traderMemory(store, ctx.cfg, [c]).hidden.has(c.id)).toBe(true);
    // Another mint is unaffected; an allowed or other-code verdict never flags.
    const d = cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'OK' });
    store.addProposal(prop(d, { id: 'other' }));
    store.addVerdict({ proposalId: 'other', allowed: false, code: 'chart_bleed', detail: 'down', sizeUsd: 0 });
    expect(selectivityCheck(store, ctx.cfg, d)).toBeNull();
    expect(store.firstRefusal(d.id, 'chart_farm')).toBeNull();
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

describe('cage invariant: learning only ever adds refusals', () => {
  /** Small seeded PRNG so the property run is reproducible. */
  function rng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('over 80 random states: allowed with learning ⇒ allowed without, same size; refused without ⇒ refused with; codes differ only by a learning code; exits identical', async () => {
    const r = rng(42);
    const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
    let added = 0;
    for (let i = 0; i < 80; i++) {
      const { ctx, store } = setup({
        MAX_OPEN_POSITIONS: pick(['1', '2', '5']),
        MAX_POSITION_USD: pick(['20', '50']),
        DAILY_LOSS_LIMIT_USD: pick(['5', '100']),
        KILL_SWITCH: pick(['true', 'false', 'false', 'false']),
      });
      if (r() < 0.6) history(store, Date.now() - pick([48, 2, 1]) * H);
      for (let k = 0; k < Math.floor(r() * 4); k++) {
        const coin = pick([MINT, OTHER, 'ELSE']);
        const ago = Math.floor(r() * 600) * MIN;
        const pnl = Math.round((r() * 10 - 6) * 100) / 100;
        store.savePosition(pos({ candidateId: `spot:${coin}`, mint: coin, status: 'closed', pnlUsd: pnl, exitPrice: 1, openedAt: Date.now() - ago - 20 * MIN, closedAt: Date.now() - ago }));
      }
      if (r() < 0.3) store.savePosition(pos({ candidateId: 'spot:ELSE', mint: 'ELSE', sizeUsd: 10 }));
      if (r() < 0.7) reflect(store, ctx.cfg, Date.now(), 'backfill');

      const c = r() < 0.7 ? cand() : cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'OTH' });
      const p = prop(c, { sizeUsd: pick([10, 40, 500]) });
      const off = { ...ctx, cfg: { ...ctx.cfg, LEARNING_GATE: false } };
      const withL = await checkProposal(ctx, p, c, 'paper');
      const without = await checkProposal(off, p, c, 'paper');
      if (withL.allowed) expect(without).toMatchObject({ allowed: true, code: withL.code, sizeUsd: withL.sizeUsd });
      // The gate sits after every rail and before the price checks, so a learned refusal may pre-empt a price refusal.
      if (!without.allowed) expect(withL.allowed, JSON.stringify({ i, withL, without })).toBe(false);
      if (withL.code !== without.code) {
        expect(['cooldown', 'chart_farm', 'learned_block']).toContain(withL.code);
        added++;
      }

      const open = store.listPositions('open')[0];
      if (open) {
        const x = prop(c, { action: 'exit', positionId: open.id, candidateId: open.candidateId });
        expect(await checkProposal(ctx, x, null, 'paper')).toEqual(await checkProposal(off, x, null, 'paper'));
      }
    }
    expect(added).toBeGreaterThan(0); // the property run did exercise the learning refusals
  });

  it('reflection, memory and the gate never write to the config', async () => {
    const deepFreeze = <T,>(o: T): T => {
      for (const v of Object.values(o as object)) if (v && typeof v === 'object') deepFreeze(v);
      return Object.freeze(o);
    };
    const cfg: Config = deepFreeze(makeCfg());
    const before = JSON.stringify(cfg);
    const store = new Store(':memory:');
    history(store);
    await learningTick({ store, cfg, log: () => {} });
    reflect(store, cfg, Date.now(), 'periodic');
    traderMemory(store, cfg, [cand()]);
    selectivityCheck(store, cfg, cand());
    expect(JSON.stringify(cfg)).toBe(before);
  });

  it('learning code never names a rail, the executor or the program allowlist', () => {
    const dir = join(import.meta.dirname, '../../src/learning');
    const RAILS = [
      'MAX_POSITION_USD', 'MAX_OPEN_POSITIONS', 'DAILY_LOSS_LIMIT_USD', 'MIN_LIQUIDITY_USD', 'MIN_GT_SCORE', 'MAX_PRICE_GAP_BPS',
      'MAX_SLIPPAGE_BPS', 'KILL_SWITCH', 'STOP_LOSS_PCT', 'TAKE_PROFIT_PCT', 'MAX_HOLD_MIN', 'REAL_TRADING', 'REAL_MAX_TRADE_USD',
      'REAL_DAILY_CAP_USD', 'PAPER_START_USD',
    ];
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      for (const k of RAILS) expect(src, `${f} names ${k}`).not.toMatch(new RegExp(`\\b${k}\\b`));
      // exec/prices.ts is the read-only CoinGecko price fetch (the missed-runner tracker re-prices skips with it); the
      // executor (exec/index, exec/jupiter) and the cage stay off limits.
      expect(src.replace(/from '\.\.\/exec\/prices\.js'/g, ''), `${f} imports the executor or cage`).not.toMatch(/from '\.\.\/(exec|cage)\//);
      expect(src, `${f} touches the allowlist`).not.toMatch(/ALLOWED_PROGRAMS|assertAllowedPrograms/);
    }
    for (const f of readdirSync(join(dir, '../exec'))) {
      expect(readFileSync(join(dir, '../exec', f), 'utf8'), `exec/${f} imports learning`).not.toMatch(/learning/);
    }
  });
});

describe('missed runners: hindsight only', () => {
  const NOW = Date.parse('2026-12-14T12:00:00Z');
  const rows = () => [
    // A sustained runner on the coin the lessons block (WSOL), a +30% pop the cage refused that faded to +20% (not a
    // runner), a dodged dump, and one older than 24 h.
    missedRow({ mint: MINT, symbol: 'WSOL', skipAt: NOW - 5 * H, moves: [40, 90], stage: 'trader', code: 'skip' }),
    missedRow({ mint: OTHER, symbol: 'HOT', skipAt: NOW - 4 * H, moves: [30, 20], stage: 'cage', code: 'learned_block' }),
    missedRow({ mint: 'DUMP1', symbol: 'DUMP', skipAt: NOW - 3 * H, moves: [-30, -50], stage: 'verify', code: 'low_liquidity' }),
    missedRow({ mint: 'OLD1', symbol: 'OLD', skipAt: NOW - 30 * H, moves: [200, 200] }),
  ];

  it('reflect() records the 24 h summary on the run, and the trader memory carries a compact copy', () => {
    const store = new Store(':memory:');
    const cfg = makeCfg();
    history(store, NOW - 48 * H);
    for (const r of rows()) store.saveMissedRunner(r);
    const run = reflect(store, cfg, NOW, 'backfill');
    expect(run.missedRunners).toMatchObject({ tracked: 3, checked: 3, runners: 1, dodged: 1, neutral: 1, badData: 0 });
    expect(run.missedRunners!.top.map((x) => x.symbol)).toEqual(['WSOL']); // OLD is outside the 24 h window
    expect(store.lastLearningRun()!.missedRunners).toEqual(run.missedRunners);

    const mem = traderMemory(store, cfg, [], NOW);
    expect(mem.learning.missedRunners).toEqual({
      checked: 3, runners: 1, dodged: 1, badData: 0,
      byReason: run.missedRunners!.byReason.slice(0, 3).map(({ badData: _, ...g }) => g),
      top: [{ symbol: 'WSOL', stage: 'trader', code: 'skip', heldPct: 90 }],
    });
  });

  it('a run from before the tracker (no field) gives null in memory', () => {
    const store = new Store(':memory:');
    history(store, NOW - 48 * H);
    const { missedRunners: _, ...old } = reflect(store, makeCfg(), NOW, 'backfill');
    store.addLearningRun({ ...old, at: NOW + 1 });
    expect(store.lastLearningRun()!.missedRunners).toBeUndefined();
    expect(traderMemory(store, makeCfg(), [], NOW).learning.missedRunners).toBeNull();
  });

  it('lessons, hiding, tags and the gate are byte-identical with and without missed_runners rows', () => {
    const cfg = makeCfg();
    const build = (withRows: boolean) => {
      const store = new Store(':memory:');
      history(store, NOW - 48 * H);
      if (withRows) for (const r of rows()) store.saveMissedRunner(r);
      const run = reflect(store, cfg, NOW, 'backfill');
      const cands = [cand(), cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'HOT' })];
      const mem = traderMemory(store, cfg, cands, NOW);
      return {
        store,
        lessons: JSON.stringify(run.lessons),
        stored: JSON.stringify(store.listLessons()),
        added: JSON.stringify([run.added, run.retired, run.scorecard, run.cooldownReplay]),
        hidden: JSON.stringify([...mem.hidden].sort()),
        tags: JSON.stringify([...mem.tags].sort()),
        rest: JSON.stringify({ ...mem.learning, reflectedAt: null, missedRunners: null }),
        gate: JSON.stringify(cands.map((c) => selectivityCheck(store, cfg, c))),
      };
    };
    const without = build(false);
    const withRows = build(true);
    expect(withRows.store.listMissedRunners()).toHaveLength(4);
    expect(JSON.parse(withRows.lessons).length).toBeGreaterThan(0);
    for (const k of ['lessons', 'stored', 'added', 'hidden', 'tags', 'rest', 'gate'] as const) expect(withRows[k], k).toBe(without[k]);
    expect(mine(tradeRecords(withRows.store, NOW), cfg, NOW)).toEqual(mine(tradeRecords(without.store, NOW), cfg, NOW));
  });
});

describe('trader memory in the prompt', () => {
  it('every tick carries the scorecard, lessons and per-candidate lesson tags; blocked coins are hidden', async () => {
    const { ctx, store, market } = setup();
    history(store);
    // Two more concentrated losers, so concentration loses across coins other than WSOL (WSOL's own lesson keeps its trades out of feature lessons).
    [2, 3].forEach((i) => closedTrade(store, { id: `heavy-${i}`, coin: `HEAVY${i}`, symbol: `HV${i}`, pnlUsd: -1, closedAt: Date.now() - 40 * H + i * H, top10: 45 }));
    reflect(store, ctx.cfg, Date.now(), 'backfill');
    store.upsertCandidate(cand()); // WSOL: blocked by its lesson
    const hot = cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'HOT', evidence: [{ endpoint: '/x', field: 'holders.distribution_percentage.top_10', value: 45 }] });
    store.upsertCandidate(hot);
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);

    const body = JSON.parse(market.llmBody!) as { messages: { role: string; content: string }[] };
    expect(body.messages[0]!.content).toBe(SYSTEM_PROMPT);
    const payload = JSON.parse(body.messages[1]!.content) as {
      learning: { scorecard: { closedTrades: number; winRate: number; expectancyUsd: number }; antiPatterns: { id: string; severity: string }[]; rules: unknown[] };
      candidates: { id: string; learned?: string[] }[];
    };
    expect(payload.learning.scorecard).toMatchObject({ closedTrades: 14, winRate: 0.3571 });
    expect(payload.learning.antiPatterns.some((a) => a.id.startsWith('AP:coin:WSOL') && a.severity === 'block')).toBe(true);
    expect(payload.candidates.map((c) => c.id)).toEqual([`spot:${OTHER}`]); // WSOL hidden
    expect(payload.learning.antiPatterns.find((a) => a.id === 'AP:top10Pct')?.severity).toBe('avoid'); // spans 6 coins, 1 win
    expect(payload.candidates[0]!.learned).toContain('AP:top10Pct'); // HOT matches the concentration anti-pattern
  });

  it('the system prompt makes the trader check anti-patterns and keeps learning inside the rails', () => {
    expect(SYSTEM_PROMPT).toMatch(/check the candidate against every antiPattern/);
    expect(SYSTEM_PROMPT).toMatch(/never allows a larger size, more positions, or any change to the rails/);
    expect(SYSTEM_PROMPT).toContain(
      "missedRunners is hindsight on coins you or the cage passed on; use it to calibrate, never to chase: the cage's rails and blocks do not change because of it.",
    );
  });

  it('LEARNING_GATE=false shows memory but hides nothing and refuses nothing', () => {
    const store = new Store(':memory:');
    const cfg = makeCfg({ LEARNING_GATE: 'false' });
    history(store);
    reflect(store, cfg, Date.now(), 'backfill');
    const m = traderMemory(store, cfg, [cand()]);
    expect(m.hidden.size).toBe(0);
    expect(m.tags.get(`spot:${MINT}`)?.length).toBeGreaterThan(0);
    expect(selectivityCheck(store, cfg, cand())).toBeNull();
  });
});

describe('stripFences', () => {
  it('unwraps a ```json fence and leaves plain JSON alone', () => {
    expect(stripFences('```json\n{"decisions":[]}\n```')).toBe('{"decisions":[]}');
    expect(stripFences('```\n{"a":1}\n```  ')).toBe('{"a":1}');
    expect(stripFences('{"a":1}')).toBe('{"a":1}');
  });
});
