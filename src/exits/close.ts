import type { Ctx } from '../context.js';
import { createExecutor, type ExecDeps } from '../exec/index.js';
import type { Position } from '../types.js';
import { pnlUsd } from './marks.js';

/** The one way a position is closed (exit watcher and trader exits both use it). A failed sell keeps the position open. */
export async function closePosition(ctx: Ctx, pos: Position, reason: string, deps: ExecDeps = {}): Promise<Position | null> {
  try {
    const ex = createExecutor(ctx, pos.mode, { ...deps, lane: 'exits' });
    const fill = await ex.sell(pos);
    const closed: Position = {
      ...pos,
      status: 'closed',
      exitPrice: fill.price,
      exitReason: reason,
      pnlUsd: pnlUsd(pos, fill.price),
      exitTx: fill.tx,
      closedAt: Date.now(),
    };
    ctx.store.savePosition(closed);
    ctx.store.event('exits', 'closed', {
      positionId: pos.id,
      symbol: pos.symbol,
      mint: pos.mint,
      side: pos.side,
      mode: pos.mode,
      reason,
      entryPrice: pos.entryPrice,
      exitPrice: fill.price,
      pnlUsd: closed.pnlUsd,
      tx: fill.tx,
    });
    return closed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log('exits', `sell failed for ${pos.symbol}: ${message}`);
    ctx.store.event('exits', 'sell_failed', { positionId: pos.id, symbol: pos.symbol, reason, message });
    return null;
  }
}
