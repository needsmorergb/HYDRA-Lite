import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';
import { perpPrices, tokenPrices } from '../exec/prices.js';
import type { Config } from '../config.js';
import type { AssetKind, Position } from '../types.js';
import { executionCost, quotedFills, type CostCfg } from '../exec/index.js';

/** Current mark per position id. Positions that cannot be marked are absent. The one marking path (exits and trader use it). */
export async function markPositions(ctx: Ctx, positions: Position[], lane: Lane): Promise<Map<string, number>> {
  const marks = new Map<string, number>();
  const spot = positions.filter((p) => p.kind !== 'perp' && p.mint);
  const perps = positions.filter((p) => p.kind === 'perp' && p.perpMarket);
  const [tp, pp] = await Promise.all([
    spot.length ? tokenPrices(ctx, spot.map((p) => p.mint!), lane).catch(() => new Map<string, number>()) : new Map<string, number>(),
    perps.length ? perpPrices(ctx, perps.map((p) => p.perpMarket!), lane).catch(() => new Map<string, number>()) : new Map<string, number>(),
  ]);
  for (const p of spot) {
    const m = tp.get(p.mint!);
    if (m) marks.set(p.id, m);
  }
  for (const p of perps) {
    const m = pp.get(p.perpMarket!);
    if (m) marks.set(p.id, m);
  }
  return marks;
}

export const direction = (p: Pick<Position, 'side'>): 1 | -1 => (p.side === 'short' ? -1 : 1);

/** P&L percent of entry, side-aware (short inverted). */
export function pnlPct(p: Pick<Position, 'side' | 'entryPrice'>, price: number): number {
  return (direction(p) * (price - p.entryPrice) * 100) / p.entryPrice;
}

/** The hard stop for a market: SPOT_STOP_LOSS_PCT for spot tokens, STOP_LOSS_PCT for stocks and perps. */
export function stopLossPctFor(cfg: Pick<Config, 'STOP_LOSS_PCT' | 'SPOT_STOP_LOSS_PCT'>, kind: AssetKind): number {
  return kind === 'spot' ? cfg.SPOT_STOP_LOSS_PCT : cfg.STOP_LOSS_PCT;
}

/** Realized/unrealized USD P&L for a position at `price`, side-aware. */
export function pnlUsd(p: Pick<Position, 'side' | 'entryPrice' | 'qty'>, price: number): number {
  return direction(p) * (price - p.entryPrice) * p.qty;
}

export interface FloorStep {
  /** Peak P&L (percent of entry) from which this step applies. */
  peakPct: number;
  /** The least P&L the step locks in. */
  floorPct: number;
  /** How far the floor trails the peak, in P&L points, once that is higher than `floorPct`. */
  trailPct: number;
}

/**
 * The stepped profit floor of spot winners, lowest step first. The exit watcher, the trader prompt and the dashboard read it
 * here. A higher peak may never lower the floor: each step's `floorPct` is at least what the step before it trails to.
 */
export const SPOT_FLOOR_STEPS: readonly FloorStep[] = [
  { peakPct: 5, floorPct: 1, trailPct: 7 }, // break-even after costs; flat until +8%
  { peakPct: 8, floorPct: 3, trailPct: 5 },
  { peakPct: 15, floorPct: 10, trailPct: 5 },
  { peakPct: 25, floorPct: 20, trailPct: 7 },
];

/** The exit config the profit floor reads (see `TRAIL_*` in config), plus the cost model its break-even must clear. */
export interface FloorCfg extends CostCfg {
  TRAIL_ARM_PCT: number;
  TRAIL_BE_PCT: number;
  TRAIL_GIVEBACK_PCT: number;
}

/** The floor settings in force, for the trader's rails and the dashboard: spot steps ([] when off), stocks and perps on `TRAIL_*`. */
export const floorRails = (cfg: Pick<FloorCfg, 'TRAIL_ARM_PCT' | 'TRAIL_BE_PCT' | 'TRAIL_GIVEBACK_PCT'>) => ({
  spotSteps: cfg.TRAIL_ARM_PCT > 0 ? SPOT_FLOOR_STEPS : [],
  stockPerp: { armAtPct: cfg.TRAIL_ARM_PCT, breakEvenPct: cfg.TRAIL_BE_PCT, givebackPct: cfg.TRAIL_GIVEBACK_PCT },
});

/** Margin (P&L points) the floor keeps above the position's full cost, so a protected winner never closes net negative. */
export const BE_MARGIN_PCT = 0.1;

type FloorPos = Pick<Position, 'side' | 'entryPrice' | 'peakPrice'> & Partial<Pick<Position, 'mode' | 'kind' | 'sizeUsd' | 'costBps'>>;

/**
 * The floor's break-even, percent of entry, at the mark: at least `TRAIL_BE_PCT`, and above what closing costs. The
 * floor fires on the mark, but a quoted exit fills under it by the sell side of the pool (about half the round trip the
 * cage measured), and the close is then charged its execution cost; both plus `BE_MARGIN_PCT` must fit under the floor.
 */
export function floorBreakEvenPct(p: FloorPos, cfg: FloorCfg): number {
  const kind = p.kind ?? 'spot';
  const costBps = p.costBps ?? null;
  const charged = p.mode && p.sizeUsd ? executionCost(cfg, { mode: p.mode, kind, sizeUsd: p.sizeUsd, costBps }).bps : 0;
  const exitImpact = quotedFills({ kind, costBps }) ? Math.max(0, costBps!) / 2 : 0;
  return Math.max(cfg.TRAIL_BE_PCT, (charged + exitImpact) / 100 + BE_MARGIN_PCT);
}

export interface WinnerFloor {
  /** Best mark since entry (`peakPrice`, or the entry price before the first mark). */
  peakPrice: number;
  /** Best P&L seen, percent of entry. */
  peakPct: number;
  /** The mark's distance below the peak in P&L points (0 at the peak); null without a mark. */
  fromPeakPct: number | null;
  /** True once the peak reached the first step (spot) or `TRAIL_ARM_PCT` (stocks, perps): from then on it closes with `trail_stop` at the floor. */
  armed: boolean;
  /** The floor's P&L, percent of entry (see `winnerFloor`). Null until armed. */
  floorPct: number | null;
  floorPrice: number | null;
}

/** The worst price a position has seen (MAE), folding in `mark` (lower for a long, higher for a short). */
export function troughOf(p: Pick<Position, 'side' | 'entryPrice' | 'troughPrice'>, mark?: number): number {
  const prev = typeof p.troughPrice === 'number' && p.troughPrice > 0 ? p.troughPrice : p.entryPrice;
  if (mark === undefined || !(mark > 0)) return prev;
  return direction(p) === 1 ? Math.min(prev, mark) : Math.max(prev, mark);
}

/** The best price a position has seen, folding in `mark` when given (higher for a long, lower for a short). */
export function peakOf(p: Pick<Position, 'side' | 'entryPrice' | 'peakPrice'>, mark?: number): number {
  const prev = typeof p.peakPrice === 'number' && p.peakPrice > 0 ? p.peakPrice : p.entryPrice;
  if (mark === undefined || !(mark > 0)) return prev;
  return direction(p) === 1 ? Math.max(prev, mark) : Math.min(prev, mark);
}

/**
 * The code-enforced profit floor: a winner may not round-trip into a loss. Pure. Never under break-even plus the position's
 * cost (`floorBreakEvenPct`).
 * - Spot: `SPOT_FLOOR_STEPS`. The highest step the peak reached sets the floor: its `floorPct`, or the peak less its
 *   `trailPct` (P&L points) when that is higher.
 * - Stocks and perps: armed at `TRAIL_ARM_PCT`, then `TRAIL_GIVEBACK_PCT` of price below the peak (above for a short).
 * `TRAIL_ARM_PCT` 0 turns it off for every market. Code exits (stop, take-profit, time stop) ignore it. Above an armed floor
 * the trader's own exit is dropped unless it states a hard thesis break (trader/exit-reason.ts), so a winner is left to trail.
 */
export function winnerFloor(p: FloorPos, cfg: FloorCfg, mark?: number): WinnerFloor {
  const peakPrice = peakOf(p, mark);
  const peakPct = pnlPct(p, peakPrice);
  const fromPeakPct = mark !== undefined && mark > 0 ? Math.max(0, peakPct - pnlPct(p, mark)) : null;
  const dir = direction(p);
  const spot = (p.kind ?? 'spot') === 'spot';
  // The epsilon keeps a peak of exactly +15% on its step (1.15 over 1 reads as 14.999999999999991%).
  const reached = (pct: number) => peakPct + 1e-9 >= pct;
  const step = spot ? SPOT_FLOOR_STEPS.findLast((s) => reached(s.peakPct)) : undefined;
  const armed = cfg.TRAIL_ARM_PCT > 0 && (spot ? step !== undefined : reached(cfg.TRAIL_ARM_PCT));
  if (!armed) return { peakPrice, peakPct, fromPeakPct, armed, floorPct: null, floorPrice: null };
  const trailed = step
    ? Math.max(step.floorPct, peakPct - step.trailPct)
    : pnlPct(p, peakPrice * (1 - (dir * cfg.TRAIL_GIVEBACK_PCT) / 100));
  const floorPct = Math.max(floorBreakEvenPct(p, cfg), trailed);
  return { peakPrice, peakPct, fromPeakPct, armed, floorPct, floorPrice: p.entryPrice * (1 + (dir * floorPct) / 100) };
}
