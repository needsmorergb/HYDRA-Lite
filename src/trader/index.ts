import { randomUUID } from 'node:crypto';
import { modeFor, openExposure, paperCash, realizedToday } from '../account.js';
import { checkProposal, STALE_MS } from '../cage/index.js';
import { type Cooldown, cooldownFor } from '../cage/cooldown.js';
import { paperDeployment, slotCounts } from '../cage/slots.js';
import type { Ctx } from '../context.js';
import { createExecutor, type ExecDeps } from '../exec/index.js';
import { closePosition } from '../exits/close.js';
import { floorRails, markPositions, pnlPct, stopLossPctFor, winnerFloor } from '../exits/marks.js';
import { refreshCandles } from '../scouts/candles.js';
import { bundleCheck, farmQuarantine } from '../scouts/farm.js';
import { slotLane, type AssetKind, type CageVerdict, type Candidate, type Position, type Proposal } from '../types.js';
import { exitArguesToHold, isHardThesisBreak } from './exit-reason.js';
import { askLlm, type Decision } from './llm.js';

const KINDS: AssetKind[] = ['spot', 'stock', 'perp'];
/** Per-tick limits of the trader (code constants, not env). */
export const TRADER_LIMITS = {
  topNPerKind: 8,
  maxEntriesPerTick: 3,
  maxExitsPerTick: 5,
  minReasonChars: 12,
} as const;

/**
 * HYDRA tick: show the LLM verified candidates, open positions and the rails; take its decisions as data;
 * every enter/exit becomes a Proposal that the cage judges; only allowed ones reach the executor.
 */
export async function traderTick(ctx: Ctx, deps: ExecDeps = {}): Promise<void> {
  const { store, cfg } = ctx;
  const now = Date.now();
  // Frozen stocks are not shown as entry candidates (no candle reads for them either); open stock positions still are.
  const kinds = cfg.STOCKS_FROZEN ? KINDS.filter((k) => k !== 'stock') : KINDS;
  const listed: Candidate[] = kinds.flatMap((kind) =>
    store.listCandidates({ status: 'verified', kind, sinceMs: now - STALE_MS, limit: TRADER_LIMITS.topNPerKind }),
  );
  // Pre-entry candle check: fresh 5m pool OHLCV on every spot/stock candidate, written as ohlcv.* evidence, then re-read
  // so the trader and the cage see the same rows.
  await refreshCandles(ctx, listed, now);
  const fresh = listed.map((c) => store.getCandidate(c.id)).filter((c): c is Candidate => c?.status === 'verified');
  // Coins the cage would refuse anyway (cooling down, or flagged as a farm or a bundle) are not shown.
  const closed = store.listPositions('closed', 10_000);
  const cooling = new Map<string, Cooldown>();
  const candidates = fresh.filter((c) => {
    const wait = cooldownFor(closed, c, now, cfg);
    if (wait) cooling.set(c.id, wait);
    return !wait && !(c.kind === 'spot' && (farmQuarantine(store, c, now) || bundleCheck(c)));
  });
  const open = store.listPositions('open', 1000);
  if (candidates.length === 0 && open.length === 0) return;

  const marks = open.length ? await markPositions(ctx, open, 'cage') : new Map<string, number>();
  const byCandidate = new Map(candidates.map((c) => [c.id, c]));
  // Spot (and perps) and stocks fill separate budgets: an open stock never takes a spot slot.
  const lanes = slotCounts(open, cfg);
  const byPosition = new Map(open.map((p) => [p.id, p]));

  const payload = {
    now: new Date(now).toISOString(),
    rails: {
      killSwitch: cfg.KILL_SWITCH,
      stocksFrozen: cfg.STOCKS_FROZEN,
      maxPositionUsd: cfg.MAX_POSITION_USD,
      maxOpenPositions: cfg.MAX_OPEN_POSITIONS,
      maxStockPositions: cfg.MAX_STOCK_POSITIONS,
      slots: { spot: lanes.spot, stock: lanes.stock },
      maxDeployedPct: cfg.MAX_DEPLOYED_PCT,
      deployedUsd: round(paperDeployment(store, cfg).deployedUsd),
      maxEntriesPerTick: TRADER_LIMITS.maxEntriesPerTick,
      cashUsd: round(paperCash(store, cfg)),
      dailyLossLimitUsd: cfg.DAILY_LOSS_LIMIT_USD,
      stopLossPct: { spot: cfg.SPOT_STOP_LOSS_PCT, stock: cfg.STOP_LOSS_PCT, perp: cfg.STOP_LOSS_PCT },
      takeProfitPct: cfg.TAKE_PROFIT_PCT,
      paperCost: {
        quoted: { slippageBufferBps: cfg.PAPER_SLIPPAGE_BUFFER_BPS, txFeeUsdPerSwap: cfg.PAPER_TX_FEE_USD },
        notQuotedBps: { spot: cfg.PAPER_COST_FALLBACK_SPOT_BPS, stock: cfg.PAPER_COST_FALLBACK_STOCK_BPS, perp: cfg.PAPER_COST_FALLBACK_SPOT_BPS },
      },
      maxHoldMin: cfg.MAX_HOLD_MIN,
      profitFloor: floorRails(cfg),
      spotMinGreenExitPct: cfg.SPOT_MIN_GREEN_EXIT_PCT,
      spotMinH1BuySellRatio: cfg.SPOT_MIN_H1_BUY_SELL_RATIO,
      realMode: cfg.REAL_TRADING ? { maxTradeUsd: cfg.REAL_MAX_TRADE_USD, dailyCapUsd: cfg.REAL_DAILY_CAP_USD, kinds: ['spot', 'stock'] } : null,
    },
    account: {
      openPositions: open.length,
      openSpot: lanes.spot.open,
      openStock: lanes.stock.open,
      exposureUsd: round(openExposure(store)),
      realizedTodayPaperUsd: round(realizedToday(store, 'paper')),
      realizedTodayRealUsd: round(realizedToday(store, 'real')),
    },
    cooldowns: fresh.flatMap((c) => {
      const wait = cooling.get(c.id);
      return wait ? [{ candidateId: c.id, symbol: c.symbol, minutesLeft: wait.minutesLeft, rule: wait.rule }] : [];
    }),
    candidates: candidates.map((c) => ({
      id: c.id,
      kind: c.kind,
      stopLossPct: stopLossPctFor(cfg, c.kind),
      symbol: c.symbol,
      name: c.name,
      mint: c.mint,
      perpMarket: c.perpMarket,
      priceUsd: c.priceUsd,
      liquidityUsd: c.liquidityUsd,
      volume24hUsd: c.volume24hUsd,
      scoutScore: c.score,
      ageSec: Math.round((now - c.updatedAt) / 1000),
      evidence: c.evidence.map((e) => ({ field: e.field, value: e.value, endpoint: e.endpoint })),
    })),
    positions: open.map((p) => {
      const mark = marks.get(p.id) ?? null;
      const floor = winnerFloor(p, cfg, mark ?? undefined);
      return {
        id: p.id,
        candidateId: p.candidateId,
        kind: p.kind,
        symbol: p.symbol,
        side: p.side,
        sizeUsd: p.sizeUsd,
        entryPrice: p.entryPrice,
        // This position's own hard stop (spot 7%, stocks and perps 15%), enforced by code.
        stopLossPct: stopLossPctFor(cfg, p.kind),
        mark,
        pnlPct: mark === null ? null : round(pnlPct(p, mark)),
        // Profit floor, managed by code (see winnerFloor): best P&L seen, how far the mark is off it, and the floor once armed.
        peakPct: round(floor.peakPct),
        fromPeakPct: floor.fromPeakPct === null ? null : round(floor.fromPeakPct),
        floorArmed: floor.armed,
        floorPct: floor.floorPct === null ? null : round(floor.floorPct),
        heldMin: Math.round((now - p.openedAt) / 60_000),
      };
    }),
  };

  const out = await askLlm(cfg, payload);
  if (!out.ok) {
    store.event('trader', 'invalid_output', { error: out.error, raw: out.raw ?? null });
    ctx.log('trader', out.error);
    return;
  }

  let entries = 0;
  let exits = 0;
  for (const d of out.decisions) {
    if (d.action === 'skip') {
      store.event('trader', 'skip', { candidateId: d.candidateId ?? null, reason: d.reason });
      continue;
    }
    const why = !hasEvidence(d.reason) ? 'reason cites no numbers' : d.action === 'exit' && exitArguesToHold(d.reason) ? 'exit reason argues for holding' : null;
    if (why) {
      store.event('trader', 'dropped', { why, action: d.action, candidateId: d.candidateId ?? null, positionId: d.positionId ?? null, reason: d.reason });
      continue;
    }
    if (d.action === 'enter') {
      if (entries >= TRADER_LIMITS.maxEntriesPerTick) {
        store.event('trader', 'dropped', { why: 'entry cap per tick', candidateId: d.candidateId ?? null });
        continue;
      }
      const c = d.candidateId ? byCandidate.get(d.candidateId) : undefined;
      if (!c) {
        store.event('trader', 'dropped', { why: 'unknown candidateId', candidateId: d.candidateId ?? null });
        continue;
      }
      entries++;
      await handleEntry(ctx, d, c, deps);
    } else {
      if (exits >= TRADER_LIMITS.maxExitsPerTick) continue;
      const p = d.positionId ? byPosition.get(d.positionId) : undefined;
      if (!p) {
        store.event('trader', 'dropped', { why: 'unknown positionId', positionId: d.positionId ?? null });
        continue;
      }
      const mark = marks.get(p.id) ?? null;
      const held = isHardThesisBreak(d.reason) ? null : heldWinner(p, cfg, mark);
      if (held) {
        store.event('trader', 'dropped', { why: held, action: d.action, candidateId: p.candidateId, positionId: p.id, reason: d.reason });
        continue;
      }
      exits++;
      await handleExit(ctx, d, p, deps, mark);
    }
  }
}

/**
 * Why the trader may not sell this winner, or null: it is above its armed profit floor, or it is a green spot position under
 * SPOT_MIN_GREEN_EXIT_PCT (a scalp). Red and flat positions always pass, and so does one without a mark (nothing is known).
 */
function heldWinner(p: Position, cfg: Ctx['cfg'], mark: number | null): string | null {
  if (mark === null) return null;
  const pnl = pnlPct(p, mark);
  const { floorPct } = winnerFloor(p, cfg, mark);
  if (floorPct !== null && pnl > floorPct) return 'armed winner: the profit floor manages this exit';
  if (p.kind === 'spot' && pnl > 0 && pnl < cfg.SPOT_MIN_GREEN_EXIT_PCT) return `green scalp: spot exits under +${cfg.SPOT_MIN_GREEN_EXIT_PCT}% need a hard thesis break`;
  return null;
}

async function handleEntry(ctx: Ctx, d: Decision, c: Candidate, deps: ExecDeps): Promise<void> {
  const { store, cfg } = ctx;
  const mode = modeFor(cfg, c.kind);
  const proposal: Proposal = {
    id: randomUUID(),
    candidateId: c.id,
    action: 'enter',
    side: d.side ?? 'long',
    sizeUsd: d.sizeUsd ?? 0,
    reason: d.reason,
    positionId: null,
    createdAt: Date.now(),
  };
  store.addProposal(proposal);
  // Re-read the candidate from the store: the cage judges the stored data, not what the LLM was shown.
  const verdict: CageVerdict = await checkProposal(ctx, proposal, store.getCandidate(c.id), mode).catch((err) => ({
    proposalId: proposal.id,
    allowed: false,
    code: 'cage_error',
    detail: err instanceof Error ? err.message : String(err),
    sizeUsd: 0,
  }));
  store.addVerdict(verdict);
  if (!verdict.allowed) {
    store.event('trader', 'refused', { candidateId: c.id, symbol: c.symbol, code: verdict.code, detail: verdict.detail });
    return;
  }
  try {
    const fill = await createExecutor(ctx, mode, { ...deps, lane: 'cage' }).buy(c, verdict.sizeUsd);
    const pos: Position = {
      id: randomUUID(),
      candidateId: c.id,
      kind: c.kind,
      symbol: c.symbol,
      mint: c.mint,
      perpMarket: c.perpMarket,
      side: proposal.side,
      mode,
      sizeUsd: verdict.sizeUsd,
      qty: fill.qty,
      entryPrice: fill.price,
      status: 'open',
      exitPrice: null,
      exitReason: null,
      pnlUsd: null,
      entryTx: fill.tx,
      exitTx: null,
      openedAt: Date.now(),
      closedAt: null,
      // The round trip the cage measured with live quotes; a quoted paper close charges only the friction beyond it.
      costBps: verdict.costBps ?? null,
      lane: slotLane(c.kind),
      entryLiquidityUsd: c.liquidityUsd ?? null,
    };
    store.savePosition(pos);
    store.event('trader', 'entered', {
      positionId: pos.id, candidateId: c.id, symbol: c.symbol, mint: c.mint, side: pos.side, mode,
      sizeUsd: pos.sizeUsd, price: pos.entryPrice, tx: fill.tx, reason: d.reason, costBps: pos.costBps ?? null,
      kind: c.kind, lane: pos.lane, entryLiquidityUsd: pos.entryLiquidityUsd,
    });
  } catch (err) {
    // No position is recorded when the fill fails.
    const message = err instanceof Error ? err.message : String(err);
    ctx.log('trader', `entry failed for ${c.symbol}: ${message}`);
    store.event('trader', 'exec_failed', { candidateId: c.id, symbol: c.symbol, mode, message });
  }
}

async function handleExit(ctx: Ctx, d: Decision, p: Position, deps: ExecDeps, mark: number | null): Promise<void> {
  const { store } = ctx;
  const proposal: Proposal = {
    id: randomUUID(),
    candidateId: p.candidateId,
    action: 'exit',
    side: p.side,
    sizeUsd: p.sizeUsd,
    reason: d.reason,
    positionId: p.id,
    createdAt: Date.now(),
  };
  store.addProposal(proposal);
  const verdict = await checkProposal(ctx, proposal, store.getCandidate(p.candidateId), p.mode);
  store.addVerdict(verdict);
  if (!verdict.allowed) {
    store.event('trader', 'refused', { positionId: p.id, code: verdict.code, detail: verdict.detail });
    return;
  }
  await closePosition(ctx, p, `trader: ${d.reason}`.slice(0, 300), deps, { markAtTrigger: mark });
}

const hasEvidence = (reason: string) => reason.trim().length >= TRADER_LIMITS.minReasonChars && /\d/.test(reason);
const round = (n: number) => Math.round(n * 100) / 100;
