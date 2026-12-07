import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';

/** One row of /derivatives (verified against the live API 2026-12). Numbers arrive as numbers, price as a string. */
export interface DerivativeTicker {
  market: string; // venue display name, e.g. "Drift Protocol"
  symbol: string; // venue symbol, e.g. "SOLUSDT"
  index_id: string | null; // underlying, e.g. "SOL"
  coin_id: string | null;
  rwa_id: string | null; // set for Tokenized Stock perps (the stock's /rwas id)
  exchange_id: string;
  price: string | number | null;
  contract_type: string;
  index: number | null; // underlying reference price
  basis: number | null;
  spread: number | null;
  funding_rate: number | null; // percent per funding interval
  open_interest: number | null; // USD
  volume_24h: number | null; // USD
}

const TTL_MS = 60_000;
let cache: { at: number; rows: DerivativeTicker[] } | null = null;
let venues: { at: number; ids: Set<string> } | null = null;
const VENUES_TTL_MS = 24 * 3600_000;

/**
 * The one /derivatives read (perps scout and the Tokenized Stocks reference price both use it).
 * Cached 60 s so two scouts ticking close together cost one call. Max calls: 1 per minute.
 */
export async function getPerpTickers(ctx: Ctx, lane: Lane): Promise<DerivativeTicker[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.rows;
  const rows = await ctx.cg.get<DerivativeTicker[]>('/derivatives', { contract_type: 'perpetual' }, lane);
  cache = { at: Date.now(), rows: Array.isArray(rows) ? rows : [] };
  return cache.rows;
}

/** Exchange ids from /derivatives/exchanges/list that look like Solana venues; cached 24 h (1 call per day). */
const SOLANA_VENUE = /drift|jupiter|jup-|flash|pacifica|zeta|mango|adrena|solana|phoenix/i;
export async function getSolanaVenueIds(ctx: Ctx, lane: Lane): Promise<Set<string>> {
  if (venues && Date.now() - venues.at < VENUES_TTL_MS) return venues.ids;
  const list = await ctx.cg.get<{ id: string; name: string }[]>('/derivatives/exchanges/list', {}, lane);
  const ids = new Set<string>();
  for (const e of Array.isArray(list) ? list : []) if (SOLANA_VENUE.test(e.id) || SOLANA_VENUE.test(e.name)) ids.add(e.id);
  venues = { at: Date.now(), ids };
  return ids;
}

/** Tests only: drop the 60 s ticker cache (and, unless keepVenues, the daily venue list). */
export function resetDerivativesCache(keepVenues = false): void {
  cache = null;
  if (!keepVenues) venues = null;
}
