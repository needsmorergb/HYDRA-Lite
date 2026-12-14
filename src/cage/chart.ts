import { entryMetrics } from '../learning/features.js';
import { CANDLES, readCandles } from '../scouts/candles.js';
import type { Candidate } from '../types.js';

/**
 * Hard chart rails for spot entries. Deterministic, and they read only what the candle check already wrote on the
 * candidate (2 h of 5m pool candles from CoinGecko OHLCV, plus the sampled recent trades), so they cost no API call.
 *
 * Codes, checked in this order:
 *  - chart_unseen:       no fresh chart was read (never fetched, fetch failed, under 6 candles, or no trade for 15+ min).
 *  - chart_farm:         bot-made chart: a one-way staircase with no real red candle, or recent trades of a few dollars.
 *  - chart_dump:         spike-and-dump: far under the 2 h high, or well under it and still falling.
 *  - chart_bleed:        persistent downtrend: last 3 and 6 candles both down, with most of the last 6 red.
 *  - chart_distribution: heavy upper wicks on the last 3 candles (sellers hitting every high) on fading volume.
 */
export const CHART_RULES = {
  /** Candle rows older than this are not a chart the cage has seen (the trader refreshes them every 5 min). */
  maxFetchAgeMin: 15,
  /** No candle for this long = no live trading to read. */
  maxLastCandleAgeMin: 15,
  minCandles: CANDLES.minForStructure,
  farm: {
    /** Staircase: needs most of the window to judge. */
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
  dump: {
    /** This far under the 2 h high is a dumped chart whatever the last candles do. */
    deepFromHighPct: -25,
    /** This far under it is a dump when the last 3 and 6 candles are still falling. */
    fallingFromHighPct: -15,
  },
  bleed: { maxGreenOf6: 2 },
  distribution: {
    /** Mean upper wick of the last 3 candles, % of their range, on fading volume... */
    wickOnFadingVolPct: 45,
    /** ...or this much whatever the volume. */
    wickAnyVolPct: 60,
  },
} as const;

export interface ChartRefusal {
  code: 'chart_unseen' | 'chart_farm' | 'chart_dump' | 'chart_bleed' | 'chart_distribution';
  detail: string;
}

const pct = (x: number) => `${x > 0 ? '+' : ''}${x}%`;

/** Null when the chart passes every rail. Only call it for spot entries. */
export function chartCheck(c: Pick<Candidate, 'evidence' | 'liquidityUsd' | 'volume24hUsd' | 'score'>, now: number): ChartRefusal | null {
  const R = CHART_RULES;
  const k = readCandles(c);
  if (!k) return { code: 'chart_unseen', detail: 'no 5m candles were read for this coin: no blind entries' };
  const fetchedMin = Math.round((now - k.fetchedAt) / 60_000);
  if (fetchedMin > R.maxFetchAgeMin) return { code: 'chart_unseen', detail: `candles last read ${fetchedMin} min ago (max ${R.maxFetchAgeMin})` };
  if (k.count < R.minCandles) {
    return { code: 'chart_unseen', detail: k.count === 0 && k.note ? k.note : `only ${k.count} candles (need ${R.minCandles})` };
  }
  if (k.lastCandleAgeMin !== null && k.lastCandleAgeMin > R.maxLastCandleAgeMin) {
    return { code: 'chart_unseen', detail: `last candle ${k.lastCandleAgeMin} min old: no live trading to read` };
  }

  const { recentAvgTradeUsd: avg, recentTrades } = entryMetrics(c);
  if (avg !== null && recentTrades !== null && recentTrades >= R.farm.minTradesSampled && avg < R.farm.minAvgTradeUsd) {
    return { code: 'chart_farm', detail: `${recentTrades} recent trades average $${avg} each (under $${R.farm.minAvgTradeUsd}): bot volume` };
  }
  if (
    k.count >= R.farm.minCandles && k.fromLowPct !== null && k.fromLowPct >= R.farm.minRisePct &&
    k.greenPct !== null && k.greenPct >= R.farm.minGreenPct && k.maxRedPct !== null && k.maxRedPct > R.farm.maxRedFloorPct
  ) {
    return {
      code: 'chart_farm',
      detail: `staircase: ${pct(k.fromLowPct)} in ${k.count} candles, ${k.greenPct}% green, worst candle ${k.maxRedPct}% (a real market dips; a bot ramp does not)`,
    };
  }

  const falling = k.mom3Pct !== null && k.mom6Pct !== null && k.mom3Pct < 0 && k.mom6Pct < 0;
  if (k.fromHighPct !== null && k.fromHighPct <= R.dump.deepFromHighPct) {
    return { code: 'chart_dump', detail: `${k.fromHighPct}% under the 2h high (limit ${R.dump.deepFromHighPct}%)` };
  }
  if (k.fromHighPct !== null && k.fromHighPct <= R.dump.fallingFromHighPct && falling) {
    return { code: 'chart_dump', detail: `${k.fromHighPct}% under the 2h high and still falling (3-candle ${k.mom3Pct}%, 6-candle ${k.mom6Pct}%)` };
  }
  if (falling && k.greenOf6 !== null && k.greenOf6 <= R.bleed.maxGreenOf6) {
    return { code: 'chart_bleed', detail: `3-candle ${k.mom3Pct}%, 6-candle ${k.mom6Pct}%, only ${k.greenOf6} of the last 6 candles green` };
  }
  if (k.upperWickPct !== null) {
    const fading = k.volTrend === 'fading';
    if (k.upperWickPct >= R.distribution.wickAnyVolPct || (fading && k.upperWickPct >= R.distribution.wickOnFadingVolPct)) {
      return { code: 'chart_distribution', detail: `upper wicks ${k.upperWickPct}% of the last 3 candles' range, volume ${k.volTrend ?? 'unknown'}` };
    }
  }
  return null;
}
