import { mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { paperCash, positionsAt } from './account.js';
import { ATTRIBUTION } from './coingecko/client.js';
import type { Store } from './db.js';
import { pnlUsd } from './exits/marks.js';
import { missedRunnerSummary, RUNNER_PCT, type MissedRunnerSummary } from './learning/counterfactual.js';
import { round } from './learning/features.js';
import { scorecard, tradeRecords } from './learning/reflect.js';
import type { Lesson, Scorecard, TradeRecord } from './learning/types.js';
import type { AssetKind, CageVerdict, Position, Proposal } from './types.js';
import { MarkBook, mergeCalls } from './web/markbook.js';

/**
 * The capped run report: the paper account, trade record, cage verdicts, lessons, CoinGecko usage and restarts over
 * [RUN_STARTED_AT, RUN_STARTED_AT + RUN_HOURS h], cut at now while the run is still going. It only reads: account math
 * comes from account.ts, trade stats from the learner's scorecard, marks and call snapshots from the dashboard's markbook,
 * missed runners from the tracker's `missedRunnerSummary` (as of the cutoff).
 * New code here is only what nothing else computes: max drawdown, the window split of the per-day call buckets, run.log
 * restarts, and the online backup.
 */

/** The exit reason the operator used to close the farmed UGR spot positions by hand. Reported with and without. */
export const MANUAL_EXIT = 'manual_farm_cleanup';
const MARKETS: AssetKind[] = ['spot', 'stock', 'perp'];
const H = 3_600_000;

// --- window ---------------------------------------------------------------

export interface ReportWindow {
  startMs: number;
  endMs: number;
  /** min(end, now): everything after it is ignored or undone. */
  cutoffMs: number;
  nowMs: number;
  hours: number;
  partial: boolean;
}

export function reportWindow(runStartedAt: string, hours: number, nowMs: number): ReportWindow {
  const startMs = Date.parse(runStartedAt);
  if (!Number.isFinite(startMs)) throw new Error(`RUN_STARTED_AT is not a time: ${runStartedAt}`);
  const endMs = startMs + hours * H;
  return { startMs, endMs, cutoffMs: Math.min(endMs, nowMs), nowMs, hours, partial: nowMs < endMs };
}

// --- drawdown -------------------------------------------------------------

export interface Drawdown {
  maxUsd: number;
  /** Largest drop as a share of the running peak, in percent (may sit at a different point than the largest $ drop). */
  maxPct: number;
  /** Peak and trough of the largest $ drop. */
  peakUsd: number;
  troughUsd: number;
  peakAt: number | null;
  troughAt: number | null;
}

/** Max realized drawdown of equity = start + cumulative realized P&L, stepped in close order. */
export function maxDrawdown(startUsd: number, closes: { closedAt: number; pnlUsd: number }[]): Drawdown {
  let equity = startUsd;
  let peak = startUsd;
  let peakAt: number | null = null;
  const out: Drawdown = { maxUsd: 0, maxPct: 0, peakUsd: startUsd, troughUsd: startUsd, peakAt: null, troughAt: null };
  for (const c of [...closes].sort((a, b) => a.closedAt - b.closedAt)) {
    equity += c.pnlUsd;
    if (equity > peak) {
      peak = equity;
      peakAt = c.closedAt;
    }
    const dd = peak - equity;
    if (dd > out.maxUsd) Object.assign(out, { maxUsd: dd, peakUsd: peak, troughUsd: equity, peakAt, troughAt: c.closedAt });
    if (peak > 0 && (dd / peak) * 100 > out.maxPct) out.maxPct = (dd / peak) * 100;
  }
  return { ...out, maxUsd: round(out.maxUsd, 4), maxPct: round(out.maxPct, 4), peakUsd: round(out.peakUsd, 4), troughUsd: round(out.troughUsd, 4) };
}

// --- cage verdicts ----------------------------------------------------------

export interface VerdictCounts {
  proposals: number;
  /** Refusals per code, largest first. */
  refused: { code: string; n: number }[];
  refusedTotal: number;
  allowed: { code: string; n: number }[];
  allowedEntries: number;
  allowedExits: number;
  /** Proposals with no verdict written by the cutoff. */
  noVerdict: number;
}

const tally = (codes: string[]) =>
  [...codes.reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>())]
    .map(([code, n]) => ({ code, n }))
    .sort((a, b) => b.n - a.n || a.code.localeCompare(b.code));

/** Proposals created in [startMs, cutoffMs] by verdict. `decisions` come from `Store.recentDecisions(_, cutoff)`. */
export function verdictCounts(decisions: { proposal: Proposal; verdict: CageVerdict | null }[], startMs: number, cutoffMs: number): VerdictCounts {
  const ds = decisions.filter((d) => d.proposal.createdAt >= startMs && d.proposal.createdAt <= cutoffMs);
  const refused = ds.filter((d) => d.verdict && !d.verdict.allowed);
  const allowed = ds.filter((d) => d.verdict?.allowed);
  return {
    proposals: ds.length,
    refused: tally(refused.map((d) => d.verdict!.code)),
    refusedTotal: refused.length,
    allowed: tally(allowed.map((d) => d.verdict!.code)),
    allowedEntries: allowed.filter((d) => d.proposal.action === 'enter').length,
    allowedExits: allowed.filter((d) => d.proposal.action === 'exit').length,
    noVerdict: ds.filter((d) => !d.verdict).length,
  };
}

// --- lessons ----------------------------------------------------------------

/** Lessons created at or before the cutoff and not retired by then. */
export function lessonsActiveAt(lessons: Lesson[], cutoffMs: number): Lesson[] {
  return lessons.filter((l) => l.createdAt <= cutoffMs && (l.retiredAt == null || l.retiredAt > cutoffMs));
}

// --- CoinGecko calls ----------------------------------------------------------

export interface CallSnapshot {
  at: number;
  day: string;
  rows: { endpoint: string; calls: number }[];
}

export interface CallsWindow {
  /** exact: both window edges known exactly; snapshot: an edge read from a dashboard snapshot; day_buckets: per-day rows only. */
  method: 'exact' | 'snapshot' | 'day_buckets';
  notes: string[];
  total: number;
  rows: { endpoint: string; calls: number }[];
  /** The per-UTC-day buckets that overlap the window, whole-day totals as stored. */
  days: { day: string; calls: number }[];
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * CoinGecko calls inside the window. `api_calls` counts per UTC day, so each edge that falls inside a day needs the
 * count at that moment: zero when the store had no activity yet (start), the live row when the cutoff is now (end),
 * else the dashboard's timestamped snapshot of that day at or before the edge. Without one, per-day buckets.
 */
export function callsInWindow(i: {
  startMs: number;
  cutoffMs: number;
  nowMs: number;
  /** First event in the store: no call was counted before it. */
  storeFirstAt: number | null;
  dayRows: { day: string; endpoint: string; calls: number }[];
  /** `MarkBook.callsAt(startMs)` / `MarkBook.callsAt(cutoffMs)`. */
  startSnap: CallSnapshot | null;
  endSnap: CallSnapshot | null;
}): CallsWindow {
  const startDay = dayOf(i.startMs);
  const endDay = dayOf(i.cutoffMs);
  const inDays = i.dayRows.filter((r) => r.day >= startDay && r.day <= endDay);
  const byDay = new Map<string, { endpoint: string; calls: number }[]>();
  for (const r of inDays) byDay.set(r.day, [...(byDay.get(r.day) ?? []), { endpoint: r.endpoint, calls: r.calls }]);
  const days = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, rows]) => ({ day, calls: rows.reduce((s, r) => s + r.calls, 0) }));
  const notes: string[] = [];
  let method: CallsWindow['method'] = 'exact';
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + 'Z';
  const mins = (ms: number) => Math.round(ms / 60_000);

  // Count at the window start, inside startDay.
  let startRows: { endpoint: string; calls: number }[] | null;
  if (i.storeFirstAt == null || i.storeFirstAt >= i.startMs) {
    startRows = [];
    notes.push(`Start edge exact: the store's first event (${i.storeFirstAt != null ? iso(i.storeFirstAt) : 'none'}) is at or after the window start, so the ${startDay} bucket holds only in-window calls.`);
  } else if (i.startSnap && i.startSnap.day === startDay) {
    startRows = i.startSnap.rows;
    method = 'snapshot';
    notes.push(`Start edge from the dashboard snapshot at ${iso(i.startSnap.at)}, ${mins(i.startMs - i.startSnap.at)} min before the start: calls in that gap count as in-window.`);
  } else startRows = null;

  // Count at the cutoff, inside endDay.
  let endRows: { endpoint: string; calls: number }[] | null;
  if (i.cutoffMs >= i.nowMs) {
    endRows = byDay.get(endDay) ?? [];
    notes.push(`End edge exact: the cutoff is now, so the ${endDay} bucket is complete to the cutoff.`);
  } else if (i.endSnap && i.endSnap.day === endDay) {
    endRows = i.endSnap.rows;
    method = 'snapshot';
    notes.push(`End edge from the dashboard snapshot at ${iso(i.endSnap.at)}, ${mins(i.cutoffMs - i.endSnap.at)} min before the cutoff: calls in that gap are not counted.`);
  } else endRows = null;

  if (startRows === null || endRows === null) {
    const rows = mergeCalls(inDays);
    return {
      method: 'day_buckets',
      notes: [`Per-UTC-day buckets ${startDay}..${endDay}: they do not align with the window (no timestamped count at ${startRows === null ? 'the start' : 'the cutoff'}), so this overstates the window.`],
      total: rows.reduce((s, r) => s + r.calls, 0),
      rows,
      days,
    };
  }

  // Whole days are complete; the edge days are end - start.
  const total = new Map<string, number>();
  const add = (rows: { endpoint: string; calls: number }[], sign: number) => {
    for (const r of mergeCalls(rows)) total.set(r.endpoint, (total.get(r.endpoint) ?? 0) + sign * r.calls);
  };
  for (const [day, rows] of byDay) {
    if (day === endDay) add(endRows, 1);
    else add(rows, 1);
    if (day === startDay) add(startRows, -1);
  }
  if (!byDay.has(endDay)) add(endRows, 1);
  if (!byDay.has(startDay)) add(startRows, -1);
  const rows = [...total].map(([endpoint, calls]) => ({ endpoint, calls })).filter((r) => r.calls > 0).sort((a, b) => b.calls - a.calls);
  return { method, notes, total: rows.reduce((s, r) => s + r.calls, 0), rows, days };
}

// --- run.log ------------------------------------------------------------------

export const START_LINE = '[main] Hydra-lite starting';

export interface RunLogStats {
  /** `[main] Hydra-lite starting` lines in the window. */
  starts: number;
  /** Starts after the launch (a start within 5 min of the window start is the launch itself). */
  restarts: number;
  startTimes: { at: number; downtimeSec: number | null }[];
  /** Longest silence between consecutive timestamped log lines in the window. */
  longestGap: { from: number; to: number; minutes: number } | null;
}

export function runLogStats(text: string, startMs: number, cutoffMs: number): RunLogStats {
  const lines: { at: number; start: boolean }[] = [];
  for (const line of text.split('\n')) {
    const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) /.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]!);
    if (at >= startMs && at <= cutoffMs) lines.push({ at, start: line.includes(START_LINE) });
  }
  lines.sort((a, b) => a.at - b.at);
  const startTimes: RunLogStats['startTimes'] = [];
  let gap: { from: number; to: number } | null = null;
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k]!;
    const prev = lines[k - 1];
    if (l.start) startTimes.push({ at: l.at, downtimeSec: prev ? Math.round((l.at - prev.at) / 1000) : null });
    if (prev && (!gap || l.at - prev.at > gap.to - gap.from)) gap = { from: prev.at, to: l.at };
  }
  const launch = startTimes[0] && startTimes[0].at - startMs <= 5 * 60_000 ? 1 : 0;
  return {
    starts: startTimes.length,
    restarts: Math.max(0, startTimes.length - launch),
    startTimes,
    longestGap: gap ? { ...gap, minutes: round((gap.to - gap.from) / 60_000, 1) } : null,
  };
}

// --- gather + build -------------------------------------------------------------

export interface Mark {
  price: number;
  at: number;
  source: 'markbook' | 'candidate';
}

/** Everything the report needs, read at the cutoff. `buildReport` is pure over this. */
export interface ReportInput {
  window: ReportWindow;
  startUsd: number;
  /** Paper positions as they stood at the cutoff (`positionsAt`). */
  positions: Position[];
  /** Ids closed in the store now but open at the cutoff. */
  closedAfterCutoff: string[];
  cashUsd: number;
  /** Closed trades at the cutoff (`tradeRecords`), with their stored exit reason. */
  trades: (TradeRecord & { exitReason: string | null })[];
  marks: Record<string, Mark>;
  decisions: { proposal: Proposal; verdict: CageVerdict | null }[];
  lessons: Lesson[];
  calls: CallsWindow;
  runLog: RunLogStats | null;
  /** `missedRunnerSummary` over skips in [start, cutoff], as of the cutoff (checks after it are blanked). */
  missedRunners: MissedRunnerSummary;
  /** The tracker's oldest row (any time), or null when it has none or no table yet. */
  missedTrackerFirstAt: number | null;
  sources: { db: string; dashboardDb: string | null; runLog: string | null };
}

export type MarkReader = Pick<MarkBook, 'snapshotsUpTo' | 'callsAt'>;

/**
 * The dashboard's markbook opened read-only. `new MarkBook(path)` creates its schema (a write), and the dashboard
 * process owns that file; this gives the same reads on a read-only handle.
 */
export function openMarkBookReadOnly(path: string): MarkBook {
  return Object.assign(Object.create(MarkBook.prototype) as MarkBook, { db: new DatabaseSync(path, { readOnly: true }) });
}

export function gatherReport(
  store: Store,
  book: MarkReader | null,
  o: { window: ReportWindow; startUsd: number; runLogText: string | null; sources: ReportInput['sources'] },
): ReportInput {
  const { window: w } = o;
  const positions = positionsAt(store, w.cutoffMs).filter((p) => p.mode === 'paper');
  const nowClosed = new Set(store.listPositions('closed', 100_000).map((p) => p.id));
  const byId = new Map(positions.map((p) => [p.id, p]));
  const trades = tradeRecords(store, w.cutoffMs)
    .filter((t) => byId.has(t.id))
    .map((t) => ({ ...t, exitReason: byId.get(t.id)!.exitReason }));

  // Marks: the newest markbook snapshot at or before the cutoff that priced the position, else the candidate's price.
  const open = positions.filter((p) => p.status === 'open');
  const snaps = book && open.length ? book.snapshotsUpTo(w.cutoffMs) : [];
  const marks: Record<string, Mark> = {};
  for (const p of open) {
    const snap = [...snaps].reverse().find((s) => s.prices.has(p.id));
    if (snap) {
      marks[p.id] = { price: snap.prices.get(p.id)!, at: snap.at, source: 'markbook' };
      continue;
    }
    const c = store.getCandidate(p.candidateId);
    if (c?.priceUsd != null) marks[p.id] = { price: c.priceUsd, at: c.updatedAt, source: 'candidate' };
  }

  const dayRows = store.db.prepare('SELECT day, endpoint, calls FROM api_calls').all() as { day: string; endpoint: string; calls: number }[];
  const calls = callsInWindow({
    startMs: w.startMs,
    cutoffMs: w.cutoffMs,
    nowMs: w.nowMs,
    storeFirstAt: store.eventCounts().firstAt,
    dayRows,
    startSnap: book?.callsAt(w.startMs) ?? null,
    endSnap: book?.callsAt(w.cutoffMs) ?? null,
  });

  return {
    window: w,
    startUsd: o.startUsd,
    positions,
    closedAfterCutoff: open.filter((p) => nowClosed.has(p.id)).map((p) => p.id),
    cashUsd: paperCash(store, { PAPER_START_USD: o.startUsd }, w.cutoffMs),
    trades,
    marks,
    decisions: store.recentDecisions(1_000_000, w.cutoffMs),
    lessons: store.listLessons(),
    calls,
    runLog: o.runLogText == null ? null : runLogStats(o.runLogText, w.startMs, w.cutoffMs),
    missedRunners: missedRunnerSummary(store, w.startMs, w.cutoffMs, 10),
    missedTrackerFirstAt: store.listMissedRunners(0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER).at(-1)?.skipAt ?? null,
    sources: o.sources,
  };
}

export interface Headline {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  realizedUsd: number;
  profitFactor: number | null;
  expectancyUsd: number;
  avgWinUsd: number;
  avgLossUsd: number;
  equityUsd: number;
  drawdown: Drawdown;
}

const headline = (sc: Scorecard, dd: Drawdown, equityUsd: number): Headline => ({
  trades: sc.trades,
  wins: sc.wins,
  losses: sc.losses,
  winRate: sc.winRate,
  realizedUsd: sc.realizedUsd,
  profitFactor: sc.profitFactor,
  expectancyUsd: sc.expectancyUsd,
  avgWinUsd: sc.avgWinUsd,
  avgLossUsd: sc.avgLossUsd,
  equityUsd: round(equityUsd),
  drawdown: dd,
});

export function buildReport(i: ReportInput, generatedAt = i.window.nowMs) {
  const w = i.window;
  const inWindow = i.positions.filter((p) => p.openedAt >= w.startMs);
  const preWindow = i.positions.length - inWindow.length;
  const open = i.positions.filter((p) => p.status === 'open');
  const closed = i.positions.filter((p) => p.status === 'closed');

  const openRows = open.map((p) => {
    const m = i.marks[p.id] ?? null;
    return {
      id: p.id,
      symbol: p.symbol,
      kind: p.kind,
      sizeUsd: p.sizeUsd,
      entryPrice: p.entryPrice,
      openedAt: p.openedAt,
      mark: m ? { ...m, ageMin: round((w.cutoffMs - m.at) / 60_000, 1) } : null,
      unrealizedUsd: m ? round(pnlUsd(p, m.price), 4) : null,
      closedAfterCutoff: i.closedAfterCutoff.includes(p.id),
    };
  });
  const openCostUsd = open.reduce((s, p) => s + p.sizeUsd, 0);
  const unrealizedUsd = openRows.reduce((s, r) => s + (r.unrealizedUsd ?? 0), 0);
  const equityUsd = i.cashUsd + openCostUsd + unrealizedUsd;

  const trades = i.trades.filter((t) => t.openedAt >= w.startMs);
  const manual = trades.filter((t) => t.exitReason === MANUAL_EXIT);
  const rest = trades.filter((t) => t.exitReason !== MANUAL_EXIT);
  const scAll = scorecard(trades);
  const scRest = scorecard(rest);
  const scManual = scorecard(manual);

  const byMarket = MARKETS.map((k) => {
    const a = scAll.byKind[k] ?? { trades: 0, wins: 0, pnlUsd: 0 };
    const r = scRest.byKind[k] ?? { trades: 0, wins: 0, pnlUsd: 0 };
    return {
      market: k,
      trades: a.trades,
      wins: a.wins,
      losses: a.trades - a.wins,
      winRate: a.trades ? round(a.wins / a.trades, 4) : 0,
      realizedUsd: a.pnlUsd,
      realizedExclManualUsd: r.pnlUsd,
      openAtCutoff: open.filter((p) => p.kind === k).length,
    };
  });
  const byExit = [
    ...Object.entries(scRest.byExit).map(([exit, b]) => ({ exit, ...b })),
    ...(manual.length ? [{ exit: MANUAL_EXIT, trades: scManual.trades, wins: scManual.wins, pnlUsd: scManual.realizedUsd }] : []),
  ].sort((a, b) => b.trades - a.trades || a.exit.localeCompare(b.exit));

  const warnings: string[] = [];
  if (preWindow) warnings.push(`${preWindow} paper position(s) opened before the window start: the account figures include them, the trade metrics do not.`);
  const unmarked = openRows.filter((r) => !r.mark).length;
  if (unmarked) warnings.push(`${unmarked} open position(s) had no mark and are carried at cost.`);

  return {
    title: 'Hydra-lite 24h paper run',
    status: w.partial ? 'PARTIAL (run in progress)' : 'FINAL',
    generatedAt,
    window: {
      start: w.startMs,
      end: w.endMs,
      cutoff: w.cutoffMs,
      hours: w.hours,
      elapsedHours: round((w.cutoffMs - w.startMs) / H, 2),
      partial: w.partial,
    },
    sources: i.sources,
    account: {
      startUsd: i.startUsd,
      cashUsd: round(i.cashUsd, 4),
      openCostUsd: round(openCostUsd, 4),
      realizedUsd: round(closed.reduce((s, p) => s + (p.pnlUsd ?? 0), 0), 4),
      unrealizedUsd: round(unrealizedUsd, 4),
      equityUsd: round(equityUsd, 4),
      returnPct: round(((equityUsd - i.startUsd) / i.startUsd) * 100, 3),
    },
    open: openRows,
    headline: {
      all: headline(scAll, maxDrawdown(i.startUsd, trades), equityUsd),
      exclManual: headline(scRest, maxDrawdown(i.startUsd, rest), equityUsd - scManual.realizedUsd),
      manual: { exitReason: MANUAL_EXIT, trades: manual.length, realizedUsd: scManual.realizedUsd, symbols: [...new Set(manual.map((t) => t.symbol))] },
    },
    byMarket,
    byExit,
    verdicts: verdictCounts(i.decisions, w.startMs, w.cutoffMs),
    lessons: lessonsActiveAt(i.lessons, w.cutoffMs).map(({ id, kind, severity, market, text, trades, wins, losses, pnlUsd, createdAt }) => ({
      id,
      kind,
      severity,
      market,
      text,
      trades,
      wins,
      losses,
      pnlUsd,
      createdAt,
    })),
    calls: i.calls,
    missedRunners: { runnerPct: RUNNER_PCT, trackerFirstAt: i.missedTrackerFirstAt, ...i.missedRunners },
    runLog: i.runLog,
    warnings,
  };
}

export type Report = ReturnType<typeof buildReport>;

// --- markdown --------------------------------------------------------------------

const t = (ms: number | null) => (ms == null ? '-' : new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z');
const usd = (n: number, dp = 2) => {
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return `${n < 0 && Number(abs.replace(/,/g, '')) !== 0 ? '-' : ''}$${abs}`;
};
const signed = (n: number, dp = 2) => (usd(n, dp).startsWith('-') ? usd(n, dp) : Number(n.toFixed(dp)) === 0 ? usd(0, dp) : `+${usd(n, dp)}`);
const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
/** A paste-ready Markdown table. `align` is one letter per column (l/r); by default the first column is text, the rest numbers. */
const table = (head: string[], rows: (string | number)[][], align = 'l' + 'r'.repeat(head.length - 1)) =>
  [
    `| ${head.join(' | ')} |`,
    `| ${head.map((_, k) => (align[k] === 'r' ? '---:' : '---')).join(' | ')} |`,
    ...rows.map((r) => `| ${r.map((c) => cell(String(c))).join(' | ')} |`),
  ].join('\n');

export function renderMarkdown(r: Report): string {
  const a = r.headline.all;
  const x = r.headline.exclManual;
  const m = r.headline.manual;
  const pf = (v: number | null) => (v == null ? 'n/a (no losses)' : v.toFixed(2));
  const dd = (d: Drawdown) => `${usd(d.maxUsd)} (${d.maxPct.toFixed(2)}%)`;
  const ret = Number(r.account.returnPct.toFixed(2)) || 0;
  const out: string[] = [];

  out.push(`# ${r.title}: ${r.status}`);
  out.push('');
  out.push(
    `Window ${t(r.window.start)} to ${t(r.window.end)} (${r.window.hours} h). Cutoff ${t(r.window.cutoff)}, ${r.window.elapsedHours} h in` +
      (r.window.partial ? ', capped at now while the run is in progress.' : '.'),
  );
  out.push(`Generated ${t(r.generatedAt)} from \`${r.sources.db}\`. Paper money only.`);
  for (const wn of r.warnings) out.push(`\n> ${wn}`);

  out.push('\n## Account at the cutoff\n');
  out.push(
    table(
      ['Item', 'USD'],
      [
        ['Start balance', usd(r.account.startUsd)],
        ['Cash', usd(r.account.cashUsd)],
        ['Open positions at cost', usd(r.account.openCostUsd)],
        ['Realized P&L', signed(r.account.realizedUsd)],
        ['Unrealized P&L', signed(r.account.unrealizedUsd)],
        ['**Equity**', `**${usd(r.account.equityUsd)}** (${ret > 0 ? '+' : ''}${ret.toFixed(2)}%)`],
      ],
    ),
  );
  if (r.open.length) {
    out.push('\nOpen at the cutoff (positions closed after it count as open):\n');
    out.push(
      table(
        ['Symbol', 'Market', 'Size', 'Entry', 'Mark', 'Mark source', 'Mark age', 'Unrealized'],
        r.open.map((p) => [
          p.symbol + (p.closedAfterCutoff ? ' (closed after cutoff)' : ''),
          p.kind,
          usd(p.sizeUsd),
          p.entryPrice.toPrecision(6),
          p.mark ? p.mark.price.toPrecision(6) : 'none (at cost)',
          p.mark ? (p.mark.source === 'markbook' ? 'dashboard markbook' : 'candidate price') : '-',
          p.mark ? (p.mark.ageMin >= 0 ? `${p.mark.ageMin} min` : `${-p.mark.ageMin} min after cutoff`) : '-',
          p.unrealizedUsd == null ? '-' : signed(p.unrealizedUsd),
        ]),
        'llrrrllr',
      ),
    );
  } else out.push('\nNo position open at the cutoff.');

  out.push('\n## Headline metrics\n');
  out.push(
    table(
      ['Metric', 'All exits', `Excluding ${MANUAL_EXIT}`],
      [
        ['Closed trades', a.trades, x.trades],
        ['W / L', `${a.wins} / ${a.losses}`, `${x.wins} / ${x.losses}`],
        ['Win rate', pct(a.winRate), pct(x.winRate)],
        ['Realized P&L', signed(a.realizedUsd), signed(x.realizedUsd)],
        ['Profit factor', pf(a.profitFactor), pf(x.profitFactor)],
        ['Expectancy per trade', signed(a.expectancyUsd, 3), signed(x.expectancyUsd, 3)],
        ['Average win / loss', `${signed(a.avgWinUsd)} / ${signed(a.avgLossUsd)}`, `${signed(x.avgWinUsd)} / ${signed(x.avgLossUsd)}`],
        ['Max realized drawdown', dd(a.drawdown), dd(x.drawdown)],
        ['Equity at cutoff', usd(a.equityUsd), usd(x.equityUsd)],
      ],
    ),
  );
  out.push(
    `\n\`${MANUAL_EXIT}\`: ${m.trades} exit(s)${m.symbols.length ? ` (${m.symbols.join(', ')})` : ''}, net ${signed(m.realizedUsd)}, closed by hand, not by the swarm.` +
      ' Drawdown is on equity = start + cumulative realized P&L in close order; % is of the running peak' +
      (a.drawdown.maxUsd > 0 ? ` (all exits: ${usd(a.drawdown.peakUsd)} at ${t(a.drawdown.peakAt ?? r.window.start)} down to ${usd(a.drawdown.troughUsd)} at ${t(a.drawdown.troughAt)}).` : '.'),
  );

  out.push('\n## By market\n');
  out.push(
    table(
      ['Market', 'Trades', 'W / L', 'Win rate', 'Realized', `Realized excl. manual`, 'Open at cutoff'],
      r.byMarket.map((k) => [k.market, k.trades, `${k.wins} / ${k.losses}`, k.trades ? pct(k.winRate) : '-', signed(k.realizedUsd), signed(k.realizedExclManualUsd), k.openAtCutoff]),
    ),
  );

  out.push('\n## By exit trigger\n');
  out.push(
    table(
      ['Exit', 'Trades', 'Wins', 'Realized'],
      r.byExit.map((e) => [e.exit, e.trades, e.wins, signed(e.pnlUsd)]),
    ),
  );
  out.push('\n`trader` is an exit the LLM trader chose; the others are the deterministic exit rules.');

  const v = r.verdicts;
  out.push('\n## Cage verdicts in the window\n');
  out.push(
    `${v.proposals} proposals: ${v.allowedEntries} entries and ${v.allowedExits} exits allowed, ${v.refusedTotal} refused` +
      (v.noVerdict ? `, ${v.noVerdict} without a verdict by the cutoff` : '') +
      '.\n',
  );
  out.push(
    table(
      ['Verdict code', 'Count', 'Outcome'],
      [...v.refused.map((c) => [`\`${c.code}\``, c.n, 'refused']), ...v.allowed.map((c) => [`\`${c.code}\``, c.n, 'allowed'])],
      'lrl',
    ),
  );

  out.push('\n## Lessons active at the cutoff\n');
  out.push(
    r.lessons.length
      ? table(
          ['Id', 'Severity', 'Market', 'Lesson'],
          r.lessons.map((l) => [`\`${l.id}\``, l.severity, l.market, l.text]),
          'llll',
        )
      : 'None.',
  );

  out.push('\n## Missed runners\n');
  const mr = r.missedRunners;
  if (!mr.tracked) {
    out.push(`No missed-runner data in this window (${mr.trackerFirstAt == null ? 'not yet running' : `tracker started ${t(mr.trackerFirstAt)}`}).`);
  } else {
    out.push(
      `${mr.tracked} skipped spot coin(s) tracked from a base price, ${mr.checked} re-priced at 1 h / 2 h by the cutoff: ` +
        `${mr.runners} missed runner(s) (still up ${mr.runnerPct}%+ at 2 h, no ${mr.runnerPct}% drop, pool at or above the liquidity floor), ` +
        `${mr.dodged} dodged dump(s) (down ${mr.runnerPct}%+ at a check), ${mr.badData ?? 0} excluded as bad data (drained pool, implausible or frozen price).` +
        (mr.trackerFirstAt != null && mr.trackerFirstAt > r.window.start ? ` The tracker started ${t(mr.trackerFirstAt)}; skips before it are not counted.` : '') +
        ' Hindsight only: the cage, lessons and cooldowns never read it.\n',
    );
    out.push(table(['Stage', 'Code', 'Checked', 'Runners', 'Dodged'], mr.byReason.map((g) => [g.stage, `\`${g.code}\``, g.checked, g.runners, g.dodged]), 'llrrr'));
    out.push('');
    out.push(
      mr.top.length
        ? table(
            ['Symbol', 'Mint', 'Stage / code', 'Skipped (UTC)', 'Held at 2 h'],
            mr.top.map((x) => [x.symbol, `\`${x.mint}\``, `${x.stage} / \`${x.code}\``, t(x.skipAt), `+${(x.finalMovePct ?? x.maxMovePct ?? 0).toFixed(1)}%`]),
            'llllr',
          )
        : 'No runner among them.',
    );
  }

  out.push('\n## CoinGecko calls\n');
  const c = r.calls;
  out.push(`${c.total.toLocaleString('en-US')} calls in the window (${c.method === 'day_buckets' ? 'per-day buckets, not window-aligned' : c.method === 'snapshot' ? 'window edges from dashboard snapshots' : 'exact'}).\n`);
  const top = c.rows.slice(0, 12);
  const other = c.rows.slice(12).reduce((s, x) => s + x.calls, 0);
  out.push(
    table(
      ['Endpoint', 'Calls'],
      [...top.map((x) => [`\`${x.endpoint}\``, x.calls.toLocaleString('en-US')]), ...(other ? [[`${c.rows.length - 12} other endpoints`, other.toLocaleString('en-US')]] : [])],
    ),
  );
  out.push('');
  for (const n of c.notes) out.push(`- ${n}`);
  out.push(`- Per-UTC-day buckets as stored: ${c.days.map((d) => `${d.day} ${d.calls.toLocaleString('en-US')}`).join(', ') || 'none'}.`);

  out.push('\n## Process restarts\n');
  const g = r.runLog;
  if (!g) out.push('run.log was not readable.');
  else {
    out.push(
      `${g.starts} start(s) logged in the window: the launch plus ${g.restarts} restart(s).` +
        (g.longestGap ? ` Longest log silence: ${g.longestGap.minutes} min (${t(g.longestGap.from)} to ${t(g.longestGap.to)}).` : ''),
    );
    if (g.startTimes.length) {
      out.push('');
      out.push(
        table(
          ['Start', 'Silence before it'],
          g.startTimes.map((s) => [t(s.at), s.downtimeSec == null ? 'launch' : `${round(s.downtimeSec / 60, 1)} min`]),
        ),
      );
    }
  }
  out.push(`\n${ATTRIBUTION}.`);
  return out.join('\n') + '\n';
}

// --- backup ------------------------------------------------------------------------

export interface BackupResult {
  source: string;
  path: string;
  method: 'backup_api' | 'vacuum_into';
  bytes: number;
  integrity: string;
  counts: Record<string, number>;
}

/**
 * Online copy of a live WAL database without blocking its writer: SQLite's backup API in one step from a read-only
 * connection (a reader never blocks a WAL writer), falling back to VACUUM INTO on the same read-only connection.
 * The copy is switched to a single self-contained file, then checked with integrity_check and row counts.
 */
export async function backupSqlite(source: string, dest: string, countTables: string[]): Promise<BackupResult> {
  mkdirSync(dirname(dest), { recursive: true });
  const src = new DatabaseSync(source, { readOnly: true });
  let method: BackupResult['method'] = 'backup_api';
  try {
    await backup(src, dest, { rate: -1 });
  } catch {
    method = 'vacuum_into';
    for (const f of [dest, `${dest}-wal`, `${dest}-shm`, `${dest}-journal`]) rmSync(f, { force: true });
    src.prepare('VACUUM INTO ?').run(dest);
  } finally {
    src.close();
  }
  const copy = new DatabaseSync(dest);
  try {
    copy.exec('PRAGMA journal_mode = DELETE;');
    const integrity = (copy.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]).map((r) => r.integrity_check).join('; ');
    const have = new Set((copy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const counts: Record<string, number> = {};
    for (const tb of countTables.filter((x) => have.has(x))) counts[tb] = (copy.prepare(`SELECT COUNT(*) AS n FROM "${tb}"`).get() as { n: number }).n;
    copy.close();
    return { source, path: dest, method, bytes: statSync(dest).size, integrity, counts };
  } catch (err) {
    copy.close();
    throw err;
  }
}
