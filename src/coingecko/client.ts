import type { Config } from '../config.js';
import type { CallStatus, Store } from '../db.js';

/**
 * The one CoinGecko client. Every scout, the cage and the exit watcher go through it, so one rate budget
 * covers the whole swarm. Lanes share the budget by weight: when the bucket is short, higher-weight lanes go first.
 */
export type Lane = 'exits' | 'cage' | 'candles' | 'discovery' | 'verify' | 'stocks' | 'perps';

const LANE_PRIORITY: Record<Lane, number> = {
  exits: 0, // open positions are never starved
  cage: 1,
  verify: 2,
  candles: 2, // pre-entry OHLCV for the trader's candidates
  discovery: 3,
  stocks: 4,
  perps: 4,
};

export class CoinGeckoError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

interface Waiter {
  lane: Lane;
  resolve: () => void;
}

export class CoinGecko {
  private readonly base: string;
  private readonly header: string;
  private tokens: number;
  private readonly capacity: number;
  private readonly waiters: Waiter[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly cfg: Pick<Config, 'COINGECKO_API_KEY' | 'COINGECKO_API_TIER' | 'COINGECKO_CALLS_PER_MIN'>,
    private readonly store?: Store,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.base = cfg.COINGECKO_API_TIER === 'pro' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
    this.header = cfg.COINGECKO_API_TIER === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    this.capacity = Math.max(1, Math.floor(cfg.COINGECKO_CALLS_PER_MIN / 6)); // 10 s burst
    this.tokens = this.capacity;
  }

  get tier(): 'pro' | 'demo' {
    return this.cfg.COINGECKO_API_TIER;
  }

  /** GET a CoinGecko path, e.g. get('/onchain/networks/solana/trending_pools', { duration: '1h' }, 'discovery'). */
  async get<T = unknown>(path: string, params: Record<string, string | number | boolean | undefined>, lane: Lane): Promise<T> {
    await this.take(lane);
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, String(v));
    const endpoint = normalizePath(path);
    this.store?.countCall(endpoint);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: { accept: 'application/json', [this.header]: this.cfg.COINGECKO_API_KEY },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      this.store?.countStatus(endpoint, 'net_err');
      throw err;
    }
    this.store?.countStatus(endpoint, statusClass(res.status));
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 200);
      throw new CoinGeckoError(res.status, path, `CoinGecko ${res.status} on ${path}: ${text}`);
    }
    return (await res.json()) as T;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private take(lane: Lane): Promise<void> {
    if (this.tokens >= 1 && this.waiters.length === 0) {
      this.tokens -= 1;
      return Promise.resolve();
    }
    this.ensureTimer();
    return new Promise((resolve) => {
      this.waiters.push({ lane, resolve });
      this.waiters.sort((a, b) => LANE_PRIORITY[a.lane] - LANE_PRIORITY[b.lane]);
    });
  }

  private ensureTimer(): void {
    if (this.timer) return;
    const perSec = this.cfg.COINGECKO_CALLS_PER_MIN / 60;
    this.timer = setInterval(() => {
      this.tokens = Math.min(this.capacity, this.tokens + perSec);
      while (this.tokens >= 1 && this.waiters.length) {
        this.tokens -= 1;
        this.waiters.shift()!.resolve();
      }
      if (!this.waiters.length && this.tokens >= this.capacity) this.stop();
    }, 1000);
    this.timer.unref();
  }
}

/** Collapse addresses and asset ids so call accounting groups by endpoint, not by token. */
/** HTTP status to the call-outcome class counted per endpoint. */
export function statusClass(status: number): CallStatus {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 404) return '404';
  if (status === 429) return '429';
  if (status >= 500) return '5xx';
  return '4xx';
}

export function normalizePath(path: string): string {
  // One address or a comma-separated list (multi-token price reads) both count as one endpoint.
  const b58 = '[1-9A-HJ-NP-Za-km-z]{32,44}';
  const hex = '0x[0-9a-fA-F]{40}';
  return path
    .replace(new RegExp(`/(?:${b58}|${hex})(?:,(?:${b58}|${hex}))*(?=/|$)`, 'g'), '/{addr}')
    .replace(/^\/rwas\/(?!list$)[^/]+/, '/rwas/{id}');
}

/** Shown wherever CoinGecko data is displayed (hackathon attribution rule). */
export const ATTRIBUTION = 'Powered by CoinGecko API';
export const ATTRIBUTION_URL = 'https://www.coingecko.com/en/api';
