import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';
import { perpPrices, tokenPrices } from '../exec/prices.js';
import type { Position } from '../types.js';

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

/** Realized/unrealized USD P&L for a position at `price`, side-aware. */
export function pnlUsd(p: Pick<Position, 'side' | 'entryPrice' | 'qty'>, price: number): number {
  return direction(p) * (price - p.entryPrice) * p.qty;
}
