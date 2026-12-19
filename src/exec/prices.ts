import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';
import { getPerpTickers } from '../scouts/derivatives.js';

/** Price reads from CoinGecko used by cage, executor and exits. Always through ctx.cg. */

const CHUNK = 30;

type ByMint = Record<string, string | number | null>;
interface TokenPriceResp {
  data?: { attributes?: { token_prices?: ByMint; total_reserve_in_usd?: ByMint } };
}

const num = (v: string | number | null | undefined) => (typeof v === 'string' ? Number(v) : v);

/**
 * Batch USD prices for Solana mints. Missing/unparseable mints are simply absent from the map. Pass `reserves` to
 * also read each token's pool reserve in USD in the same call (`include_total_reserve_in_usd`); it is filled in place.
 */
export async function tokenPrices(ctx: Pick<Ctx, 'cg'>, mints: string[], lane: Lane, opts: { reserves?: Map<string, number> } = {}): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const uniq = [...new Set(mints)];
  const params = opts.reserves ? { include_total_reserve_in_usd: 'true' } : {};
  for (let i = 0; i < uniq.length; i += CHUNK) {
    const chunk = uniq.slice(i, i + CHUNK);
    const res = await ctx.cg.get<TokenPriceResp>(`/onchain/simple/networks/solana/token_price/${chunk.join(',')}`, params, lane);
    const prices = res.data?.attributes?.token_prices ?? {};
    for (const [k, v] of Object.entries(prices)) {
      const n = num(v);
      if (typeof n === 'number' && Number.isFinite(n) && n > 0) out.set(k, n);
    }
    if (!opts.reserves) continue;
    for (const [k, v] of Object.entries(res.data?.attributes?.total_reserve_in_usd ?? {})) {
      const n = num(v);
      if (typeof n === 'number' && Number.isFinite(n) && n >= 0) opts.reserves.set(k, n);
    }
  }
  return out;
}

/**
 * Current price for perp markets, keyed by the perpMarket id the perps scout writes: "<ticker symbol>@<exchange_id>".
 * Reads through getPerpTickers, the one /derivatives read (cached 60 s), so marks and scouting share a call.
 */
export async function perpPrices(ctx: Ctx, markets: string[], lane: Lane): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (markets.length === 0) return out;
  const rows = await getPerpTickers(ctx, lane);
  for (const id of new Set(markets)) {
    const at = id.lastIndexOf('@');
    if (at <= 0) continue;
    const sym = id.slice(0, at);
    const venue = id.slice(at + 1);
    const hit = rows.find((t) => t.symbol === sym && t.exchange_id === venue);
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
