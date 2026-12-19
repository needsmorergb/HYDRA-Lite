import type { Config } from './config.js';
import type { CoinGecko } from './coingecko/client.js';
import type { Store } from './db.js';

export interface Ctx {
  cfg: Config;
  store: Store;
  cg: CoinGecko;
  log: (unit: string, msg: string, extra?: Record<string, unknown>) => void;
}

export function makeLog(): Ctx['log'] {
  return (unit, msg, extra) => {
    const line = `${new Date().toISOString()} [${unit}] ${msg}`;
    console.log(extra ? `${line} ${JSON.stringify(extra)}` : line);
  };
}
