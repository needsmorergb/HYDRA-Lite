import { positionsAt } from './account.js';
import type { Store } from './db.js';
import { round } from './scouts/util.js';
import type { AssetKind, Position } from './types.js';

/** The one place for closed-trade math: the trade list, its scorecard and the win/loss streak. Read-only: nothing here feeds an order. */

export type ExitType = 'take_profit' | 'stop_loss' | 'trail_stop' | 'time_stop' | 'trader';

/**
 * The exit reason the operator used to close the farmed spot positions by hand. Those closes say nothing about the
 * strategy, so the scorecard leaves them out (the report shows the totals with and without).
 */
export const MANUAL_EXIT = 'manual_farm_cleanup';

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
}

export interface Bucket {
  trades: number;
  wins: number;
  pnlUsd: number;
}

export interface Streak {
  result: 'win' | 'loss' | 'none';
  n: number;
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
  streak: Streak;
  last10: Bucket;
}

export function exitType(reason: string | null): ExitType {
  if (reason === 'take_profit' || reason === 'stop_loss' || reason === 'trail_stop' || reason === 'time_stop') return reason;
  return 'trader';
}

/** Closed trades as of `asOf`, oldest close first. Manual cleanup closes are left out unless asked for. */
export function tradeRecords(store: Store, asOf: number, { includeManual = false } = {}): TradeRecord[] {
  return positionsAt(store, asOf)
    .filter((p): p is Position & { closedAt: number; pnlUsd: number } =>
      p.status === 'closed' && p.closedAt != null && p.pnlUsd != null && (includeManual || p.exitReason !== MANUAL_EXIT))
    .sort((a, b) => a.closedAt - b.closedAt)
    .map((p) => ({
      id: p.id,
      candidateId: p.candidateId,
      symbol: p.symbol,
      kind: p.kind,
      sizeUsd: p.sizeUsd,
      pnlUsd: round(p.pnlUsd, 4),
      pnlPct: round((p.pnlUsd / p.sizeUsd) * 100, 2),
      exit: exitType(p.exitReason),
      openedAt: p.openedAt,
      closedAt: p.closedAt,
      holdMin: Math.round((p.closedAt - p.openedAt) / 60_000),
    }));
}

/**
 * The current run of wins or losses at the end of a close-ordered list (oldest first; a 0 P&L close counts as a loss).
 * The scorecard's streak and the spot loss pause (cage/cooldown.ts) both read it.
 */
export function streakOf(closedAsc: { pnlUsd: number | null }[]): Streak {
  const res = (p: { pnlUsd: number | null }) => ((p.pnlUsd ?? 0) > 0 ? 'win' : 'loss');
  const last = closedAsc.at(-1);
  if (!last) return { result: 'none', n: 0 };
  const result = res(last);
  let n = 0;
  for (let i = closedAsc.length - 1; i >= 0 && res(closedAsc[i]!) === result; i--) n++;
  return { result, n };
}

const isWin = (t: { pnlUsd: number }) => t.pnlUsd > 0;

function bucket(ts: TradeRecord[]): Bucket {
  return { trades: ts.length, wins: ts.filter(isWin).length, pnlUsd: round(ts.reduce((s, t) => s + t.pnlUsd, 0)) };
}

function groupBy(ts: TradeRecord[], key: (t: TradeRecord) => string): Record<string, Bucket> {
  const g = new Map<string, TradeRecord[]>();
  for (const t of ts) g.set(key(t), [...(g.get(key(t)) ?? []), t]);
  return Object.fromEntries([...g].map(([k, v]) => [k, bucket(v)]));
}

/** Plain account statistics: win rate, average win vs loss, expectancy, P&L by market and exit type, streak. */
export function scorecard(trades: TradeRecord[]): Scorecard {
  const ts = [...trades].sort((a, b) => a.closedAt - b.closedAt);
  const wins = ts.filter(isWin);
  const losses = ts.filter((t) => !isWin(t));
  const gross = (xs: TradeRecord[]) => xs.reduce((s, t) => s + t.pnlUsd, 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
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
    streak: streakOf(ts),
    last10: bucket(ts.slice(-10)),
  };
}
