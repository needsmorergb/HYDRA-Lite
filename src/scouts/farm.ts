import type { Store } from '../db.js';
import type { Candidate } from '../types.js';
import { readCandles } from './candles.js';
import { num, round } from './util.js';

/**
 * Bundle and farm detection: the one set of deterministic heuristics that says "this coin is a farm or a bundle".
 * The cage runs it on every spot entry: `chartFarm` (inside chartCheck), `bundleCheck` and the sticky `farmQuarantine`.
 * The trader's prompt hides the same coins, so the model never spends a proposal on one.
 *
 * Codes:
 *  - chart_farm:    bot-made chart: recent trades of a few dollars each, or a one-way staircase with no real red candle.
 *  - thin_holders:  fewer than `minHolders` token holders: a few wallets (a bundle) own the float.
 *  - wash_volume:   24 h volume over `maxVolLiq` times the pool's liquidity: the same money churned by bots.
 *  - farm_quarantine: refused for a sticky farm or security code in the last `stickyMs` (see `farmQuarantine`).
 *  Plus the verify security codes (securityScreen in spot.ts): authorities, honeypot, gt_score_low, holders_unknown,
 *  top10_concentrated.
 */
export const FARM_RULES = {
  chart: {
    /** Staircase: needs most of the 2 h window to judge... */
    minCandles: 18,
    /** ...up at least this much off the 2 h low... */
    minRisePct: 4,
    /** ...with at least this share of green candles... */
    minGreenPct: 60,
    /** ...and no candle closing more than this far under its open. A real market has red candles; a bot ramp does not. */
    maxRedFloorPct: -0.75,
    /** Recent trades averaging under this many USD are bot volume (real Solana pools here average $27-$130). */
    minAvgTradeUsd: 10,
    minTradesSampled: 50,
  },
  /** Fewer token holders than this is a bundle: verified coins here run p10 ~1,450 holders. */
  minHolders: 500,
  /** 24 h volume / liquidity at or above this is wash trading (verified coins: p50 1.8x, p99 67x: the farms). */
  maxVolLiq: 50,
  /** A sticky farm refusal quarantines the coin this long. */
  stickyMs: 24 * 60 * 60_000,
} as const;

export interface FarmHit {
  code: string;
  detail: string;
}

/**
 * The codes that quarantine a coin in the cage for `stickyMs`: proven farms, bundles and unsafe tokens. A data gap
 * (`*_unknown`, holders_unknown) or a GT score are not sticky: they can honestly change on the next read.
 */
export const STICKY_FARM_CODES: ReadonlySet<string> = new Set([
  'chart_farm', 'thin_holders', 'wash_volume', 'top10_concentrated', 'mint_authority_active', 'freeze_authority_active', 'honeypot',
]);

type Readable = Pick<Candidate, 'evidence' | 'liquidityUsd' | 'volume24hUsd'>;
const pct = (x: number) => `${x > 0 ? '+' : ''}${x}%`;

/** The latest numeric value of an evidence field: verify appends a fresh read after the old one, so the last row wins. */
function latest(c: Readable, field: string): number | null {
  for (let i = c.evidence.length - 1; i >= 0; i--) {
    const e = c.evidence[i]!;
    const n = e.field === field ? num(e.value) : null;
    if (n !== null) return n;
  }
  return null;
}

/** chart_farm on a candidate's evidence: bot-sized recent trades, or a one-way staircase in the 5m candles. No API call. */
export function chartFarm(c: Readable): FarmHit | null {
  const R = FARM_RULES.chart;
  const recentTrades = (latest(c, 'recent_trades.buy_count') ?? 0) + (latest(c, 'recent_trades.sell_count') ?? 0);
  const buyUsd = latest(c, 'recent_trades.buy_usd');
  const avg = recentTrades > 0 && buyUsd !== null ? round((buyUsd + (latest(c, 'recent_trades.sell_usd') ?? 0)) / recentTrades) : null;
  if (avg !== null && recentTrades >= R.minTradesSampled && avg < R.minAvgTradeUsd) {
    return { code: 'chart_farm', detail: `${recentTrades} recent trades average $${avg} each (under $${R.minAvgTradeUsd}): bot volume` };
  }
  const k = readCandles(c);
  if (
    k && k.count >= R.minCandles && k.fromLowPct !== null && k.fromLowPct >= R.minRisePct &&
    k.greenPct !== null && k.greenPct >= R.minGreenPct && k.maxRedPct !== null && k.maxRedPct > R.maxRedFloorPct
  ) {
    return {
      code: 'chart_farm',
      detail: `staircase: ${pct(k.fromLowPct)} in ${k.count} candles, ${k.greenPct}% green, worst candle ${k.maxRedPct}% (a real market dips; a bot ramp does not)`,
    };
  }
  return null;
}

/** Bundle and wash checks on a candidate's evidence: thin_holders, wash_volume. No API call; unknown numbers pass. */
export function bundleCheck(c: Readable): FarmHit | null {
  const holders = latest(c, 'holders.count');
  if (holders !== null && holders < FARM_RULES.minHolders) {
    return { code: 'thin_holders', detail: `${holders} holders (under ${FARM_RULES.minHolders}): a few wallets hold the float` };
  }
  const liq = c.liquidityUsd;
  const vol = c.volume24hUsd;
  if (liq != null && liq > 0 && vol != null && vol / liq >= FARM_RULES.maxVolLiq) {
    return { code: 'wash_volume', detail: `24h volume ${Math.round(vol / liq)}x liquidity (limit ${FARM_RULES.maxVolLiq}x): wash-traded` };
  }
  return null;
}

/**
 * Sticky quarantine: a coin verify or the cage refused for a `STICKY_FARM_CODES` code in the last `stickyMs` stays out,
 * even when a later read lands just under the line (top-10 at 59% after 61%, a few big trades lifting the average).
 */
export function farmQuarantine(store: Store, c: Pick<Candidate, 'id'>, now = Date.now()): FarmHit | null {
  const hit = store.refusalHistory(c.id, now - FARM_RULES.stickyMs, now).find((r) => STICKY_FARM_CODES.has(r.code));
  if (!hit) return null;
  return {
    code: 'farm_quarantine',
    detail: `${hit.stage === 'verify' ? 'verify rejected' : 'cage refused'} it as ${hit.code} at ${new Date(hit.at).toISOString().slice(0, 16)}Z (${hit.detail}); quarantined ${FARM_RULES.stickyMs / 3_600_000} h`.slice(0, 300),
  };
}
