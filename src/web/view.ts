import { paperCash, positionsAt } from '../account.js';
import { ATTRIBUTION, ATTRIBUTION_URL } from '../coingecko/client.js';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import { pnlPct, pnlUsd } from '../exits/marks.js';
import { asOf as rowAsOf, CHECK_OFFSETS_MIN, MAX_PLAUSIBLE_PCT, missedRunnerSummary, RUNNER_MIN_RESERVE_USD, RUNNER_PCT, type MissedRunner } from '../learning/counterfactual.js';
import type { Position } from '../types.js';
import { mergeCalls, type MarkBook } from './markbook.js';

export interface ViewDeps {
  cfg: Config;
  store: Store;
  book: MarkBook;
}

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

  const { counts, firstAt } = store.eventCounts(asOf);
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
    const at = positionsAt(store, s.at).filter((p) => p.mode === 'paper');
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
    run: { startedAt: runStart, endsAt: runEnd, hours: cfg.RUN_HOURS, ended: runEnd != null && asOf >= runEnd },
    account: {
      startUsd: start,
      cashUsd,
      openCostUsd,
      realizedUsd,
      unrealizedUsd,
      equityUsd,
      markedAt: last?.at ?? null,
      unmarked: openRows.length - marked.length,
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
    learning: learningView(store, closed, asOf),
    missedRunners: missedRunnersView(store, asOf),
    rails: {
      maxPositionUsd: cfg.MAX_POSITION_USD,
      maxOpenPositions: cfg.MAX_OPEN_POSITIONS,
      dailyLossLimitUsd: cfg.DAILY_LOSS_LIMIT_USD,
      minLiquidityUsd: cfg.MIN_LIQUIDITY_USD,
      minGtScore: cfg.MIN_GT_SCORE,
      maxPriceGapBps: cfg.MAX_PRICE_GAP_BPS,
      stopLossPct: cfg.STOP_LOSS_PCT,
      takeProfitPct: cfg.TAKE_PROFIT_PCT,
      maxHoldMin: cfg.MAX_HOLD_MIN,
      killSwitch: cfg.KILL_SWITCH,
    },
    attribution: { text: ATTRIBUTION, url: ATTRIBUTION_URL },
    repoUrl: REPO_URL,
  };
}

/**
 * Self-learning as it stood at the watermark: the lessons of the last reflection at or before `asOf` (the run stores
 * its own snapshot, so later retirements and edits never leak), and the progression of the trade record closed by then.
 */
function learningView(store: Store, closedDesc: Position[], asOf: number) {
  const run = store.lastLearningRun(asOf);
  const runs = store.learningRuns(asOf);
  const closed = [...closedDesc].reverse();
  let wins = 0;
  let pnl = 0;
  const progression = closed.map((p, i) => {
    const n = i + 1;
    if ((p.pnlUsd ?? 0) > 0) wins++;
    pnl += p.pnlUsd ?? 0;
    const last10 = closed.slice(Math.max(0, n - 10), n);
    return {
      t: p.closedAt!,
      trades: n,
      winRate: wins / n,
      expectancyUsd: pnl / n,
      last10WinRate: last10.filter((x) => (x.pnlUsd ?? 0) > 0).length / last10.length,
    };
  });
  const step = Math.max(1, Math.ceil(runs.length / 200));
  return {
    reflectedAt: run?.at ?? null,
    reflections: runs.length,
    lessons: (run?.lessons ?? []).map(({ id, kind, severity, market, text, trades, wins, losses, pnlUsd, tradeIds, createdAt }) => ({
      id,
      kind,
      severity,
      market,
      text,
      trades,
      wins,
      losses,
      pnlUsd,
      tradeIds,
      createdAt,
    })),
    scorecard: run?.scorecard ?? null,
    cooldownReplay: run?.cooldownReplay ?? null,
    lessonCounts: runs.filter((_, i) => i % step === 0 || i === runs.length - 1).map((r) => ({ t: r.at, lessons: r.lessons.length })),
    progression,
  };
}

const MISSED_WINDOW_MS = 24 * 3_600_000;
const MISSED_ROWS = 25;

/**
 * Missed runners as they stood at the watermark: skips in the last 24h up to `asOf`, each cut back and re-classified
 * with the tracker's own `asOf` (checks after the watermark are blanked). Two lists, never mixed: `runners` holds only
 * sustained, liquid winners (`missed_runner`, by the move held at the last check); `dodged` holds the good skips
 * (`dodged_dump`, worst drop first). Bad prints, flat and pending rows are counted, not listed. Hindsight only: nothing
 * here feeds the cage.
 */
function missedRunnersView(store: Store, asOf: number) {
  const since = asOf - MISSED_WINDOW_MS;
  const { top: _top, ...summary } = missedRunnerSummary(store, since, asOf, 10);
  const judged = store.listMissedRunners(since, asOf).map((r) => rowAsOf(r, asOf));
  const held = (r: MissedRunner) => r.checks[r.checks.length - 1]?.movePct ?? -Infinity;
  // Only what the card shows: no due times (future), no folded-miss bookkeeping (lastMissAt, misses) written later.
  const card = ({ id, mint, symbol, pool, stage, code, detail, skipAt, basePrice, checks, maxMovePct, minMovePct, outcome }: MissedRunner) => ({
    id,
    mint,
    symbol,
    pool,
    stage,
    code,
    detail,
    skipAt,
    basePrice,
    checks: checks.map(({ offsetMin, at, price, movePct, reserveUsd }) => ({ offsetMin, at, price, movePct, reserveUsd: reserveUsd ?? null })),
    maxMovePct,
    minMovePct,
    outcome,
  });
  const runners = judged.filter((r) => r.outcome === 'missed_runner').sort((a, b) => held(b) - held(a));
  const dodged = judged.filter((r) => r.outcome === 'dodged_dump').sort((a, b) => (a.minMovePct ?? 0) - (b.minMovePct ?? 0));
  return {
    ...summary,
    runnerPct: RUNNER_PCT,
    maxPlausiblePct: MAX_PLAUSIBLE_PCT,
    minLiquidityUsd: RUNNER_MIN_RESERVE_USD,
    offsetsMin: [...CHECK_OFFSETS_MIN],
    windowHours: MISSED_WINDOW_MS / 3_600_000,
    runnerRows: runners.slice(0, MISSED_ROWS).map(card),
    dodgedRows: dodged.slice(0, MISSED_ROWS).map(card),
  };
}

/** Delayed CoinGecko call totals, endpoints merged under the one path normalizer (older rows kept raw address lists). */
function callsView(book: MarkBook, asOf: number) {
  const snap = book.callsAt(asOf);
  if (!snap) return null;
  const rows = mergeCalls(snap.rows);
  return { at: snap.at, day: snap.day, total: rows.reduce((s, r) => s + r.calls, 0), rows };
}

export type DashboardView = ReturnType<typeof dashboardView>;
