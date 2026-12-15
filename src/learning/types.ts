import type { Config } from '../config.js';
import type { MissedRunnerSummary } from './counterfactual.js';
import type { AssetKind } from '../types.js';

/**
 * The only config the learning engine may read. Every key here can only make entries rarer (cooldowns, blocks, a
 * smaller prompt). Cage rails (sizes, position count, loss halt, liquidity/score floors, program allowlist) are absent
 * on purpose: learning never sees them, so it cannot loosen them.
 */
export type LearningCfg = Pick<
  Config,
  'LEARNING_GATE' | 'LEARNING_MAX_LESSONS' | 'LEARNING_BLOCK_MIN_TRADES' | 'COOLDOWN_MIN' | 'COOLDOWN_AFTER_LOSS_MIN' | 'COOLDOWN_LOSS_STREAK_MIN'
>;

/** CoinGecko numbers a candidate carried when it was entered. Null when the scout did not report one. */
export interface EntryMetrics {
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  h1BuySellRatio: number | null;
  h1ChangePct: number | null;
  gtScore: number | null;
  top10Pct: number | null;
  profitableTraders: number | null;
  recentBuySellUsdRatio: number | null;
  /** Mean USD per trade in the sampled recent trades: a few cents to a few dollars is bot (farm) volume. */
  recentAvgTradeUsd: number | null;
  recentTrades: number | null;
  scoutScore: number | null;
  /** 5m pool candles at entry (CoinGecko OHLCV, last 2 h). Null on trades from before the candle check. */
  candleCount: number | null;
  candleFromHighPct: number | null;
  candleFromLowPct: number | null;
  candleMom3Pct: number | null;
  candleUpperWickPct: number | null;
  candleVolTrendRatio: number | null;
}

/** What this swarm already knew about the same coin at entry time, from its own closed trades. */
export interface HistoryFeatures {
  /** Minutes since the last exit on this coin; null on a first entry. */
  reentryMin: number | null;
  /** P&L of the last closed trade on this coin; null on a first entry. */
  prevPnlUsd: number | null;
  priorTrades: number;
  priorLosses: number;
}

export type Features = EntryMetrics & HistoryFeatures & { candidateId: string; kind: AssetKind };
export type NumericFeature = keyof EntryMetrics | keyof HistoryFeatures;

/** Per market, the features of the candidates a lesson would act on (what the gate and prompt would match it against). */
export type Universe = Partial<Record<AssetKind, Features[]>>;

/** A machine-checkable condition, so a lesson can be tested against any candidate without the LLM. */
export type Predicate =
  | { feature: NumericFeature; op: 'lt' | 'gte'; value: number }
  | { feature: 'candidateId'; op: 'eq'; value: string };

export type ExitType = 'take_profit' | 'stop_loss' | 'time_stop' | 'trader';

/** One closed trade as the learner sees it: entry-time features only, plus the outcome. */
export interface TradeRecord {
  id: string;
  candidateId: string;
  symbol: string;
  kind: AssetKind;
  sizeUsd: number;
  pnlUsd: number;
  pnlPct: number;
  exit: ExitType;
  openedAt: number;
  closedAt: number;
  holdMin: number;
  features: Features;
  /** Where the entry metrics came from: the entry snapshot, the scout's verify event before entry, or nothing. */
  metricsSource: 'entry_snapshot' | 'verify_event' | 'none';
}

export interface LessonEvidence {
  tradeId: string;
  symbol: string;
  kind: AssetKind;
  exit: ExitType;
  pnlUsd: number;
  pnlPct: number;
  openedAt: number;
  /** The feature value that put this trade in the lesson's group. */
  value: number | string | null;
  entryMetrics: Partial<EntryMetrics>;
}

/**
 * A distilled lesson. `anti_pattern` lessons make the trader skip; `block` ones are also refused by the cage gate.
 * `rule` lessons describe what won; they never relax anything, they only rank candidates the cage already allows.
 */
export interface Lesson {
  id: string;
  kind: 'rule' | 'anti_pattern';
  severity: 'block' | 'avoid' | 'prefer';
  status: 'active' | 'retired';
  market: AssetKind | 'all';
  text: string;
  predicate: Predicate;
  tradeIds: string[];
  evidence: LessonEvidence[];
  trades: number;
  wins: number;
  losses: number;
  pnlUsd: number;
  avgPnlPct: number;
  /** Win rate and mean P&L of all closed trades at the time, to compare against. */
  baseline: { winRate: number; avgPnlUsd: number };
  score: number;
  createdAt: number;
  updatedAt: number;
  retiredAt: number | null;
}

export interface Bucket {
  trades: number;
  wins: number;
  pnlUsd: number;
}

export interface Scorecard {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWinUsd: number;
  avgLossUsd: number;
  avgWinPct: number;
  avgLossPct: number;
  /** Mean realized P&L per closed trade. */
  expectancyUsd: number;
  profitFactor: number | null;
  realizedUsd: number;
  byKind: Record<string, Bucket>;
  byExit: Record<string, Bucket>;
  streak: { result: 'win' | 'loss' | 'none'; n: number };
  last10: Bucket;
}

/** What the post-exit cooldown would have done to the trades already closed (a replay, for the record). */
export interface CooldownReplay {
  blocked: number;
  blockedWins: number;
  blockedPnlUsd: number;
}

export interface LearningRun {
  id?: number;
  at: number;
  trigger: 'backfill' | 'close' | 'periodic';
  closedSeen: number;
  scorecard: Scorecard;
  /** Active lessons as they stood after this run (the dashboard reads them as of its watermark). */
  lessons: Lesson[];
  added: string[];
  retired: string[];
  cooldownReplay: CooldownReplay;
  /**
   * Hindsight on the spot coins the swarm passed on in the 24 h before this run (`missedRunnerSummary`). For the record
   * and the trader's calibration only: mining, the gate, cooldowns and the cage never read it. Absent on runs from before
   * the tracker.
   */
  missedRunners?: MissedRunnerSummary;
}
