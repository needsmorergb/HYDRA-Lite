import { openExposure, paperCash } from '../account.js';
import type { Config } from '../config.js';
import type { Store } from '../db.js';
import { slotLane, type Position, type SlotLane } from '../types.js';

/**
 * Position slots: two fixed, independent budgets. Spot (and perps) use `MAX_OPEN_POSITIONS`; tokenized stocks use
 * `MAX_STOCK_POSITIONS`, so an open stock never takes a spot slot or the reverse. `MAX_DEPLOYED_PCT` of equity caps both
 * together (`paperDeployment`).
 */
export type SlotsCfg = Pick<Config, 'MAX_OPEN_POSITIONS' | 'MAX_STOCK_POSITIONS'>;

/** Open positions per budget against the caps: what the cage enforces and the prompt and dashboard show. */
export function slotCounts(open: Pick<Position, 'kind'>[], cfg: SlotsCfg): Record<SlotLane, { open: number; max: number }> {
  const n = (lane: SlotLane) => open.filter((x) => slotLane(x.kind) === lane).length;
  return { spot: { open: n('spot'), max: cfg.MAX_OPEN_POSITIONS }, stock: { open: n('stock'), max: cfg.MAX_STOCK_POSITIONS } };
}

/** Paper USD deployed vs the `MAX_DEPLOYED_PCT` cap at `asOf`: equity here is cash plus the cost of open positions. */
export function paperDeployment(store: Store, cfg: Pick<Config, 'PAPER_START_USD' | 'MAX_DEPLOYED_PCT'>, asOf?: number) {
  const deployedUsd = openExposure(store, 'paper', asOf);
  const equityUsd = paperCash(store, cfg, asOf) + deployedUsd;
  const capUsd = (cfg.MAX_DEPLOYED_PCT / 100) * equityUsd;
  return { deployedUsd, equityUsd, capUsd, roomUsd: capUsd - deployedUsd };
}
