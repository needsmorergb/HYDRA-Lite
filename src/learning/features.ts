import { readCandles } from '../scouts/candles.js';
import type { Candidate, Position } from '../types.js';
import type { EntryMetrics, ExitType, Features, HistoryFeatures, LearningCfg, Lesson, NumericFeature, Predicate } from './types.js';

/** The one reader of entry-time CoinGecko numbers from a candidate's evidence (the last value of a field wins). */
export function entryMetrics(c: Pick<Candidate, 'evidence' | 'liquidityUsd' | 'volume24hUsd' | 'score'>): EntryMetrics {
  const v = new Map<string, number>();
  for (const e of c.evidence) {
    const n = typeof e.value === 'number' ? e.value : typeof e.value === 'string' && e.value.trim() !== '' ? Number(e.value) : NaN;
    if (Number.isFinite(n)) v.set(e.field, n);
  }
  const ratio = (a: string, b: string) => {
    const x = v.get(a);
    const y = v.get(b);
    return x === undefined || y === undefined ? null : y === 0 ? (x > 0 ? 99 : null) : round(x / y, 3);
  };
  const trades = (v.get('recent_trades.buy_count') ?? 0) + (v.get('recent_trades.sell_count') ?? 0);
  const tradedUsd = v.get('recent_trades.buy_usd');
  const k = readCandles(c);
  return {
    liquidityUsd: c.liquidityUsd,
    volume24hUsd: c.volume24hUsd,
    h1BuySellRatio: ratio('transactions.h1.buys', 'transactions.h1.sells'),
    h1ChangePct: v.get('price_change_percentage.h1') ?? null,
    gtScore: v.get('gt_score') ?? null,
    top10Pct: v.get('holders.distribution_percentage.top_10') ?? null,
    profitableTraders: v.get('traders_with_positive_realized_pnl') ?? null,
    recentBuySellUsdRatio: ratio('recent_trades.buy_usd', 'recent_trades.sell_usd'),
    recentAvgTradeUsd: trades > 0 && tradedUsd !== undefined ? round((tradedUsd + (v.get('recent_trades.sell_usd') ?? 0)) / trades, 2) : null,
    recentTrades: trades > 0 ? trades : null,
    scoutScore: c.score,
    candleCount: k ? k.count : null,
    candleFromHighPct: k?.fromHighPct ?? null,
    candleFromLowPct: k?.fromLowPct ?? null,
    candleMom3Pct: k?.mom3Pct ?? null,
    candleUpperWickPct: k?.upperWickPct ?? null,
    candleVolTrendRatio: k?.volTrendRatio ?? null,
  };
}

export const EMPTY_METRICS: EntryMetrics = {
  liquidityUsd: null, volume24hUsd: null, h1BuySellRatio: null, h1ChangePct: null, gtScore: null, top10Pct: null,
  profitableTraders: null, recentBuySellUsdRatio: null, recentAvgTradeUsd: null, recentTrades: null, scoutScore: null,
  candleCount: null, candleFromHighPct: null, candleFromLowPct: null, candleMom3Pct: null, candleUpperWickPct: null, candleVolTrendRatio: null,
};

type Closed = Pick<Position, 'candidateId' | 'closedAt' | 'pnlUsd'>;

/** Earlier exits on the same coin, newest first, as known at `at`. */
function priorOn<T extends Closed>(closed: T[], candidateId: string, at: number): T[] {
  return closed
    .filter((p) => p.candidateId === candidateId && p.closedAt != null && p.closedAt <= at)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}

export function historyFeatures(closed: Closed[], candidateId: string, at: number): HistoryFeatures {
  const prior = priorOn(closed, candidateId, at);
  const last = prior[0];
  return {
    reentryMin: last ? round((at - (last.closedAt ?? at)) / 60_000, 1) : null,
    prevPnlUsd: last ? round(last.pnlUsd ?? 0, 2) : null,
    priorTrades: prior.length,
    priorLosses: prior.filter((p) => (p.pnlUsd ?? 0) < 0).length,
  };
}

/** Features of a live candidate right now: the same shape the learner built from past entries. */
export function featuresFor(c: Candidate, closed: Closed[], now: number): Features {
  return { ...entryMetrics(c), ...historyFeatures(closed, c.id, now), candidateId: c.id, kind: c.kind };
}

export function matches(p: Predicate, f: Features): boolean {
  if (p.feature === 'candidateId') return f.candidateId === p.value;
  const x = f[p.feature];
  if (x === null || x === undefined) return false;
  return p.op === 'lt' ? x < p.value : x >= p.value;
}

/** The one lesson matcher: a lesson applies only in its own market (a spot lesson never touches a stock or a perp), then by its condition. */
export function lessonMatches(l: Pick<Lesson, 'market' | 'predicate'>, f: Features): boolean {
  return (l.market === 'all' || l.market === f.kind) && matches(l.predicate, f);
}

export const FEATURE_LABELS: Record<NumericFeature, string> = {
  liquidityUsd: 'liquidity USD',
  volume24hUsd: '24h volume USD',
  h1BuySellRatio: 'h1 buys/sells ratio',
  h1ChangePct: 'h1 price change %',
  gtScore: 'gt_score',
  top10Pct: 'top-10 holders %',
  profitableTraders: 'profitable top traders',
  recentBuySellUsdRatio: 'recent buy/sell USD ratio',
  recentAvgTradeUsd: 'average recent trade USD',
  recentTrades: 'recent trades sampled',
  scoutScore: 'scout score',
  candleCount: '5m candles of history',
  candleFromHighPct: '% from the 2h candle high',
  candleFromLowPct: '% above the 2h candle low',
  candleMom3Pct: 'last-3-candle move %',
  candleUpperWickPct: 'upper-wick share of last 3 candles %',
  candleVolTrendRatio: 'candle volume trend (recent/prior)',
  reentryMin: 'minutes since last exit on the same coin',
  prevPnlUsd: 'last P&L on the same coin (USD)',
  priorTrades: 'earlier trades on the same coin',
  priorLosses: 'earlier losses on the same coin',
};

export function describePredicate(p: Predicate, symbol?: string): string {
  if (p.feature === 'candidateId') return `entering ${symbol ?? p.value} again`;
  if (p.feature === 'prevPnlUsd' && p.value === 0) return p.op === 'lt' ? 're-entering a coin whose last trade lost' : 're-entering a coin whose last trade won';
  if (p.feature === 'reentryMin') return p.op === 'lt' ? `re-entering within ${p.value} min of the last exit on that coin` : `re-entering ${p.value}+ min after the last exit`;
  if (p.feature === 'priorLosses') return p.op === 'gte' ? `a coin that already lost ${p.value}+ times` : `a coin with fewer than ${p.value} earlier losses`;
  return `${FEATURE_LABELS[p.feature]} ${p.op === 'lt' ? '<' : '≥'} ${fmt(p.value)}`;
}

export function exitType(reason: string | null): ExitType {
  if (reason === 'take_profit' || reason === 'stop_loss' || reason === 'time_stop') return reason;
  return 'trader';
}

/**
 * Deterministic post-exit cooldown per coin: no revenge re-entry. Longer after a losing exit, longest after two losses
 * in a row on the same coin. Returns null when entry is not cooling down.
 */
export function cooldownFor(
  closed: Closed[],
  candidateId: string,
  now: number,
  cfg: Pick<LearningCfg, 'COOLDOWN_MIN' | 'COOLDOWN_AFTER_LOSS_MIN' | 'COOLDOWN_LOSS_STREAK_MIN'>,
): { untilMs: number; minutesLeft: number; rule: 'after_exit' | 'after_loss' | 'loss_streak'; lastPnlUsd: number } | null {
  const prior = priorOn(closed, candidateId, now);
  const last = prior[0];
  if (!last || last.closedAt == null) return null;
  const lastPnl = last.pnlUsd ?? 0;
  const streak = prior.length >= 2 && prior.slice(0, 2).every((p) => (p.pnlUsd ?? 0) < 0);
  const rule = streak ? 'loss_streak' : lastPnl < 0 ? 'after_loss' : 'after_exit';
  const mins = rule === 'loss_streak' ? cfg.COOLDOWN_LOSS_STREAK_MIN : rule === 'after_loss' ? cfg.COOLDOWN_AFTER_LOSS_MIN : cfg.COOLDOWN_MIN;
  const untilMs = last.closedAt + mins * 60_000;
  if (now >= untilMs) return null;
  return { untilMs, minutesLeft: Math.ceil((untilMs - now) / 60_000), rule, lastPnlUsd: round(lastPnl, 2) };
}

export function round(n: number, dp = 2): number {
  const k = 10 ** dp;
  return Math.round(n * k) / k;
}

function fmt(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e6) return `${round(n / 1e6, 2)}M`;
  if (a >= 1e3) return `${round(n / 1e3, 1)}k`;
  return String(round(n, a < 10 ? 2 : 1));
}
