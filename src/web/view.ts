import { paperCash, positionsAt, rewindPositions } from '../account.js';
import { ATTRIBUTION, ATTRIBUTION_URL } from '../coingecko/client.js';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import { slotCounts } from '../cage/slots.js';
import { floorRails, pnlPct, pnlUsd } from '../exits/marks.js';
import type { Position } from '../types.js';
import { mergeCalls, type MarkBook } from './markbook.js';

export interface ViewDeps {
  cfg: Config;
  store: Store;
  book: MarkBook;
}

/** The run counts as active while the swarm wrote an event within this long of the watermark. */
const MARK_STALE_MS = 10 * 60_000;

export const REPO_URL = 'https://github.com/needsmorergb/HYDRA-Lite';
const KINDS = ['spot', 'stock', 'perp'] as const;
type Kind = (typeof KINDS)[number];

const kindOf = (candidateId: string): Kind | null => {
  const k = candidateId.split(':')[0];
  return (KINDS as readonly string[]).includes(k ?? '') ? (k as Kind) : null;
};

/** Marked value of one position: price from the snapshot if it has one, else null (shown at cost). */
function markOf(p: Position, prices: Map<string, number> | undefined) {
  const price = prices?.get(p.id);
  if (price === undefined) return null;
  return { price, pnlUsd: pnlUsd(p, price), pnlPct: pnlPct(p, price) };
}

export interface ViewOpts {
  /** Delay override. Only the server's founder-live gate passes 0; everything else gets DASHBOARD_DELAY_MIN. */
  delayMin?: number;
  /** The viewer may switch to live (private dashboard, founder authenticated). Drives the toggle only. */
  founder?: boolean;
}

/**
 * The whole dashboard state as it stood at the watermark `asOf = now - delay` (DASHBOARD_DELAY_MIN unless the
 * founder-live gate overrides it). Every row it returns carries a time at or before `asOf`; later rows are filtered
 * out, later changes are undone.
 */
export function dashboardView(deps: ViewDeps, now = Date.now(), opts: ViewOpts = {}) {
  const { cfg, store, book } = deps;
  const delayMin = opts.delayMin ?? cfg.DASHBOARD_DELAY_MIN;
  const delayMs = delayMin * 60_000;
  const asOf = now - delayMs;
  const start = cfg.PAPER_START_USD;

  const { counts, firstAt, lastAt } = store.eventCounts(asOf);
  const count = (unit: string, kind: string) => counts.find((c) => c.unit === unit && c.kind === kind)?.n ?? 0;
  const runStart = cfg.RUN_STARTED_AT ? Date.parse(cfg.RUN_STARTED_AT) : firstAt;
  const runEnd = runStart != null ? runStart + cfg.RUN_HOURS * 3_600_000 : null;

  const positions = positionsAt(store, asOf).filter((p) => p.mode === 'paper');
  const open = positions.filter((p) => p.status === 'open');
  const closed = positions.filter((p) => p.status === 'closed').sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));

  // Marks: the newest snapshot at or before the watermark.
  const snaps = book.snapshotsUpTo(asOf);
  const last = snaps.at(-1);
  // Token identity (pool address) never carries a time; the mint is already on the position.
  const poolOf = (candidateId: string) => store.getCandidate(candidateId)?.pool ?? null;
  const openRows = open.map((p) => ({ ...p, pool: poolOf(p.candidateId), mark: markOf(p, last?.prices) }));
  const marked = openRows.filter((p) => p.mark);
  const unrealizedUsd = last ? marked.reduce((s, p) => s + p.mark!.pnlUsd, 0) : null;

  const cashUsd = paperCash(store, cfg, asOf);
  // Spot (with perps) and stocks fill separate budgets.
  const slotLanes = slotCounts(open, cfg);
  const openCostUsd = open.reduce((s, p) => s + p.sizeUsd, 0);
  const realizedUsd = closed.reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
  const equityUsd = cashUsd + openCostUsd + (unrealizedUsd ?? 0);

  // Equity curve: realized steps at each close, plus marked equity at each snapshot (both up to the watermark).
  const realizedCurve: { t: number; v: number }[] = runStart != null && runStart <= asOf ? [{ t: runStart, v: start }] : [];
  let cum = start;
  for (const p of [...closed].reverse()) {
    cum += p.pnlUsd ?? 0;
    realizedCurve.push({ t: p.closedAt!, v: cum });
  }
  const markedCurve = snaps.map((s) => {
    const at = rewindPositions(positions, s.at); // from the one read above: a read per snapshot made this page time out
    const real = at.filter((p) => p.status === 'closed').reduce((sum, p) => sum + (p.pnlUsd ?? 0), 0);
    const unreal = at.filter((p) => p.status === 'open').reduce((sum, p) => sum + (markOf(p, s.prices)?.pnlUsd ?? 0), 0);
    return { t: s.at, v: start + real + unreal };
  });

  // Decisions up to the watermark. Candidate identity (symbol, mint) never changes; its evidence is shown only
  // when the candidate row itself was last written at or before the watermark.
  const decisions = store.recentDecisions(60, asOf).map(({ proposal, verdict }) => {
    const c = store.getCandidate(proposal.candidateId);
    return {
      proposal,
      verdict,
      kind: kindOf(proposal.candidateId),
      symbol: c?.symbol ?? null,
      mint: c?.mint ?? null,
      pool: c?.pool ?? null,
      evidence: c && c.updatedAt <= asOf ? c.evidence.slice(0, 6) : [],
    };
  });
  const allDecisions = store.recentDecisions(100_000, asOf);
  const found = store.candidatesFound(asOf);

  const lane = (k: Kind) => {
    const ds = allDecisions.filter((d) => kindOf(d.proposal.candidateId) === k);
    const ps = positions.filter((p) => p.kind === k);
    return {
      found: found[k] ?? 0,
      proposals: ds.length,
      allowed: ds.filter((d) => d.verdict?.allowed).length,
      refused: ds.filter((d) => d.verdict && !d.verdict.allowed).length,
      entered: ps.length,
      closed: ps.filter((p) => p.status === 'closed').length,
      open: ps.filter((p) => p.status === 'open').length,
      realizedUsd: ps.filter((p) => p.status === 'closed').reduce((s, p) => s + (p.pnlUsd ?? 0), 0),
    };
  };

  return {
    now,
    asOf,
    delayMin,
    live: delayMin === 0,
    founder: opts.founder === true,
    mode: cfg.REAL_TRADING ? ('real' as const) : ('paper' as const),
    coingeckoTier: cfg.COINGECKO_API_TIER,
    model: cfg.LLM_MODEL,
    // `ended`: the configured window is over. `active`: the swarm was still writing events at the watermark, whatever the window says.
    run: {
      startedAt: runStart,
      endsAt: runEnd,
      hours: cfg.RUN_HOURS,
      ended: runEnd != null && asOf >= runEnd,
      active: lastAt != null && asOf - lastAt <= MARK_STALE_MS,
    },
    account: {
      startUsd: start,
      cashUsd,
      openCostUsd,
      realizedUsd,
      unrealizedUsd,
      equityUsd,
      markedAt: last?.at ?? null,
      unmarked: openRows.length - marked.length,
      // Paper execution cost charged on closes (realizedUsd is already net of it).
      feesUsd: closed.reduce((s, p) => s + (p.feeUsd ?? 0), 0),
      wins: closed.filter((p) => (p.pnlUsd ?? 0) > 0).length,
      losses: closed.filter((p) => (p.pnlUsd ?? 0) <= 0).length,
    },
    curve: { realized: realizedCurve, marked: markedCurve, firstSnapshotAt: book.firstSnapshotAt() },
    lanes: {
      spot: { ...lane('spot'), verified: count('spot-verify', 'verified'), rejected: count('spot-verify', 'rejected') },
      stock: { ...lane('stock'), priceGapRejects: count('stocks', 'price_gap') },
      perp: lane('perp'),
    },
    trader: { skips: count('trader', 'skip'), invalidOutputs: count('trader', 'invalid_output'), refused: count('trader', 'refused') },
    open: openRows,
    closed: closed.slice(0, 100).map((p) => ({ ...p, pool: poolOf(p.candidateId) })),
    decisions,
    calls: callsView(book, asOf),
    cgBudget: cgBudgetView(store, book, asOf),
    rails: {
      maxPositionUsd: cfg.MAX_POSITION_USD,
      maxOpenPositions: cfg.MAX_OPEN_POSITIONS,
      maxStockPositions: cfg.MAX_STOCK_POSITIONS,
      spotSlots: slotLanes.spot,
      stockSlots: slotLanes.stock,
      maxDeployedPct: cfg.MAX_DEPLOYED_PCT,
      dailyLossLimitUsd: cfg.DAILY_LOSS_LIMIT_USD,
      spotMaxEntries48h: cfg.SPOT_MAX_ENTRIES_48H,
      spotLossStreak: cfg.SPOT_LOSS_STREAK,
      spotLossPauseMin: cfg.SPOT_LOSS_PAUSE_MIN,
      spotMinH1BuySellRatio: cfg.SPOT_MIN_H1_BUY_SELL_RATIO,
      minLiquidityUsd: cfg.MIN_LIQUIDITY_USD,
      minGtScore: cfg.MIN_GT_SCORE,
      maxPriceGapBps: cfg.MAX_PRICE_GAP_BPS,
      spotStopLossPct: cfg.SPOT_STOP_LOSS_PCT,
      // Stocks and perps.
      stopLossPct: cfg.STOP_LOSS_PCT,
      takeProfitPct: cfg.TAKE_PROFIT_PCT,
      profitFloor: floorRails(cfg),
      spotMinGreenExitPct: cfg.SPOT_MIN_GREEN_EXIT_PCT,
      paperCost: {
        slippageBufferBps: cfg.PAPER_SLIPPAGE_BUFFER_BPS,
        txFeeUsd: cfg.PAPER_TX_FEE_USD,
        fallbackSpotBps: cfg.PAPER_COST_FALLBACK_SPOT_BPS,
        fallbackStockBps: cfg.PAPER_COST_FALLBACK_STOCK_BPS,
      },
      maxHoldMin: cfg.MAX_HOLD_MIN,
      killSwitch: cfg.KILL_SWITCH,
      stocksFrozen: cfg.STOCKS_FROZEN,
    },
    attribution: { text: ATTRIBUTION, url: ATTRIBUTION_URL },
    repoUrl: REPO_URL,
  };
}


/** Delayed CoinGecko call totals, endpoints merged under the one path normalizer (older rows kept raw address lists). */
function callsView(book: MarkBook, asOf: number) {
  const snap = book.callsAt(asOf);
  if (!snap) return null;
  const rows = mergeCalls(snap.rows);
  return { at: snap.at, day: snap.day, total: rows.reduce((s, r) => s + r.calls, 0), rows };
}

/** Measured CoinGecko calls on 2026-12-16 (UTC day), before the call-budget cuts: the baseline savings are counted against. */
export const CG_BASELINE_PER_DAY = 28_517;
/** Rate window for the projection: calls between two same-day snapshots this far apart, scaled to 24 h. */
const CG_RATE_WINDOW_MS = 3600_000;

/**
 * CoinGecko budget as of the watermark: today's calls, the current daily run-rate (last hour, scaled to 24 h; falls
 * back to today's total over the elapsed share of the UTC day), and the saving against the measured baseline.
 */
function cgBudgetView(store: Store, book: MarkBook, asOf: number) {
  const now = book.callsAt(asOf);
  if (!now) return null;
  const total = now.rows.reduce((s, r) => s + r.calls, 0);
  const prev = book.callsAt(now.at - CG_RATE_WINDOW_MS);
  let projectedPerDay: number;
  let basis: 'last_hour' | 'day_so_far';
  if (prev && prev.day === now.day && now.at - prev.at >= CG_RATE_WINDOW_MS / 2) {
    const prevTotal = prev.rows.reduce((s, r) => s + r.calls, 0);
    projectedPerDay = Math.round(((total - prevTotal) / (now.at - prev.at)) * 86_400_000);
    basis = 'last_hour';
  } else {
    const dayStart = Date.parse(`${now.day}T00:00:00Z`);
    const elapsed = Math.max(now.at - dayStart, 60_000);
    projectedPerDay = Math.round((total / elapsed) * 86_400_000);
    basis = 'day_so_far';
  }
  return {
    at: now.at,
    day: now.day,
    callsToday: total,
    projectedPerDay,
    basis,
    baselinePerDay: CG_BASELINE_PER_DAY,
    savedPerDay: CG_BASELINE_PER_DAY - projectedPerDay,
    savedPct: Math.round(((CG_BASELINE_PER_DAY - projectedPerDay) / CG_BASELINE_PER_DAY) * 1000) / 10,
    statusToday: store.callStatusOn(now.day),
  };
}

export type DashboardView = ReturnType<typeof dashboardView>;
