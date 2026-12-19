import type { Ctx } from '../context.js';
import type { Candidate, Evidence } from '../types.js';
import { isRateLimit, num, round } from './util.js';
import type { Lane } from '../coingecko/client.js';

/**
 * Pre-entry candle check: CoinGecko onchain pool OHLCV for every spot and Tokenized Stock candidate the trader is
 * about to see. The summary is written onto the candidate as `ohlcv.*` evidence, so the trader cites it and the
 * cage's chart rules read it (`readCandles`).
 *
 * Calls: one per candidate with a pool, at most once per candle interval (the `ohlcv.fetched_at` row is the freshness
 * marker; no separate cache). Lane `candles` sits behind exits and the cage in the shared rate budget.
 */
export const CANDLES = {
  timeframe: 'minute',
  aggregate: 5,
  /** 24 completed x 5 min = the last 2 hours. */
  limit: 24,
  /** Asked for: one more than `limit`, because the newest bar is usually still forming and is dropped. */
  request: 25,
  /** Fewer candles than this is a new or thin pool: metrics that need more history stay null. */
  minForStructure: 6,
} as const;
export const CANDLE_LABEL = `${CANDLES.aggregate}m`;
const TTL_MS = CANDLES.aggregate * 60_000;
const NET = '/onchain/networks/solana';
/** Every candle evidence field starts with this; a refresh replaces all of them. */
export const OHLCV_PREFIX = 'ohlcv.';

export interface Candle {
  t: number; // candle open, ms epoch
  o: number;
  h: number;
  l: number;
  c: number;
  v: number; // USD volume
}

/** `data.attributes.ohlcv_list` rows ([unix sec, o, h, l, c, volume], newest first) to ascending candles. Bad rows are dropped. */
export function parseOhlcv(doc: unknown): Candle[] {
  const list = (doc as { data?: { attributes?: { ohlcv_list?: unknown } } } | null)?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const byT = new Map<number, Candle>();
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const [t, o, h, l, c, v] = row.map(num);
    if (t == null || o == null || h == null || l == null || c == null) continue;
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0 || h < l) continue;
    byT.set(t * 1000, { t: t * 1000, o, h, l, c, v: v != null && v >= 0 ? v : 0 });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

export interface CandleSummary {
  count: number;
  sparse: boolean;
  note: string | null;
  /** Age of the newest completed candle's open, minutes. */
  lastCandleAgeMin: number | null;
  /** Real trading freshness: age of the newest bar with a trade, forming bar included, minutes. */
  lastTradedAgeMin: number | null;
  /** True when a still-forming (< 5 min) bar was dropped from the structure. */
  formingDropped: boolean;
  lastClose: number | null;
  rangeHigh: number | null;
  rangeLow: number | null;
  /** Last close vs the window high, % (0 = at the high, -20 = 20% under it). */
  fromHighPct: number | null;
  /** Last close vs the window low, % (how far it has already run). */
  fromLowPct: number | null;
  /** Where the last close sits in the window range, 0 (low) .. 100 (high). */
  rangePosPct: number | null;
  /** Close now vs the open 3 / 6 candles ago, %. */
  mom3Pct: number | null;
  mom6Pct: number | null;
  /** Green candles among the last 6. */
  greenOf6: number | null;
  /** Green candles as % of the whole window. */
  greenPct: number | null;
  /** Worst single candle in the window, close vs open % (0 when no candle closed red). */
  maxRedPct: number | null;
  direction: 'up' | 'down' | 'flat' | null;
  /** Mean upper wick of the last 3 candles as % of each candle's range (sellers rejecting the highs). */
  upperWickPct: number | null;
  lastUpperWickPct: number | null;
  /** Mean volume of the last 3 candles / mean of the (up to 9) before them. */
  volTrendRatio: number | null;
  volTrend: 'expanding' | 'fading' | 'steady' | null;
}

/**
 * Split off a still-forming bar: a candle whose interval has not ended at `now` (`t + 5 min > now`) is half a candle and
 * would distort momentum, wicks and volume trend. Returns the newest `CANDLES.limit` completed bars, plus the open time
 * of the newest bar of all (forming included), which is when the pool last traded.
 */
export function splitForming(candles: Candle[], now: number): { completed: Candle[]; forming: Candle | null; lastTradedAt: number | null } {
  const step = CANDLES.aggregate * 60_000;
  const last = candles[candles.length - 1];
  const forming = last && last.t + step > now ? last : null;
  const completed = (forming ? candles.slice(0, -1) : candles).slice(-CANDLES.limit);
  return { completed, forming, lastTradedAt: last ? last.t : null };
}

/**
 * Deterministic candle structure. Never throws: empty or sparse input gives nulls and a note saying so. `opts` carries
 * what splitForming took off: the last-traded time (freshness) and whether a forming bar was dropped.
 */
export function summarize(candles: Candle[], now: number, opts: { lastTradedAt?: number | null; formingDropped?: boolean } = {}): CandleSummary {
  const n = candles.length;
  const tradedAge = opts.lastTradedAt != null ? round(Math.max(0, now - opts.lastTradedAt) / 60_000, 1) : null;
  const out: CandleSummary = {
    count: n, sparse: n < CANDLES.minForStructure, note: null, lastCandleAgeMin: null, lastTradedAgeMin: tradedAge, formingDropped: !!opts.formingDropped, lastClose: null, rangeHigh: null, rangeLow: null,
    fromHighPct: null, fromLowPct: null, rangePosPct: null, mom3Pct: null, mom6Pct: null, greenOf6: null, greenPct: null, maxRedPct: null, direction: null,
    upperWickPct: null, lastUpperWickPct: null, volTrendRatio: null, volTrend: null,
  };
  if (n === 0) {
    out.note = opts.formingDropped
      ? 'only a forming candle so far (brand-new pool): no completed structure to check'
      : 'no candles returned (brand-new or inactive pool): no price structure to check';
    return out;
  }
  const last = candles[n - 1]!;
  const hi = Math.max(...candles.map((k) => k.h));
  const lo = Math.min(...candles.map((k) => k.l));
  out.lastCandleAgeMin = round(Math.max(0, now - last.t) / 60_000, 1);
  if (out.lastTradedAgeMin === null) out.lastTradedAgeMin = out.lastCandleAgeMin;
  out.lastClose = last.c;
  out.rangeHigh = hi;
  out.rangeLow = lo;
  out.fromHighPct = round(((last.c - hi) / hi) * 100);
  out.fromLowPct = round(((last.c - lo) / lo) * 100);
  out.rangePosPct = hi > lo ? round(((last.c - lo) / (hi - lo)) * 100, 1) : 50;
  const wick = (k: Candle) => (k.h > k.l ? ((k.h - Math.max(k.o, k.c)) / (k.h - k.l)) * 100 : 0);
  const tail3 = candles.slice(-3);
  out.upperWickPct = round(tail3.reduce((s, k) => s + wick(k), 0) / tail3.length, 1);
  out.lastUpperWickPct = round(wick(last), 1);
  if (n >= 3) out.mom3Pct = round(((last.c - candles[n - 3]!.o) / candles[n - 3]!.o) * 100);
  if (n >= 6) {
    out.mom6Pct = round(((last.c - candles[n - 6]!.o) / candles[n - 6]!.o) * 100);
    out.greenOf6 = candles.slice(-6).filter((k) => k.c > k.o).length;
    out.greenPct = round((candles.filter((k) => k.c > k.o).length / n) * 100, 1);
    out.maxRedPct = round(Math.min(0, ...candles.map((k) => ((k.c - k.o) / k.o) * 100)));
    const before = candles.slice(Math.max(0, n - 12), n - 3);
    const avg = (ks: Candle[]) => ks.reduce((s, k) => s + k.v, 0) / ks.length;
    const prior = avg(before);
    if (prior > 0) {
      out.volTrendRatio = round(avg(tail3) / prior);
      out.volTrend = out.volTrendRatio >= 1.25 ? 'expanding' : out.volTrendRatio <= 0.8 ? 'fading' : 'steady';
    }
  }
  if (out.mom3Pct !== null) out.direction = out.mom3Pct > 1 ? 'up' : out.mom3Pct < -1 ? 'down' : 'flat';
  const notes: string[] = [];
  if (out.sparse) notes.push(`only ${n} of ${CANDLES.limit} candles (new pool): structure is thin`);
  if (out.lastTradedAgeMin > 3 * CANDLES.aggregate) notes.push(`last trade ${out.lastTradedAgeMin} min ago: little recent trading`);
  out.note = notes.length ? notes.join('; ') : null;
  return out;
}

const FIELD: Record<Exclude<keyof CandleSummary, 'note'>, string> = {
  count: 'count', sparse: 'sparse', lastCandleAgeMin: 'last_candle_age_min', lastTradedAgeMin: 'last_traded_age_min', formingDropped: 'forming_dropped', lastClose: 'last_close', rangeHigh: 'range_high',
  rangeLow: 'range_low', fromHighPct: 'from_high_pct', fromLowPct: 'from_low_pct', rangePosPct: 'range_pos_pct', mom3Pct: 'mom3_pct',
  mom6Pct: 'mom6_pct', greenOf6: 'green_of_6', greenPct: 'green_pct', maxRedPct: 'max_red_pct', direction: 'direction', upperWickPct: 'upper_wick_pct', lastUpperWickPct: 'last_upper_wick_pct',
  volTrendRatio: 'vol_trend_ratio', volTrend: 'vol_trend',
};
/** Evidence field name of each summary value. */
export const OHLCV_FIELDS = Object.fromEntries(Object.entries(FIELD).map(([k, f]) => [k, OHLCV_PREFIX + f])) as Record<keyof typeof FIELD, string>;

export function ohlcvPath(pool: string): string {
  return `${NET}/pools/${pool}/ohlcv/${CANDLES.timeframe}`;
}

export function candleEvidence(endpoint: string, s: CandleSummary, fetchedAt: number): Evidence[] {
  const ev: Evidence[] = [
    { endpoint, field: `${OHLCV_PREFIX}timeframe`, value: CANDLE_LABEL },
    { endpoint, field: `${OHLCV_PREFIX}fetched_at`, value: fetchedAt },
  ];
  for (const [k, f] of Object.entries(FIELD) as [keyof typeof FIELD, string][]) ev.push({ endpoint, field: OHLCV_PREFIX + f, value: s[k] });
  ev.push({ endpoint, field: `${OHLCV_PREFIX}note`, value: s.note });
  return ev;
}

export type StoredCandles = CandleSummary & { fetchedAt: number };

/**
 * The one reader of a candidate's candle rows (the inverse of candleEvidence; the last row of a field wins). Null when
 * the candidate has never had its candles checked.
 */
export function readCandles(c: Pick<Candidate, 'evidence'>): StoredCandles | null {
  const v = new Map<string, Evidence['value']>();
  for (const e of c.evidence) if (e.field.startsWith(OHLCV_PREFIX)) v.set(e.field, e.value);
  const at = v.get(`${OHLCV_PREFIX}fetched_at`);
  if (typeof at !== 'number') return null;
  const n = (k: keyof typeof FIELD) => num(v.get(OHLCV_FIELDS[k]));
  const s = (k: keyof typeof FIELD) => {
    const x = v.get(OHLCV_FIELDS[k]);
    return typeof x === 'string' ? x : null;
  };
  const note = v.get(`${OHLCV_PREFIX}note`);
  return {
    fetchedAt: at, count: n('count') ?? 0, sparse: v.get(OHLCV_FIELDS.sparse) !== false, note: typeof note === 'string' ? note : null,
    lastCandleAgeMin: n('lastCandleAgeMin'), lastTradedAgeMin: n('lastTradedAgeMin') ?? n('lastCandleAgeMin'),
    formingDropped: v.get(OHLCV_FIELDS.formingDropped) === true, lastClose: n('lastClose'), rangeHigh: n('rangeHigh'), rangeLow: n('rangeLow'),
    fromHighPct: n('fromHighPct'), fromLowPct: n('fromLowPct'), rangePosPct: n('rangePosPct'), mom3Pct: n('mom3Pct'), mom6Pct: n('mom6Pct'),
    greenOf6: n('greenOf6'), greenPct: n('greenPct'), maxRedPct: n('maxRedPct'),
    direction: s('direction') as CandleSummary['direction'], upperWickPct: n('upperWickPct'), lastUpperWickPct: n('lastUpperWickPct'),
    volTrendRatio: n('volTrendRatio'), volTrend: s('volTrend') as CandleSummary['volTrend'],
  };
}

function fetchedAt(c: Candidate): number | null {
  return readCandles(c)?.fetchedAt ?? null;
}

/** Replace a candidate's candle rows, re-reading it first so a scout write in between is not undone. updatedAt is kept. */
function writeCandles(ctx: Ctx, id: string, ev: Evidence[]): void {
  const cur = ctx.store.getCandidate(id);
  if (!cur || cur.status !== 'verified') return;
  ctx.store.upsertCandidate({ ...cur, evidence: [...cur.evidence.filter((e) => !e.field.startsWith(OHLCV_PREFIX)), ...ev] });
}

/**
 * The one OHLCV read: the pool's last 24 completed 5m candles (2 h; the forming bar is dropped, its time kept as the
 * last-traded freshness), summarized as `ohlcv.*` evidence. Throws on a failed read.
 */
export async function fetchCandleEvidence(ctx: Pick<Ctx, 'cg'>, pool: string, mint: string | null, lane: Lane): Promise<Evidence[]> {
  const path = ohlcvPath(pool);
  // `token` = the candidate's mint, so an inverted pool (SOL/TOKEN) is still priced in the candidate.
  const doc = await ctx.cg.get(path, { aggregate: CANDLES.aggregate, limit: CANDLES.request, currency: 'usd', token: mint ?? undefined }, lane);
  const now = Date.now();
  const { completed, forming, lastTradedAt } = splitForming(parseOhlcv(doc), now);
  return candleEvidence(path, summarize(completed, now, { lastTradedAt, formingDropped: forming !== null }), now);
}

/**
 * Fetch and summarize candles for the spot and stock candidates in `candidates` whose candle rows are missing or older
 * than one candle. Never throws: a failed read is written as an explicit "unavailable" note, and a 429 stops the rest
 * of this round (the next trader tick retries). Returns the number of OHLCV calls made.
 */
export async function refreshCandles(ctx: Ctx, candidates: Candidate[], now = Date.now()): Promise<number> {
  let calls = 0;
  for (const c of candidates) {
    if ((c.kind !== 'spot' && c.kind !== 'stock') || c.status !== 'verified') continue;
    const at = fetchedAt(c);
    if (at !== null && now - at < TTL_MS) continue;
    if (!c.pool) {
      const s = summarize([], now);
      s.note = 'no pool address known: candles unavailable';
      writeCandles(ctx, c.id, candleEvidence(`${NET}/pools/{none}/ohlcv/${CANDLES.timeframe}`, s, now));
      continue;
    }
    const path = ohlcvPath(c.pool);
    try {
      calls++;
      writeCandles(ctx, c.id, await fetchCandleEvidence(ctx, c.pool, c.mint, 'candles'));
    } catch (err) {
      if (isRateLimit(err)) {
        ctx.log('candles', 'rate limited (429), skipping the rest of this round');
        break;
      }
      const message = err instanceof Error ? err.message : String(err);
      ctx.log('candles', `${c.symbol} ${c.pool}: ${message}`);
      const s = summarize([], now);
      s.note = `candles unavailable: ${message.slice(0, 120)}`;
      writeCandles(ctx, c.id, candleEvidence(path, s, Date.now()));
    }
  }
  return calls;
}
