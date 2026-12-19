import type { Config } from '../config.js';
import type { Candidate } from '../types.js';

export type GtCfg = Pick<Config, 'MIN_GT_SCORE' | 'MIN_GT_SCORE_LIQUID' | 'LIQUID_TIER_USD' | 'LIQUID_TIER_MIN_TX_H1' | 'LIQUID_TIER_MIN_TURNOVER'>;

/** A finite, non-negative number, else null (missing, NaN, Infinity or a nonsense negative all count as unknown). */
const known = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** The cage's one reader of a numeric evidence field (null when missing or unusable). */
export const evNum = (c: Pick<Candidate, 'evidence'>, field: string): number | null => known(c.evidence.find((x) => x.field === field)?.value);

/**
 * The one GT-score floor, used by the spot scout's verify screen AND the cage, so they never disagree.
 * An established coin earns the lower `MIN_GT_SCORE_LIQUID` floor only when all three hold:
 *   liquidity >= LIQUID_TIER_USD, last-hour txns (buys + sells) >= LIQUID_TIER_MIN_TX_H1,
 *   24h volume >= LIQUID_TIER_MIN_TURNOVER x liquidity.
 * Anything else (thin, quiet, unknown) keeps the strict `MIN_GT_SCORE`: missing or non-finite liquidity, volume, buys or
 * sells is strict, whatever the thresholds are set to. The tier can only relax the floor: if MIN_GT_SCORE_LIQUID is
 * configured at or above MIN_GT_SCORE it changes nothing.
 */
export function gtFloor(cfg: GtCfg, c: Pick<Candidate, 'liquidityUsd' | 'volume24hUsd' | 'evidence'>): { floor: number; tier: 'liquid' | 'strict' } {
  const strict = { floor: cfg.MIN_GT_SCORE, tier: 'strict' as const };
  if (cfg.MIN_GT_SCORE_LIQUID >= cfg.MIN_GT_SCORE) return strict;
  const liq = known(c.liquidityUsd);
  const vol = known(c.volume24hUsd);
  const buys = evNum(c, 'transactions.h1.buys');
  const sells = evNum(c, 'transactions.h1.sells');
  if (liq === null || vol === null || buys === null || sells === null) return strict;
  const liquid = liq >= cfg.LIQUID_TIER_USD && buys + sells >= cfg.LIQUID_TIER_MIN_TX_H1 && vol >= cfg.LIQUID_TIER_MIN_TURNOVER * liq;
  return liquid ? { floor: cfg.MIN_GT_SCORE_LIQUID, tier: 'liquid' } : strict;
}
