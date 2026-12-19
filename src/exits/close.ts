import type { Ctx } from '../context.js';
import { createExecutor, executionCost, type ExecDeps } from '../exec/index.js';
import type { Position } from '../types.js';
import { direction, pnlPct, pnlUsd, stopLossPctFor } from './marks.js';

export interface CloseOpts {
  /** The mark that fired the exit (exit watcher or the trader's view); null/absent when there was none. */
  markAtTrigger?: number | null;
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * The one way a position is closed (exit watcher and trader exits both use it). A failed sell keeps the position open.
 * A paper close is charged its execution cost (`executionCost`): `pnlUsd` is net, `grossPnlUsd` and `feeUsd` show the
 * split. The closed event carries the exit telemetry the diagnostics read: the mark at trigger, how far the fill was
 * from it (`exitSlipBps`, positive = worse), and for a stop-loss how many points past the stop it filled (`stopSlipPts`).
 */
export async function closePosition(ctx: Ctx, pos: Position, reason: string, deps: ExecDeps = {}, opts: CloseOpts = {}): Promise<Position | null> {
  try {
    const ex = createExecutor(ctx, pos.mode, { ...deps, lane: 'exits' });
    const fill = await ex.sell(pos);
    const gross = pnlUsd(pos, fill.price);
    const cost = executionCost(ctx.cfg, pos);
    const mark = opts.markAtTrigger != null && opts.markAtTrigger > 0 ? opts.markAtTrigger : null;
    const exitPct = pnlPct(pos, fill.price);
    const exitSlipBps = mark === null ? null : r4((direction(pos) * (mark - fill.price) * 10_000) / mark);
    const stopPct = reason === 'stop_loss' ? -stopLossPctFor(ctx.cfg, pos.kind) : null;
    const stopSlipPts = stopPct === null ? null : r4(Math.max(0, stopPct - exitPct));
    const closed: Position = {
      ...pos,
      status: 'closed',
      exitPrice: fill.price,
      exitReason: reason,
      pnlUsd: gross - cost.usd,
      grossPnlUsd: gross,
      feeUsd: cost.usd,
      markAtTrigger: mark,
      exitTx: fill.tx,
      closedAt: Date.now(),
    };
    ctx.store.savePosition(closed);
    ctx.store.event('exits', 'closed', {
      positionId: pos.id,
      candidateId: pos.candidateId,
      kind: pos.kind,
      lane: pos.lane ?? (pos.kind === 'stock' ? 'stock' : 'spot'),
      symbol: pos.symbol,
      mint: pos.mint,
      side: pos.side,
      mode: pos.mode,
      reason,
      entryPrice: pos.entryPrice,
      exitPrice: fill.price,
      pnlUsd: closed.pnlUsd,
      grossPnlUsd: gross,
      feeUsd: cost.usd,
      costBps: r4(cost.bps),
      quoted: cost.quoted,
      measuredRoundTripBps: pos.costBps ?? null,
      markAtTrigger: mark,
      exitPct: r4(exitPct),
      exitSlipBps,
      stopPct,
      stopSlipPts,
      peakPrice: pos.peakPrice ?? null,
      troughPrice: pos.troughPrice ?? null,
      maePct: pos.troughPrice ? r4(pnlPct(pos, pos.troughPrice)) : null,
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
