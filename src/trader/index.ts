import { randomUUID } from 'node:crypto';
import { modeFor, openExposure, paperCash, realizedToday } from '../account.js';
import { checkProposal, STALE_MS } from '../cage/index.js';
import type { Ctx } from '../context.js';
import { createExecutor, type ExecDeps } from '../exec/index.js';
import { closePosition } from '../exits/close.js';
import { markPositions, pnlPct } from '../exits/marks.js';
import { entryMetrics } from '../learning/features.js';
import { traderMemory } from '../learning/memory.js';
import { refreshCandles } from '../scouts/candles.js';
import type { AssetKind, Candidate, Position, Proposal } from '../types.js';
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
  const listed: Candidate[] = KINDS.flatMap((kind) =>
    store.listCandidates({ status: 'verified', kind, sinceMs: now - STALE_MS, limit: TRADER_LIMITS.topNPerKind }),
  );
  // Pre-entry candle check: fresh 5m pool OHLCV on every spot/stock candidate, written as ohlcv.* evidence, then re-read
  // so the trader, the learning gate and the entry snapshot all see the same rows.
  await refreshCandles(ctx, listed, now);
  const fresh = listed.map((c) => store.getCandidate(c.id)).filter((c): c is Candidate => c?.status === 'verified');
  // Closed-loop memory: coins the cage would refuse (cooling down after an exit, or matching a block lesson) are not
  // shown at all; the rest carry the lessons they match.
  const memory = traderMemory(store, cfg, fresh, now);
  const candidates = fresh.filter((c) => !memory.hidden.has(c.id));
  const open = store.listPositions('open', 1000);
  if (candidates.length === 0 && open.length === 0) return;

  const marks = open.length ? await markPositions(ctx, open, 'cage') : new Map<string, number>();
  const byCandidate = new Map(candidates.map((c) => [c.id, c]));
  const byPosition = new Map(open.map((p) => [p.id, p]));

  const payload = {
    now: new Date(now).toISOString(),
    rails: {
      killSwitch: cfg.KILL_SWITCH,
      maxPositionUsd: cfg.MAX_POSITION_USD,
      maxOpenPositions: cfg.MAX_OPEN_POSITIONS,
      maxEntriesPerTick: TRADER_LIMITS.maxEntriesPerTick,
      cashUsd: round(paperCash(store, cfg)),
      dailyLossLimitUsd: cfg.DAILY_LOSS_LIMIT_USD,
      stopLossPct: cfg.STOP_LOSS_PCT,
      takeProfitPct: cfg.TAKE_PROFIT_PCT,
      maxHoldMin: cfg.MAX_HOLD_MIN,
      realMode: cfg.REAL_TRADING ? { maxTradeUsd: cfg.REAL_MAX_TRADE_USD, dailyCapUsd: cfg.REAL_DAILY_CAP_USD, kinds: ['spot', 'stock'] } : null,
    },
    account: {
      openPositions: open.length,
      exposureUsd: round(openExposure(store)),
      realizedTodayPaperUsd: round(realizedToday(store, 'paper')),
      realizedTodayRealUsd: round(realizedToday(store, 'real')),
    },
    learning: memory.learning,
    candidates: candidates.map((c) => ({
      id: c.id,
      kind: c.kind,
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
      ...(memory.tags.has(c.id) ? { learned: memory.tags.get(c.id) } : {}),
    })),
    positions: open.map((p) => {
      const mark = marks.get(p.id) ?? null;
      return {
        id: p.id,
        candidateId: p.candidateId,
        symbol: p.symbol,
        side: p.side,
        sizeUsd: p.sizeUsd,
        entryPrice: p.entryPrice,
        mark,
        pnlPct: mark === null ? null : round(pnlPct(p, mark)),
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
      exits++;
      await handleExit(ctx, d, p, deps);
    }
  }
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
  const verdict = await checkProposal(ctx, proposal, store.getCandidate(c.id), mode).catch((err) => ({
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
    };
    store.savePosition(pos);
    store.event('trader', 'entered', {
      positionId: pos.id, candidateId: c.id, symbol: c.symbol, mint: c.mint, side: pos.side, mode,
      sizeUsd: pos.sizeUsd, price: pos.entryPrice, tx: fill.tx, reason: d.reason,
      // What the coin looked like at entry, so reflection learns from entry-time numbers, not later ones.
      entryMetrics: entryMetrics(c),
    });
  } catch (err) {
    // No position is recorded when the fill fails.
    const message = err instanceof Error ? err.message : String(err);
    ctx.log('trader', `entry failed for ${c.symbol}: ${message}`);
    store.event('trader', 'exec_failed', { candidateId: c.id, symbol: c.symbol, mode, message });
  }
}

async function handleExit(ctx: Ctx, d: Decision, p: Position, deps: ExecDeps): Promise<void> {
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
  await closePosition(ctx, p, `trader: ${d.reason}`.slice(0, 300), deps);
}

/**
 * Phrases that argue for keeping a position open. An exit whose own reason says to hold (the model had no "hold" action and
 * sent an exit) is contradictory: it is dropped, never executed. Narrow on purpose: an exit that says "held 234 min" or
 * "no momentum to justify it" still argues for exiting and passes.
 */
const HOLD_RATIONALE: RegExp[] = [
  /\b(?:keep|keeping|leave|leaving)\s+(?:it|this|the\s+(?:position|trade))\s+open\b/i,
  /\b(?:rather\s+than|instead\s+of)\s+(?:exit|exiting|selling|closing)\b/i,
  /\b(?:keep|keeping|continue|continuing)\s+(?:to\s+)?(?:hold|holding)\b/i,
  /^\s*(?:hold|holding)\b/i,
  /\bno\s+(?:sign\s+of\s+(?:a\s+)?)?thesis\s+break/i,
  /\bthesis\s+(?:is\s+|remains\s+|still\s+)*(?:intact|holds|holding)\b/i,
  /\b(?:do\s+not|don't|will\s+not|won't|no\s+reason\s+to)\s+(?:exit|sell|close)\b/i,
];
export const exitArguesToHold = (reason: string) => HOLD_RATIONALE.some((r) => r.test(reason));

const hasEvidence = (reason: string) => reason.trim().length >= TRADER_LIMITS.minReasonChars && /\d/.test(reason);
const round = (n: number) => Math.round(n * 100) / 100;
