import type { Config } from './config.js';
import type { Store } from './db.js';
import type { Mode } from './types.js';

/** The one place for account math. Paper cash, exposure and daily P&L all come from here. */

export function utcMidnight(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Paper cash = start balance + realized P&L of paper positions - USD tied up in open paper positions. */
export function paperCash(store: Store, cfg: Pick<Config, 'PAPER_START_USD'>): number {
  const all = store.listPositions(undefined, 10_000).filter((p) => p.mode === 'paper');
  const realized = all.filter((p) => p.status === 'closed').reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
  const open = all.filter((p) => p.status === 'open').reduce((s, p) => s + p.sizeUsd, 0);
  return cfg.PAPER_START_USD + realized - open;
}

/** USD committed to open positions (all modes, or one mode). */
export function openExposure(store: Store, mode?: Mode): number {
  return store
    .listPositions('open', 10_000)
    .filter((p) => !mode || p.mode === mode)
    .reduce((s, p) => s + p.sizeUsd, 0);
}

export function realizedToday(store: Store, mode: Mode, now = Date.now()): number {
  return store.realizedPnlSince(utcMidnight(now), mode);
}

/** USD committed to real entries since UTC midnight (the real daily cap counts entries, not P&L). */
export function realSpentToday(store: Store, now = Date.now()): number {
  const since = utcMidnight(now);
  return store
    .listPositions(undefined, 10_000)
    .filter((p) => p.mode === 'real' && p.openedAt >= since)
    .reduce((s, p) => s + p.sizeUsd, 0);
}

/** The money mode for a kind: real only for spot/stock and only when REAL_TRADING is on. Perps are always paper. */
export function modeFor(cfg: Pick<Config, 'REAL_TRADING'>, kind: 'spot' | 'stock' | 'perp'): Mode {
  return cfg.REAL_TRADING && kind !== 'perp' ? 'real' : 'paper';
}
