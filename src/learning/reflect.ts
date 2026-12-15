import { positionsAt } from '../account.js';
import type { Ctx } from '../context.js';
import type { Store } from '../db.js';
import { missedRunnerSummary } from './counterfactual.js';
import { cooldownFor, describePredicate, EMPTY_METRICS, exitType, featuresFor, historyFeatures, lessonMatches, matches, round } from './features.js';
import type { AssetKind } from '../types.js';
import type {
  Bucket, CooldownReplay, EntryMetrics, Features, LearningCfg, LearningRun, Lesson, LessonEvidence, NumericFeature, Predicate, Scorecard, TradeRecord,
  Universe,
} from './types.js';

/**
 * Post-trade reflection. Deterministic and evidence-cited: every lesson names the closed trades behind it and the
 * condition that groups them, so it can be checked by code and audited by a person. It reads closed trades and
 * writes only the learning tables; it never reads or writes the cage rails.
 */

/** Reflection needs this many closed trades before it states any lesson. */
export const MIN_TRADES_TO_LEARN = 6;
/** A lesson needs this many trades in its group. */
export const MIN_SUPPORT = 3;
/** A pattern that covers most trades describes the market, not a mistake: groups above this share are skipped. */
export const MAX_COVERAGE = 0.6;
/** A coin at or under this win rate (over `LEARNING_BLOCK_MIN_TRADES`+ trades, net losing) is blocked, not just avoided. */
export const COIN_BLOCK_WIN_RATE = 0.2;
/** A feature pattern (not a single coin) needs this many distinct coins before it may block rather than avoid. */
export const BLOCK_MIN_COINS = 3;
/**
 * A feature pattern where one coin (by symbol) holds more than this share of the trades that make its case (the wins of a
 * rule, the losses of an anti-pattern) is that coin's lesson in disguise.
 */
export const MAX_COIN_SHARE = 0.5;
/**
 * A feature pattern that matches more than this share of the market's recently verified candidates means "don't trade
 * this market", not a mistake to avoid: it is dropped. Coin lessons are never capped.
 */
export const MAX_UNIVERSE_COVERAGE = 0.6;
/** A market with fewer recently verified candidates than this is too small to judge coverage: the cap is skipped. */
export const MIN_UNIVERSE = 10;
/** The universe reflect() caps against: each market's candidates verified (or re-verified) within this long. */
export const UNIVERSE_WINDOW_MS = 24 * 60 * 60_000;
/** With no new close, reflect again after this long anyway (keeps the progression series moving). */
export const PERIODIC_MS = 30 * 60_000;
/** Each run records the missed-runner summary over skips in this window before it (hindsight, never mined). */
export const MISSED_RUNNER_WINDOW_MS = 24 * 60 * 60_000;

const METRIC_FEATURES: (keyof EntryMetrics)[] = [
  'h1BuySellRatio', 'h1ChangePct', 'gtScore', 'top10Pct', 'profitableTraders', 'recentBuySellUsdRatio', 'recentAvgTradeUsd', 'liquidityUsd', 'volume24hUsd', 'scoutScore',
  'candleFromHighPct', 'candleFromLowPct', 'candleMom3Pct', 'candleUpperWickPct', 'candleVolTrendRatio', 'candleCount',
];
/** History features use fixed, readable cut points; metrics use the data's own quantiles. */
const FIXED_CUTS: Partial<Record<NumericFeature, number[]>> = {
  reentryMin: [30, 60, 120, 240],
  prevPnlUsd: [0],
  priorLosses: [1, 2, 3],
};
const HISTORY_FEATURES = Object.keys(FIXED_CUTS) as NumericFeature[];

// --- trades -------------------------------------------------------------

/** Closed trades as of `asOf`, each with the features it had at entry (never anything learned after it opened). */
export function tradeRecords(store: Store, asOf: number): TradeRecord[] {
  const closed = positionsAt(store, asOf).filter((p) => p.status === 'closed' && p.closedAt != null && p.pnlUsd != null);
  const snapshots = new Map<string, Partial<EntryMetrics>>();
  for (const e of store.eventsOf('trader', 'entered', asOf)) {
    const b = e.body as { positionId?: string; entryMetrics?: Partial<EntryMetrics> };
    if (b.positionId && b.entryMetrics) snapshots.set(b.positionId, b.entryMetrics);
  }
  const verified = new Map<string, { at: number; gtScore?: number; top10?: number; profitable?: number; score?: number }[]>();
  for (const e of store.eventsOf('spot-verify', 'verified', asOf)) {
    const b = e.body as { id?: string; gtScore?: number; top10?: number; profitable?: number; score?: number };
    if (!b.id) continue;
    const list = verified.get(b.id) ?? [];
    list.push({ at: e.at, ...b });
    verified.set(b.id, list);
  }

  return closed
    .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0))
    .map((p) => {
      const snap = snapshots.get(p.id);
      let metrics: EntryMetrics = EMPTY_METRICS;
      let metricsSource: TradeRecord['metricsSource'] = 'none';
      if (snap) {
        metrics = { ...EMPTY_METRICS, ...snap };
        metricsSource = 'entry_snapshot';
      } else {
        // Trades from before entry snapshots existed: the scout's own verify event at or before the entry.
        const v = (verified.get(p.candidateId) ?? []).filter((x) => x.at <= p.openedAt).at(-1);
        if (v) {
          metrics = { ...EMPTY_METRICS, gtScore: num(v.gtScore), top10Pct: num(v.top10), profitableTraders: num(v.profitable), scoutScore: num(v.score) };
          metricsSource = 'verify_event';
        }
      }
      const pnlUsd = p.pnlUsd ?? 0;
      return {
        id: p.id,
        candidateId: p.candidateId,
        symbol: p.symbol,
        kind: p.kind,
        sizeUsd: p.sizeUsd,
        pnlUsd: round(pnlUsd, 4),
        pnlPct: round((pnlUsd / p.sizeUsd) * 100, 2),
        exit: exitType(p.exitReason),
        openedAt: p.openedAt,
        closedAt: p.closedAt!,
        holdMin: Math.round((p.closedAt! - p.openedAt) / 60_000),
        features: { ...metrics, ...historyFeatures(closed, p.candidateId, p.openedAt), candidateId: p.candidateId, kind: p.kind },
        metricsSource,
      };
    });
}

// --- scorecard ----------------------------------------------------------

const isWin = (t: { pnlUsd: number }) => t.pnlUsd > 0;

function bucket(ts: TradeRecord[]): Bucket {
  return { trades: ts.length, wins: ts.filter(isWin).length, pnlUsd: round(ts.reduce((s, t) => s + t.pnlUsd, 0)) };
}

function groupBy(ts: TradeRecord[], key: (t: TradeRecord) => string): Record<string, Bucket> {
  const g = new Map<string, TradeRecord[]>();
  for (const t of ts) g.set(key(t), [...(g.get(key(t)) ?? []), t]);
  return Object.fromEntries([...g].map(([k, v]) => [k, bucket(v)]));
}

/** Rolling self-performance: win rate, average win vs loss, expectancy, P&L by market and exit type, streak. */
export function scorecard(trades: TradeRecord[]): Scorecard {
  const ts = [...trades].sort((a, b) => a.closedAt - b.closedAt);
  const wins = ts.filter(isWin);
  const losses = ts.filter((t) => !isWin(t));
  const gross = (xs: TradeRecord[]) => xs.reduce((s, t) => s + t.pnlUsd, 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  let n = 0;
  const lastResult = ts.length ? (isWin(ts.at(-1)!) ? 'win' : 'loss') : 'none';
  for (let i = ts.length - 1; i >= 0 && (isWin(ts[i]!) ? 'win' : 'loss') === lastResult; i--) n++;
  return {
    trades: ts.length,
    wins: wins.length,
    losses: losses.length,
    winRate: ts.length ? round(wins.length / ts.length, 4) : 0,
    avgWinUsd: round(mean(wins.map((t) => t.pnlUsd))),
    avgLossUsd: round(mean(losses.map((t) => t.pnlUsd))),
    avgWinPct: round(mean(wins.map((t) => t.pnlPct))),
    avgLossPct: round(mean(losses.map((t) => t.pnlPct))),
    expectancyUsd: ts.length ? round(gross(ts) / ts.length, 3) : 0,
    profitFactor: losses.length && gross(losses) !== 0 ? round(gross(wins) / Math.abs(gross(losses)), 2) : null,
    realizedUsd: round(gross(ts)),
    byKind: groupBy(ts, (t) => t.kind),
    byExit: groupBy(ts, (t) => t.exit),
    streak: { result: lastResult, n },
    last10: bucket(ts.slice(-10)),
  };
}

/** What the post-exit cooldown would have refused among trades already taken. */
export function cooldownReplay(trades: TradeRecord[], cfg: LearningCfg): CooldownReplay {
  const blocked = trades.filter((t) => cooldownFor(trades, t.candidateId, t.openedAt, cfg) !== null);
  return { blocked: blocked.length, blockedWins: blocked.filter(isWin).length, blockedPnlUsd: round(blocked.reduce((s, t) => s + t.pnlUsd, 0)) };
}

// --- mining -------------------------------------------------------------

interface Group {
  predicate: Predicate;
  members: TradeRecord[];
}

/** Cut points between the data's own quantiles (readable, 2 significant digits). */
function quantileCuts(values: number[]): number[] {
  const xs = [...new Set(values)].sort((a, b) => a - b);
  if (xs.length < 2) return [];
  const cuts = new Set<number>();
  for (const q of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    const i = Math.min(xs.length - 2, Math.max(0, Math.floor(q * (xs.length - 1))));
    cuts.add(sig2((xs[i]! + xs[i + 1]!) / 2));
  }
  return [...cuts];
}

/** The groups a lesson may name: one per coin (`'coin'`), or one per feature cut and side (`'feature'`). */
function candidateGroups(trades: TradeRecord[], of: 'coin' | 'feature'): Group[] {
  const groups: Group[] = [];
  if (of === 'coin') {
    const byCoin = new Map<string, TradeRecord[]>();
    for (const t of trades) byCoin.set(t.candidateId, [...(byCoin.get(t.candidateId) ?? []), t]);
    for (const [candidateId, members] of byCoin) groups.push({ predicate: { feature: 'candidateId', op: 'eq', value: candidateId }, members });
    return groups;
  }
  for (const feature of [...METRIC_FEATURES, ...HISTORY_FEATURES]) {
    const known = trades.filter((t) => t.features[feature] != null);
    if (known.length < MIN_SUPPORT) continue;
    const cuts = FIXED_CUTS[feature] ?? quantileCuts(known.map((t) => t.features[feature] as number));
    for (const value of cuts) {
      for (const op of ['lt', 'gte'] as const) {
        const predicate: Predicate = { feature, op, value };
        groups.push({ predicate, members: known.filter((t) => matches(predicate, t.features)) });
      }
    }
  }
  return groups;
}

/**
 * Turns closed trades into at most `LEARNING_MAX_LESSONS` lessons, blocks first, then ranked by dollars explained. Each
 * market (spot, stock, perp) is mined from its own trades against its own baseline, so every lesson belongs to one market
 * and never touches another (a spot scout score says nothing about a tokenized stock). `universe` is, per market, the
 * candidates a lesson would act on (see `verifiedUniverse`); a market without one skips the coverage cap. Pure: same
 * trades and universe, same lessons.
 */
export function mine(trades: TradeRecord[], cfg: LearningCfg, now: number, universe: Universe = {}): Lesson[] {
  const byMarket = new Map<AssetKind, TradeRecord[]>();
  for (const t of trades) byMarket.set(t.kind, [...(byMarket.get(t.kind) ?? []), t]);
  const all = [...byMarket].flatMap(([market, ts]) => mineMarket(market, ts, cfg, now, universe[market] ?? []));
  // Blocks first (they are the lessons the cage enforces), then by dollars explained.
  const blockFirst = (l: Lesson) => (l.severity === 'block' ? 0 : 1);
  return all.sort((a, b) => blockFirst(a) - blockFirst(b) || b.score - a.score).slice(0, cfg.LEARNING_MAX_LESSONS);
}

/**
 * One market's lessons: one per repeat-losing coin, then at most one anti-pattern and one rule per feature. Coins are
 * counted by symbol, so one token under several mints (a farm's clones) is one coin. A coin that got its own lesson is
 * taught once: its trades (every mint of its symbol) are left out of the feature mining, which then needs
 * `MIN_TRADES_TO_LEARN` of the rest and measures against their baseline. No coin may hold more than `MAX_COIN_SHARE` of a
 * rule's wins or of an anti-pattern's losses (else it is that coin's lesson in disguise), so a farm's run of wins never
 * survives as a "prefer" rule; a feature pattern blocks only when it spans `BLOCK_MIN_COINS`, and is dropped when it
 * matches more than `MAX_UNIVERSE_COVERAGE` of a universe of at least `MIN_UNIVERSE` candidates.
 */
function mineMarket(market: AssetKind, trades: TradeRecord[], cfg: LearningCfg, now: number, universe: Features[]): Lesson[] {
  if (trades.length < MIN_TRADES_TO_LEARN) return [];
  const coins = bestLessons(market, trades, candidateGroups(trades, 'coin'), cfg, now, []);
  const taughtIds = new Set(coins.map((l) => String(l.predicate.value)));
  const taught = new Set(trades.filter((t) => taughtIds.has(t.candidateId)).map(coinKey));
  const rest = trades.filter((t) => !taught.has(coinKey(t)));
  if (rest.length < MIN_TRADES_TO_LEARN) return coins;
  return [...coins, ...bestLessons(market, rest, candidateGroups(rest, 'feature'), cfg, now, universe)];
}

/** The best lesson per slot (feature and kind, or coin) among `groups`, judged against the baseline of `trades`. */
function bestLessons(market: AssetKind, trades: TradeRecord[], groups: Group[], cfg: LearningCfg, now: number, universe: Features[]): Lesson[] {
  const sc = scorecard(trades);
  const baseline = { winRate: sc.winRate, avgPnlUsd: sc.expectancyUsd };
  const best = new Map<string, Lesson>(); // one per feature (or per coin)
  const capped = universe.length >= MIN_UNIVERSE;

  for (const g of groups) {
    const n = g.members.length;
    if (n < MIN_SUPPORT || n > trades.length * MAX_COVERAGE) continue;
    const perCoin = g.predicate.feature === 'candidateId';
    const wins = g.members.filter(isWin).length;
    const losses = n - wins;
    const pnl = g.members.reduce((s, t) => s + t.pnlUsd, 0);
    const winRate = wins / n;
    let kind: Lesson['kind'] | null = null;
    let score = 0;
    if (losses >= MIN_SUPPORT && pnl < 0 && winRate < baseline.winRate) {
      kind = 'anti_pattern';
      score = -pnl * (losses / n);
    } else if (!perCoin && wins >= 2 && pnl > 0 && winRate >= 0.5 && winRate > baseline.winRate) {
      kind = 'rule';
      score = pnl * (wins / n);
    }
    if (!kind) continue;
    if (!perCoin && topCoinShare(g.members.filter((t) => isWin(t) === (kind === 'rule'))) > MAX_COIN_SHARE) continue;
    if (!perCoin && capped && universeShare(market, g.predicate, universe) > MAX_UNIVERSE_COVERAGE) continue;
    const coins = new Set(g.members.map(coinKey)).size;
    const slot = perCoin ? `coin:${g.predicate.value}` : `${kind}:${g.predicate.feature}`;
    const prev = best.get(slot);
    if (prev && prev.score >= score) continue;
    best.set(slot, lesson(g, kind, score, { wins, losses, pnl, baseline, coins }, market, cfg, now));
  }
  return [...best.values()];
}

/** The share of `universe` a lesson with this predicate would tag, by the one lesson matcher the gate and prompt use. */
function universeShare(market: AssetKind, predicate: Predicate, universe: Features[]): number {
  return universe.filter((f) => lessonMatches({ market, predicate }, f)).length / universe.length;
}

/**
 * The universe reflect() caps feature lessons against: each market's candidates verified within `UNIVERSE_WINDOW_MS`,
 * with the features the gate would see now. Read-only. `trades` stand in for the closed positions (same history).
 */
export function verifiedUniverse(store: Store, trades: TradeRecord[], now: number): Universe {
  const universe: Universe = {};
  for (const c of store.listCandidates({ status: 'verified', sinceMs: now - UNIVERSE_WINDOW_MS, limit: 100_000 })) {
    (universe[c.kind] ??= []).push(featuresFor(c, trades, now));
  }
  return universe;
}

/** One coin per symbol: a token relaunched or farmed under several mints still counts once. */
const coinKey = (t: TradeRecord) => (t.symbol || t.candidateId).trim().toUpperCase();

/** The largest share one coin holds of these trades (1 when there are none, so an empty case never passes). */
function topCoinShare(ts: TradeRecord[]): number {
  if (!ts.length) return 1;
  const n = new Map<string, number>();
  for (const t of ts) n.set(coinKey(t), (n.get(coinKey(t)) ?? 0) + 1);
  return Math.max(...n.values()) / ts.length;
}

function lesson(
  g: Group,
  kind: Lesson['kind'],
  score: number,
  s: { wins: number; losses: number; pnl: number; baseline: Lesson['baseline']; coins: number },
  market: AssetKind,
  cfg: LearningCfg,
  now: number,
): Lesson {
  const p = g.predicate;
  const n = g.members.length;
  const symbol = g.members[0]?.symbol;
  const avgPct = g.members.reduce((x, t) => x + t.pnlPct, 0) / n;
  const severity: Lesson['severity'] =
    kind === 'rule'
      ? 'prefer'
      : n >= cfg.LEARNING_BLOCK_MIN_TRADES &&
          (p.feature === 'candidateId' ? s.wins / n <= COIN_BLOCK_WIN_RATE : s.wins === 0 && s.coins >= BLOCK_MIN_COINS)
        ? 'block'
        : 'avoid';
  const ordered = [...g.members].sort((a, b) => (kind === 'rule' ? b.pnlUsd - a.pnlUsd : a.pnlUsd - b.pnlUsd));
  const examples = ordered.slice(0, 2).map((t) => `${t.symbol} ${signed(t.pnlPct)}% (${t.exit})`).join(', ');
  const stats = `${s.wins}W/${s.losses}L, ${money(s.pnl)}, avg ${signed(round(avgPct, 1))}% vs ${Math.round(s.baseline.winRate * 100)}% win rate overall`;
  const what = describePredicate(p, symbol);
  const text =
    kind === 'rule'
      ? `Prefer ${what}: ${stats}. Best: ${examples}.`
      : `${severity === 'block' ? 'Block' : 'Avoid'} ${what}: ${stats}. Worst: ${examples}.`;
  // Spot keeps the bare feature id; the other markets carry theirs, so the same feature can teach each market separately.
  const id =
    p.feature === 'candidateId'
      ? `AP:coin:${symbol ?? '?'}:${String(p.value).slice(-4)}`
      : `${kind === 'rule' ? 'R' : 'AP'}:${p.feature}${market === 'spot' ? '' : `:${market}`}`;
  return {
    id,
    kind,
    severity,
    status: 'active',
    market,
    text,
    predicate: p,
    tradeIds: g.members.map((t) => t.id).slice(0, 50),
    evidence: ordered.slice(0, 6).map((t): LessonEvidence => ({
      tradeId: t.id,
      symbol: t.symbol,
      kind: t.kind,
      exit: t.exit,
      pnlUsd: round(t.pnlUsd),
      pnlPct: t.pnlPct,
      openedAt: t.openedAt,
      value: p.feature === 'candidateId' ? t.candidateId : t.features[p.feature],
      entryMetrics: Object.fromEntries(Object.entries(t.features).filter(([k, v]) => v != null && k in EMPTY_METRICS)) as Partial<EntryMetrics>,
    })),
    trades: n,
    wins: s.wins,
    losses: s.losses,
    pnlUsd: round(s.pnl),
    avgPnlPct: round(avgPct),
    baseline: { winRate: s.baseline.winRate, avgPnlUsd: s.baseline.avgPnlUsd },
    score: round(score, 4),
    createdAt: now,
    updatedAt: now,
    retiredAt: null,
  };
}

// --- the loop -----------------------------------------------------------

/** One reflection: rebuild lessons from every closed trade, keep their history, record the run. */
export function reflect(store: Store, cfg: LearningCfg, now: number, trigger: LearningRun['trigger']): LearningRun {
  const trades = tradeRecords(store, now);
  const fresh = mine(trades, cfg, now, verifiedUniverse(store, trades, now));
  const known = new Map(store.listLessons().map((l) => [l.id, l]));
  const added: string[] = [];
  const active: Lesson[] = [];
  for (const l of fresh) {
    const prev = known.get(l.id);
    if (!prev || prev.status !== 'active') added.push(l.id);
    const kept: Lesson = { ...l, createdAt: prev?.createdAt ?? now, updatedAt: now };
    store.saveLesson(kept);
    active.push(kept);
  }
  const retired: string[] = [];
  const keep = new Set(fresh.map((l) => l.id));
  for (const prev of known.values()) {
    if (prev.status === 'active' && !keep.has(prev.id)) {
      store.saveLesson({ ...prev, status: 'retired', retiredAt: now, updatedAt: now });
      retired.push(prev.id);
    }
  }
  const run: LearningRun = {
    at: now,
    trigger,
    closedSeen: trades.length,
    scorecard: scorecard(trades),
    lessons: active,
    added,
    retired,
    cooldownReplay: cooldownReplay(trades, cfg),
    // Read after mining and never passed to it: lessons are the same with or without missed-runner rows. Runners in it
    // are sustained, liquid winners only; dumps and bad prints are counted apart and never as runners.
    missedRunners: missedRunnerSummary(store, now - MISSED_RUNNER_WINDOW_MS, now, 5),
  };
  store.addLearningRun(run);
  store.event('learning', 'reflected', { trigger, closedSeen: trades.length, active: active.length, added, retired });
  return run;
}

/** Periodic runner body: backfill on first run, reflect after every new close, and every 30 min regardless. */
export async function learningTick(ctx: Pick<Ctx, 'store' | 'cfg' | 'log'>, now = Date.now()): Promise<void> {
  const last = ctx.store.lastLearningRun();
  const closedSeen = positionsAt(ctx.store, now).filter((p) => p.status === 'closed').length;
  const trigger: LearningRun['trigger'] | null = !last
    ? 'backfill'
    : closedSeen !== last.closedSeen
      ? 'close'
      : now - last.at >= PERIODIC_MS
        ? 'periodic'
        : null;
  if (!trigger) return;
  const run = reflect(ctx.store, ctx.cfg, now, trigger);
  ctx.log('learning', `${trigger}: ${run.closedSeen} closed, ${run.lessons.length} lessons (+${run.added.length} -${run.retired.length})`);
}

const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const signed = (x: number) => (x > 0 ? '+' : '') + x.toFixed(1);
const money = (x: number) => (x < 0 ? '-$' : '+$') + Math.abs(x).toFixed(2);
/** Two significant digits, so cut points read as 1.3 or 85k, not 1.2874. */
function sig2(x: number): number {
  return x === 0 ? 0 : Number(x.toPrecision(2));
}
