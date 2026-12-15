import type { Ctx } from '../context.js';
import type { Store } from '../db.js';
import { tokenPrices } from '../exec/prices.js';
import { round } from './features.js';

/**
 * Missed-runner tracker: what happened to the spot coins the swarm said no to?
 *
 * Every spot coin that verify rejected, the trader skipped or the cage refused is re-priced ~1 h and ~2 h later
 * (CoinGecko onchain multi-token price, batched, on the lowest-priority lane, and only while nothing else is waiting
 * for the rate budget). A coin that rose `RUNNER_PCT`+ at a check is a missed runner. One row per coin per
 * `EPISODE_MS`, keyed by mint, so a coin skipped every tick is tracked once.
 *
 * This is hindsight for people and for the trader's calibration only. Nothing here is read by the cage or the learning
 * gate (a test pins that): a missed runner never loosens a rail, a chart rule or a block.
 */

export type MissStage = 'verify' | 'trader' | 'cage';

export interface RunnerCheck {
  /** Minutes after the skip this check is for (60, 120). */
  offsetMin: number;
  dueAt: number;
  /** When it was taken; null = not yet. */
  at: number | null;
  /** Null when CoinGecko had no price or the check window was missed (see `CHECK_GRACE_MS`). */
  price: number | null;
  /** Move from the price at skip, percent. */
  movePct: number | null;
}

export interface MissedRunner {
  id: string; // `${mint}:${skipAt}`
  candidateId: string;
  mint: string;
  symbol: string;
  pool: string | null;
  /** Furthest stage that said no during the episode's first hour: verify < trader < cage. */
  stage: MissStage;
  /** Verify reject code or cage code; `skip` for a trader skip. */
  code: string;
  /** The reject detail, cage detail or trader reason. */
  detail: string;
  skipAt: number;
  /** Newest miss event folded into this row (keeps re-ingestion idempotent). */
  lastMissAt: number;
  misses: number;
  /** CoinGecko price read right after the skip (within `BASE_GRACE_MS`), the base for every move. */
  basePrice: number | null;
  basePriceAt: number | null;
  checks: RunnerCheck[];
  /** Best move over the checks taken so far (sampled at the checks, not a candle high). */
  maxMovePct: number | null;
  /** Worst move over the checks taken so far: a skip that dodged a dump shows here. */
  minMovePct: number | null;
  isRunner: boolean;
  /** Set when the swarm entered this coin anyway within the episode: then it was not a miss. */
  enteredAt: number | null;
}

export const COUNTERFACTUAL_INTERVAL_SEC = 60;
/** Re-check offsets after a skip. */
export const CHECK_OFFSETS_MIN = [60, 120] as const;
/** A move at or above this at any check marks a missed runner. */
export const RUNNER_PCT = 25;
/** One tracked row per coin per this long (the last check's horizon). */
export const EPISODE_MS = 120 * 60_000;
/** Each tick folds in miss events written this far back (overlap is harmless: ingestion is idempotent). */
export const INGEST_LOOKBACK_MS = 5 * 60_000;
/** The base price must be read within this long of the skip, else the row has no base and is not judged. */
export const BASE_GRACE_MS = 10 * 60_000;
/** A check taken later than this past its due time is recorded as missed (price null), never as a late price. */
export const CHECK_GRACE_MS = 15 * 60_000;
/** At most this many mints are priced per tick (multi-token reads of 30: at most 3 calls a minute). */
export const MAX_MINTS_PER_TICK = 90;

const STAGE_RANK: Record<MissStage, number> = { verify: 1, trader: 2, cage: 3 };

export interface MissEvent {
  at: number;
  stage: MissStage;
  candidateId: string;
  mint: string;
  symbol: string;
  pool: string | null;
  code: string;
  detail: string;
}

/** The spot "no" events written in [since, now]: verify rejections, trader skips, cage entry refusals. Oldest first. */
export function missEvents(store: Store, since: number, now: number): MissEvent[] {
  const out: MissEvent[] = [];
  const add = (at: number, stage: MissStage, candidateId: unknown, code: string, detail: unknown) => {
    if (typeof candidateId !== 'string' || !candidateId.startsWith('spot:')) return;
    const c = store.getCandidate(candidateId);
    const mint = c?.mint ?? candidateId.slice('spot:'.length);
    if (!mint) return;
    out.push({ at, stage, candidateId, mint, symbol: c?.symbol ?? '?', pool: c?.pool ?? null, code, detail: String(detail ?? '').slice(0, 300) });
  };
  for (const e of store.eventsOf('spot-verify', 'rejected', now, since)) {
    const b = e.body as { id?: string; code?: string; detail?: string };
    add(e.at, 'verify', b.id, b.code ?? 'rejected', b.detail);
  }
  for (const e of store.eventsOf('trader', 'skip', now, since)) {
    const b = e.body as { candidateId?: string; reason?: string };
    add(e.at, 'trader', b.candidateId, 'skip', b.reason);
  }
  for (const e of store.eventsOf('trader', 'refused', now, since)) {
    const b = e.body as { candidateId?: string; code?: string; detail?: string };
    add(e.at, 'cage', b.candidateId, b.code ?? 'refused', b.detail); // exit refusals carry positionId, not candidateId
  }
  return out.sort((a, b) => a.at - b.at);
}

function newRow(e: MissEvent): MissedRunner {
  return {
    id: `${e.mint}:${e.at}`,
    candidateId: e.candidateId,
    mint: e.mint,
    symbol: e.symbol,
    pool: e.pool,
    stage: e.stage,
    code: e.code,
    detail: e.detail,
    skipAt: e.at,
    lastMissAt: e.at,
    misses: 1,
    basePrice: null,
    basePriceAt: null,
    checks: CHECK_OFFSETS_MIN.map((offsetMin) => ({ offsetMin, dueAt: e.at + offsetMin * 60_000, at: null, price: null, movePct: null })),
    maxMovePct: null,
    minMovePct: null,
    isRunner: false,
    enteredAt: null,
  };
}

/**
 * Folds miss events into the open rows (one per mint per `EPISODE_MS`). Pure. Returns the rows it created or changed.
 * Within the first check's horizon a later, further stage (trader after verify, cage after trader) takes over the reason.
 */
export function foldMisses(open: MissedRunner[], events: MissEvent[]): MissedRunner[] {
  const byMint = new Map(open.map((r) => [r.mint, r]));
  const changed = new Map<string, MissedRunner>();
  for (const e of events) {
    let r = byMint.get(e.mint);
    if (r && e.at < r.skipAt + EPISODE_MS) {
      if (e.at <= r.lastMissAt) continue; // already folded in
      r = { ...r, lastMissAt: e.at, misses: r.misses + 1 };
      if (e.at < r.checks[0]!.dueAt && STAGE_RANK[e.stage] > STAGE_RANK[r.stage]) r = { ...r, stage: e.stage, code: e.code, detail: e.detail };
    } else {
      r = newRow(e);
    }
    byMint.set(e.mint, r);
    changed.set(r.id, r);
  }
  return [...changed.values()];
}

/** Mints to price this tick, capped: due checks first (oldest first), then base prices. Pure. */
export function planFetch(rows: MissedRunner[], now: number, max = MAX_MINTS_PER_TICK): string[] {
  const due = rows
    .filter((r) => r.basePrice != null && r.checks.some((c) => c.at == null && now >= c.dueAt && now <= c.dueAt + CHECK_GRACE_MS))
    .sort((a, b) => a.skipAt - b.skipAt);
  const base = rows.filter((r) => r.basePriceAt == null && now - r.skipAt <= BASE_GRACE_MS).sort((a, b) => a.skipAt - b.skipAt);
  return [...new Set([...due, ...base].map((r) => r.mint))].slice(0, max);
}

/**
 * Applies this tick's prices to one row. Pure. A base not read within `BASE_GRACE_MS` is given up (the row is never
 * judged); a check past `CHECK_GRACE_MS` is recorded as missed. `fetched` says whether the mint was priced this tick.
 */
export function applyPrices(r: MissedRunner, prices: Map<string, number>, fetched: Set<string>, now: number, enteredAt: number | null): MissedRunner {
  let out: MissedRunner = { ...r, checks: r.checks.map((c) => ({ ...c })), enteredAt: r.enteredAt ?? enteredAt };
  if (out.basePriceAt == null) {
    if (fetched.has(r.mint)) out = { ...out, basePrice: prices.get(r.mint) ?? null, basePriceAt: now };
    else if (now - r.skipAt > BASE_GRACE_MS) out = { ...out, basePriceAt: now };
  }
  for (const c of out.checks) {
    if (c.at != null || now < c.dueAt) continue;
    if (out.basePrice == null || now > c.dueAt + CHECK_GRACE_MS) {
      if (out.basePriceAt != null) c.at = now; // missed, or nothing to compare with: closed with no price
      continue;
    }
    if (!fetched.has(r.mint)) continue;
    const p = prices.get(r.mint) ?? null;
    c.at = now;
    c.price = p;
    c.movePct = p == null ? null : round(((p - out.basePrice) / out.basePrice) * 100, 2);
  }
  return judge(out);
}

function judge(r: MissedRunner): MissedRunner {
  const moves = r.checks.map((c) => c.movePct).filter((m): m is number => m != null);
  const maxMovePct = moves.length ? Math.max(...moves) : null;
  const minMovePct = moves.length ? Math.min(...moves) : null;
  return { ...r, maxMovePct, minMovePct, isRunner: maxMovePct != null && maxMovePct >= RUNNER_PCT && r.enteredAt == null };
}

/** A row as it stood at `asOf`: checks taken after it are blanked (the dashboard's 1h delay, the report's cutoff). */
export function asOf(r: MissedRunner, at: number): MissedRunner {
  const baseKnown = r.basePriceAt != null && r.basePriceAt <= at;
  return judge({ ...r, basePrice: baseKnown ? r.basePrice : null, basePriceAt: baseKnown ? r.basePriceAt : null, enteredAt: r.enteredAt != null && r.enteredAt <= at ? r.enteredAt : null, checks: r.checks.map((c) => (c.at != null && c.at <= at ? c : { ...c, at: null, price: null, movePct: null })) });
}

const done = (r: MissedRunner) => r.basePriceAt != null && r.checks.every((c) => c.at != null);

/** One tick: fold new misses, price what is due (lowest lane, skipped while the budget is contended), save. */
export async function counterfactualTick(ctx: Ctx, now = Date.now()): Promise<void> {
  const { store } = ctx;
  const open = store.listMissedRunners(now - EPISODE_MS - CHECK_GRACE_MS, now);
  const folded = foldMisses(open.filter((r) => r.skipAt >= now - EPISODE_MS), missEvents(store, now - INGEST_LOOKBACK_MS, now));
  for (const r of folded) store.saveMissedRunner(r);
  const byId = new Map(open.map((r) => [r.id, r]));
  for (const r of folded) byId.set(r.id, r);
  const pending = [...byId.values()].filter((r) => !done(r));
  if (!pending.length) return;

  const mints = ctx.cg.busy ? [] : planFetch(pending, now);
  const prices = mints.length ? await tokenPrices(ctx, mints, 'counterfactual') : new Map<string, number>();
  const fetched = new Set(mints);
  const entries = store.listPositions(undefined, 1000);
  for (const r of pending) {
    const entered = entries.find((p) => p.mint === r.mint && p.openedAt >= r.skipAt && p.openedAt <= r.skipAt + EPISODE_MS)?.openedAt ?? null;
    const next = applyPrices(r, prices, fetched, now, entered);
    if (JSON.stringify(next) === JSON.stringify(r)) continue;
    store.saveMissedRunner(next);
    if (next.isRunner && !r.isRunner) {
      store.event('counterfactual', 'runner', { mint: next.mint, symbol: next.symbol, stage: next.stage, code: next.code, maxMovePct: next.maxMovePct });
      ctx.log('counterfactual', `missed runner ${next.symbol} +${next.maxMovePct}% (${next.stage}: ${next.code})`);
    }
  }
}

export interface MissedRunnerSummary {
  /** Skips with a base price (judgeable). */
  tracked: number;
  /** Of those, with at least one priced check. */
  checked: number;
  runners: number;
  /** Checked skips that fell `RUNNER_PCT`+ at a check: the "no" that saved money. */
  dodged: number;
  byReason: { stage: MissStage; code: string; checked: number; runners: number; dodged: number }[];
  top: Pick<MissedRunner, 'mint' | 'symbol' | 'pool' | 'stage' | 'code' | 'detail' | 'skipAt' | 'maxMovePct'>[];
}

/** Totals and the top runners for rows already cut to a window (see `asOf`). Pure. */
export function summarizeMissed(rows: MissedRunner[], topN = 5): MissedRunnerSummary {
  const tracked = rows.filter((r) => r.basePrice != null && r.enteredAt == null);
  const checked = tracked.filter((r) => r.maxMovePct != null);
  const dodgedOf = (r: MissedRunner) => r.minMovePct != null && r.minMovePct <= -RUNNER_PCT;
  const groups = new Map<string, MissedRunnerSummary['byReason'][number]>();
  for (const r of checked) {
    const k = `${r.stage}:${r.code}`;
    const g = groups.get(k) ?? { stage: r.stage, code: r.code, checked: 0, runners: 0, dodged: 0 };
    g.checked++;
    if (r.isRunner) g.runners++;
    if (dodgedOf(r)) g.dodged++;
    groups.set(k, g);
  }
  return {
    tracked: tracked.length,
    checked: checked.length,
    runners: checked.filter((r) => r.isRunner).length,
    dodged: checked.filter(dodgedOf).length,
    byReason: [...groups.values()].sort((a, b) => b.runners - a.runners || b.checked - a.checked),
    top: checked
      .filter((r) => r.isRunner)
      .sort((a, b) => b.maxMovePct! - a.maxMovePct!)
      .slice(0, topN)
      .map(({ mint, symbol, pool, stage, code, detail, skipAt, maxMovePct }) => ({ mint, symbol, pool, stage, code, detail, skipAt, maxMovePct })),
  };
}

/** The summary as of `at` over skips in [`since`, `at`]: the one read reflect, the dashboard and the report share. */
export function missedRunnerSummary(store: Store, since: number, at: number, topN = 5): MissedRunnerSummary {
  return summarizeMissed(store.listMissedRunners(since, at).map((r) => asOf(r, at)), topN);
}
