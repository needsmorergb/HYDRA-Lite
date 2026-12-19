import type { Ctx } from '../context.js';
import type { ExecDeps } from '../exec/index.js';
import { closePosition } from './close.js';
import { markPositions, pnlPct, stopLossPctFor, troughOf, winnerFloor } from './marks.js';

/**
 * Exit watcher. One tick marks every open position, records its extremes (best mark `peakPrice`, worst mark
 * `troughPrice`, with times, and `lastMarkAt`), and closes on stop-loss (per market: `stopLossPctFor`), take-profit,
 * the profit floor (`trail_stop`, see `winnerFloor`) or time stop. The mark that fired the exit goes to the close.
 * Runs regardless of the kill switch or the daily loss halt: exits are never blocked.
 */
export async function exitTick(ctx: Ctx, deps: ExecDeps = {}): Promise<void> {
  const open = ctx.store.listPositions('open', 1000);
  if (open.length === 0) return;
  const marks = await markPositions(ctx, open, 'exits');
  const { TAKE_PROFIT_PCT, MAX_HOLD_MIN } = ctx.cfg;
  const now = Date.now();
  for (const p of open) {
    const mark = marks.get(p.id);
    let reason: string | null = null;
    let pos = p;
    if (mark !== undefined) {
      const floor = winnerFloor(p, ctx.cfg, mark);
      const trough = troughOf(p, mark);
      const x: Parameters<typeof ctx.store.noteExtremes>[1] = { lastMarkAt: now };
      if (floor.peakPrice !== (p.peakPrice ?? p.entryPrice)) Object.assign(x, { peakPrice: floor.peakPrice, peakAt: now });
      if (trough !== (p.troughPrice ?? p.entryPrice)) Object.assign(x, { troughPrice: trough, troughAt: now });
      ctx.store.noteExtremes(p.id, x);
      pos = { ...p, ...x };
      const pct = pnlPct(p, mark);
      if (pct <= -stopLossPctFor(ctx.cfg, p.kind)) reason = 'stop_loss';
      else if (pct >= TAKE_PROFIT_PCT) reason = 'take_profit';
      else if (floor.armed && floor.floorPct != null && pct <= floor.floorPct) reason = 'trail_stop';
    }
    if (!reason && now - p.openedAt >= MAX_HOLD_MIN * 60_000) reason = 'time_stop';
    if (reason) await closePosition(ctx, pos, reason, deps, { markAtTrigger: mark ?? null });
  }
}
