import type { Config } from '../config.js';
import type { Candidate } from '../types.js';
import { evNum } from './gt.js';

export interface FlowRefusal {
  code: 'weak_buy_flow' | 'buy_flow_unknown';
  detail: string;
}

/**
 * Buy-flow rail for spot entries: last-hour buys / sells (transaction counts from CoinGecko pool data, already on the
 * candidate, so no API call) must be at least SPOT_MIN_H1_BUY_SELL_RATIO. Fails closed: missing or unusable counts, or no
 * sells at all (no ratio to read), are refused as buy_flow_unknown. Null when the flow passes. Only call it for spot entries.
 */
export function buyFlowCheck(cfg: Pick<Config, 'SPOT_MIN_H1_BUY_SELL_RATIO'>, c: Pick<Candidate, 'evidence'>): FlowRefusal | null {
  const min = cfg.SPOT_MIN_H1_BUY_SELL_RATIO;
  const buys = evNum(c, 'transactions.h1.buys');
  const sells = evNum(c, 'transactions.h1.sells');
  if (buys === null || sells === null) return { code: 'buy_flow_unknown', detail: `1h buys ${buys ?? 'unknown'}, sells ${sells ?? 'unknown'}: no buy/sell ratio to read (need ${min}+)` };
  if (sells === 0) return { code: 'buy_flow_unknown', detail: `1h buys ${buys}, sells 0: no two-sided trading to read (need ${min}+)` };
  const ratio = buys / sells;
  // Three decimals, cut not rounded, so a refused ratio never reads as the minimum itself.
  if (ratio < min) return { code: 'weak_buy_flow', detail: `1h buy/sell ratio ${Math.floor(ratio * 1000) / 1000} (${buys} buys, ${sells} sells) < ${min}` };
  return null;
}
