import type { Ctx } from '../context.js';
import type { ExecDeps } from '../exec/index.js';
import { closePosition } from './close.js';
import { markPositions, pnlPct } from './marks.js';

/**
 * Exit watcher. One tick marks every open position and closes on stop-loss, take-profit or time stop.
 * Runs regardless of the kill switch or the daily loss halt: exits are never blocked.
 */
export async function exitTick(ctx: Ctx, deps: ExecDeps = {}): Promise<void> {
  const open = ctx.store.listPositions('open', 1000);
  if (open.length === 0) return;
  const marks = await markPositions(ctx, open, 'exits');
  const { STOP_LOSS_PCT, TAKE_PROFIT_PCT, MAX_HOLD_MIN } = ctx.cfg;
  const now = Date.now();
  for (const p of open) {
    const mark = marks.get(p.id);
    let reason: string | null = null;
    if (mark !== undefined) {
      const pct = pnlPct(p, mark);
      if (pct <= -STOP_LOSS_PCT) reason = 'stop_loss';
      else if (pct >= TAKE_PROFIT_PCT) reason = 'take_profit';
    }
    if (!reason && now - p.openedAt >= MAX_HOLD_MIN * 60_000) reason = 'time_stop';
    if (reason) await closePosition(ctx, p, reason, deps);
  }
}
