import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';

/** Price reads from CoinGecko used by cage, executor and exits. Always through ctx.cg. */

const CHUNK = 30;

interface TokenPriceResp {
  data?: { attributes?: { token_prices?: Record<string, string | number | null> } };
}

/** Batch USD prices for Solana mints. Missing/unparseable mints are simply absent from the map. */
export async function tokenPrices(ctx: Ctx, mints: string[], lane: Lane): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const uniq = [...new Set(mints)];
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const chunk = uniq.slice(i, i + CHUNK);
    const res = await ctx.cg.get<TokenPriceResp>(`/onchain/simple/networks/solana/token_price/${chunk.join(',')}`, {}, lane);
    const prices = res.data?.attributes?.token_prices ?? {};
    for (const [k, v] of Object.entries(prices)) {
      const n = typeof v === 'string' ? Number(v) : v;
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) out.set(k, n);
    }
  }
  return out;
}

interface DerivativeTicker {
  market?: string;
  symbol?: string;
  price?: string | number | null;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Current price for perp markets, keyed by the perpMarket id ("SYMBOL@market"). One /derivatives call covers all.
 * Matching: ticker.symbol equals the symbol part (ignoring punctuation/case) and, when a market part is given,
 * the ticker's exchange name contains it.
 */
export async function perpPrices(ctx: Ctx, markets: string[], lane: Lane): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (markets.length === 0) return out;
  const list = await ctx.cg.get<DerivativeTicker[]>('/derivatives', {}, lane);
  if (!Array.isArray(list)) return out;
  for (const id of new Set(markets)) {
    const at = id.lastIndexOf('@');
    const sym = norm(at >= 0 ? id.slice(0, at) : id);
    const venue = at >= 0 ? norm(id.slice(at + 1)) : '';
    const hit = list.find((t) => t.symbol && norm(t.symbol) === sym && (!venue || norm(t.market ?? '').includes(venue)));
    const n = hit?.price == null ? NaN : Number(hit.price);
    if (Number.isFinite(n) && n > 0) out.set(id, n);
  }
  return out;
}

interface TokenInfoResp {
  data?: { attributes?: { decimals?: number | string | null } };
}

const decimalsCache = new Map<string, number>();

/** SPL decimals for a mint (CoinGecko onchain token endpoint), cached for the process. */
export async function tokenDecimals(ctx: Ctx, mint: string, lane: Lane): Promise<number> {
  const hit = decimalsCache.get(mint);
  if (hit !== undefined) return hit;
  const res = await ctx.cg.get<TokenInfoResp>(`/onchain/networks/solana/tokens/${mint}`, {}, lane);
  const d = Number(res.data?.attributes?.decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) throw new Error(`no decimals for ${mint}`);
  decimalsCache.set(mint, d);
  return d;
}

/** Test hook. */
export function clearDecimalsCache(): void {
  decimalsCache.clear();
}
