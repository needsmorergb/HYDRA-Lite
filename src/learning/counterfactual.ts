import type { Ctx } from '../context.js';
import type { Store } from '../db.js';
import { tokenPrices } from '../exec/prices.js';
import { round } from './features.js';

/**
 * Missed-runner tracker: what happened to the spot coins the swarm said no to?
 *
 * Every spot coin that verify rejected, the trader skipped or the cage refused is re-priced ~1 h and ~2 h later
 * (CoinGecko onchain multi-token price plus the token's pool reserve, batched, on the lowest-priority lane, and only
 * while nothing else is waiting for the rate budget). One row per coin per `EPISODE_MS`, keyed by mint, so a coin
 * skipped every tick is tracked once. Each row gets one `outcome` (see `classify`):
 *
 * - `missed_runner`: a sustained winner. Every check priced, the last (+2 h) check still `RUNNER_PCT`+ up, no check
 *   `RUNNER_PCT`+ down, the pool's reserve at the last check at or above `RUNNER_MIN_RESERVE_USD`, the price actually moved
 *   between checks, and no check above `MAX_PLAUSIBLE_PCT`. Anything short of all of that is not a runner.
 * - `dodged_dump` (a good skip): any check `RUNNER_PCT`+ down, including a pump that then dumped.
 * - `bad_data`: a "move" we cannot trust: a drained or thin pool, an implausible jump, a frozen price.
 * - `neutral`, `pending`, `unpriced`, `entered`: the rest.
 *
 * This is hindsight for people and for the trader's calibration only. Nothing here is read by the cage or the learning
 * gate (a test pins that): a missed runner never loosens a rail, a chart rule or a block, and a dump or bad print is
 * never counted as a runner anywhere (summary, trader memory, dashboard, report).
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
  /** The token's pool reserve in USD read with the price (CoinGecko `total_reserve_in_usd`); absent on older rows. */
  reserveUsd?: number | null;
}

/**
 * What a skip turned out to be. Only `missed_runner` is a runner; `dodged_dump` is a good skip (the "no" saved money);
 * `bad_data` is a move we cannot trust (drained pool, implausible jump, frozen price, no liquidity read).
 */
export type MissOutcome = 'missed_runner' | 'dodged_dump' | 'neutral' | 'bad_data' | 'pending' | 'unpriced' | 'entered';
export type BadDataWhy = 'implausible_move' | 'stale_price' | 'thin_liquidity' | 'liquidity_unknown';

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
  /** The verdict (see `classify`); legacy rows without it are re-judged on every read. */
  outcome?: MissOutcome;
  /** Why the row is `bad_data`; null otherwise. */
  badData?: BadDataWhy | null;
  /** Exactly `outcome === 'missed_runner'`. Kept for readers of older rows. */
  isRunner: boolean;
  /**
   * Pool reserve read during the missed-runner audit for rows checked before reserves were captured, and when.
   * Used only when the last check has no `reserveUsd`; blanked by `asOf` before `auditReserveAt`.
   */
  auditReserveUsd?: number | null;
  auditReserveAt?: number | null;
  /** Set when the swarm entered this coin anyway within the episode: then it was not a miss. */
  enteredAt: number | null;
}

export const COUNTERFACTUAL_INTERVAL_SEC = 60;
/** Re-check offsets after a skip. */
export const CHECK_OFFSETS_MIN = [60, 120] as const;
/** A runner is still up at least this much at the last check; a check down at least this much is a dodged dump. */
export const RUNNER_PCT = 25;
/** Any check above this (+1000% inside 2 h) is treated as a bad print from a dead or drained pool, never a runner. */
export const MAX_PLAUSIBLE_PCT = 1000;
/** Names the runner rule a summary was built with; trader memory drops summaries built with any other (older) rule. */
export const MISSED_RUNNER_RULE = 'sustained-liquid-v2';
/**
 * A runner's pool must still hold at least this much (USD reserve, read with the +2 h price). Owned here, not read from
 * the cage's liquidity rail: learning code never names a rail (a test pins that). Same figure as the default trade floor.
 */
export const RUNNER_MIN_RESERVE_USD = 25_000;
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
    outcome: 'pending',
    badData: null,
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
 * Applies this tick's prices (and pool reserves) to one row, then classifies it. Pure. A base not read within
 * `BASE_GRACE_MS` is given up (the row is never judged); a check past `CHECK_GRACE_MS` is recorded as missed.
 * `fetched` says whether the mint was priced this tick.
 */
export function applyPrices(
  r: MissedRunner,
  prices: Map<string, number>,
  fetched: Set<string>,
  now: number,
  enteredAt: number | null,
  reserves: Map<string, number> = new Map(),
): MissedRunner {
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
    c.reserveUsd = p == null ? null : (reserves.get(r.mint) ?? null);
  }
  return judge(out);
}

/**
 * The one verdict for a skip. Pure. Order matters: a coin we entered is not a miss; a bad print anywhere makes the row
 * untrustworthy; then any check `RUNNER_PCT`+ down is a dodged dump (a pump that later dumped included); only then can
 * a row with every check priced be a runner, and only if it held `RUNNER_PCT`+ at the last check with a pool that still
 * had `RUNNER_MIN_RESERVE_USD` behind it and a price that actually traded between checks.
 */
export function classify(r: MissedRunner): { outcome: MissOutcome; badData: BadDataWhy | null } {
  const ok = (outcome: MissOutcome) => ({ outcome, badData: null });
  const bad = (badData: BadDataWhy) => ({ outcome: 'bad_data' as const, badData });
  if (r.enteredAt != null) return ok('entered');
  const closed = r.basePriceAt != null && r.checks.every((c) => c.at != null);
  const priced = r.basePrice == null ? [] : r.checks.filter((c) => c.at != null && c.movePct != null);
  if (!priced.length) return ok(closed ? 'unpriced' : 'pending');
  if (priced.some((c) => c.movePct! > MAX_PLAUSIBLE_PCT)) return bad('implausible_move');
  if (priced.some((c) => c.movePct! <= -RUNNER_PCT)) return ok('dodged_dump');
  if (!closed) return ok('pending');
  const last = r.checks[r.checks.length - 1]!;
  if (last.movePct == null || last.movePct < RUNNER_PCT) return ok('neutral');
  if (priced.length < r.checks.length) return ok('neutral'); // a check went unpriced: "sustained" is not proven
  if (priced.length > 1 && priced.every((c) => c.price === priced[0]!.price)) return bad('stale_price');
  const reserve = typeof last.reserveUsd === 'number' ? last.reserveUsd : typeof r.auditReserveUsd === 'number' ? r.auditReserveUsd : null;
  if (reserve == null) return bad('liquidity_unknown');
  if (reserve < RUNNER_MIN_RESERVE_USD) return bad('thin_liquidity');
  return ok('missed_runner');
}

function judge(r: MissedRunner): MissedRunner {
  const moves = r.checks.map((c) => c.movePct).filter((m): m is number => m != null);
  const maxMovePct = moves.length ? Math.max(...moves) : null;
  const minMovePct = moves.length ? Math.min(...moves) : null;
  const v = classify({ ...r, maxMovePct, minMovePct });
  return { ...r, maxMovePct, minMovePct, outcome: v.outcome, badData: v.badData, isRunner: v.outcome === 'missed_runner' };
}

/**
 * A row as it stood at `asOf`, re-classified: checks (and an audit reserve) taken after it are blanked (the
 * dashboard's 1h delay, the report's cutoff). Every reader goes through this, so the verdict is never a stale cache.
 */
export function asOf(r: MissedRunner, at: number): MissedRunner {
  const baseKnown = r.basePriceAt != null && r.basePriceAt <= at;
  const auditKnown = r.auditReserveAt != null && r.auditReserveAt <= at;
  return judge({
      ...r,
      basePrice: baseKnown ? r.basePrice : null,
      basePriceAt: baseKnown ? r.basePriceAt : null,
      enteredAt: r.enteredAt != null && r.enteredAt <= at ? r.enteredAt : null,
      auditReserveUsd: auditKnown ? r.auditReserveUsd : null,
      auditReserveAt: auditKnown ? r.auditReserveAt : null,
      checks: r.checks.map((c) => (c.at != null && c.at <= at ? c : { ...c, at: null, price: null, movePct: null, reserveUsd: null })),
  });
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
  const reserves = new Map<string, number>();
  const prices = mints.length ? await tokenPrices(ctx, mints, 'counterfactual', { reserves }) : new Map<string, number>();
  const fetched = new Set(mints);
  const entries = store.listPositions(undefined, 1000);
  for (const r of pending) {
    const entered = entries.find((p) => p.mint === r.mint && p.openedAt >= r.skipAt && p.openedAt <= r.skipAt + EPISODE_MS)?.openedAt ?? null;
    const next = applyPrices(r, prices, fetched, now, entered, reserves);
    if (JSON.stringify(next) === JSON.stringify(r)) continue;
    store.saveMissedRunner(next);
    if (next.isRunner && !r.isRunner) {
      const held = next.checks[next.checks.length - 1]!;
      store.event('counterfactual', 'runner', { mint: next.mint, symbol: next.symbol, stage: next.stage, code: next.code, maxMovePct: next.maxMovePct, finalMovePct: held.movePct, reserveUsd: held.reserveUsd ?? null });
      ctx.log('counterfactual', `missed runner ${next.symbol} held +${held.movePct}% at +${held.offsetMin}m (${next.stage}: ${next.code})`);
    }
  }
}

export interface MissedRunnerSummary {
  /** The runner rule these counts were built with (`MISSED_RUNNER_RULE`). */
  rule: string;
  /** Skips with a base price (judgeable). */
  tracked: number;
  /** Of those, with at least one priced check. */
  checked: number;
  /** Sustained winners we skipped (`missed_runner`). Never includes a dump or a bad print. */
  runners: number;
  /** Good skips: fell `RUNNER_PCT`+ at a check (`dodged_dump`), the "no" that saved money. */
  dodged: number;
  /** Checked skips whose move cannot be trusted (`bad_data`), by why. Never counted as runners. */
  badData: number;
  badDataBy: Partial<Record<BadDataWhy, number>>;
  /** Checked skips that neither held a run nor dumped, and those still waiting for the last check. */
  neutral: number;
  pending: number;
  byReason: { stage: MissStage; code: string; checked: number; runners: number; dodged: number; badData: number }[];
  /** The top sustained winners, by the move held at the last check. Only `missed_runner` rows. */
  top: (Pick<MissedRunner, 'mint' | 'symbol' | 'pool' | 'stage' | 'code' | 'detail' | 'skipAt' | 'maxMovePct'> & { outcome: 'missed_runner'; finalMovePct: number })[];
}

const finalMove = (r: MissedRunner) => r.checks[r.checks.length - 1]?.movePct ?? null;

/** Totals and the top runners for rows already cut and classified (see `asOf`). Pure. Counts by `outcome` only. */
export function summarizeMissed(rows: MissedRunner[], topN = 5): MissedRunnerSummary {
  const tracked = rows.filter((r) => r.basePrice != null && r.enteredAt == null);
  const checked = tracked.filter((r) => r.maxMovePct != null);
  const is = (o: MissOutcome) => (r: MissedRunner) => r.outcome === o;
  const groups = new Map<string, MissedRunnerSummary['byReason'][number]>();
  const badDataBy: MissedRunnerSummary['badDataBy'] = {};
  for (const r of checked) {
    const k = `${r.stage}:${r.code}`;
    const g = groups.get(k) ?? { stage: r.stage, code: r.code, checked: 0, runners: 0, dodged: 0, badData: 0 };
    g.checked++;
    if (r.outcome === 'missed_runner') g.runners++;
    if (r.outcome === 'dodged_dump') g.dodged++;
    if (r.outcome === 'bad_data') {
      g.badData++;
      if (r.badData) badDataBy[r.badData] = (badDataBy[r.badData] ?? 0) + 1;
    }
    groups.set(k, g);
  }
  return {
    rule: MISSED_RUNNER_RULE,
    tracked: tracked.length,
    checked: checked.length,
    runners: checked.filter(is('missed_runner')).length,
    dodged: checked.filter(is('dodged_dump')).length,
    badData: checked.filter(is('bad_data')).length,
    badDataBy,
    neutral: checked.filter(is('neutral')).length,
    pending: checked.filter(is('pending')).length,
    byReason: [...groups.values()].sort((a, b) => b.runners - a.runners || b.dodged - a.dodged || b.checked - a.checked),
    top: checked
      .filter(is('missed_runner'))
      .sort((a, b) => finalMove(b)! - finalMove(a)!)
      .slice(0, topN)
      .map((r) => ({
        mint: r.mint, symbol: r.symbol, pool: r.pool, stage: r.stage, code: r.code, detail: r.detail, skipAt: r.skipAt, maxMovePct: r.maxMovePct,
        outcome: 'missed_runner' as const, finalMovePct: finalMove(r)!,
      })),
  };
}

/** The summary as of `at` over skips in [`since`, `at`]: the one read reflect, the dashboard and the report share. */
export function missedRunnerSummary(store: Store, since: number, at: number, topN = 5): MissedRunnerSummary {
  return summarizeMissed(store.listMissedRunners(since, at).map((r) => asOf(r, at)), topN);
}
