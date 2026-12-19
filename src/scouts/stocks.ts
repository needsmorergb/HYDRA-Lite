import type { Ctx } from '../context.js';
import type { Store } from '../db.js';
import type { Candidate, Evidence } from '../types.js';
import { getPerpTickers, type DerivativeTicker } from './derivatives.js';
import { clamp, guardTick, isRateLimit, num, round, type JsonApiList, type JsonApiResource } from './util.js';

const NET = '/onchain/networks/solana';
const MAP_TTL_MS = 24 * 3600_000;
/** While stocks are frozen the map only guards spot against stock mints; new listings are rare, so weekly is enough. */
export const FROZEN_MAP_TTL_MS = 7 * 24 * 3600_000;
/** /rwas/{id}?tokens=true is one call per stock; refresh at most this many per tick so the budget stays flat. */
const MAP_REFRESH_PER_TICK = 15;
/** tokens/multi accepts up to 30 addresses per call. */
const MULTI_CHUNK = 30;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Tokenized Stocks scout.
 *
 * Mapping (expensive, cached 24 h in the scouts-owned tables `scout_stock_ids` / `scout_stock_tokens`):
 *   /rwas/list?asset_type=stock (1 call per day) then /rwas/{id}?tokens=true for up to 15 stale stocks per tick;
 *   a token's Solana mint is read from tokens[].platforms.solana.
 * Prices (every tick): /onchain/networks/solana/tokens/multi/{addrs}?include=top_pools, 1 call per 30 mints,
 *   plus /rwas/markets (1 call, aggregated tokenized price) and the shared /derivatives read (cached 60 s, optional).
 * Max calls per tick: 15 + 1 (map) + ceil(mints/30) + 1 + 1. Typical steady state: ceil(mints/30) + 2.
 */
export async function stocksTick(ctx: Ctx): Promise<void> {
  await guardTick(ctx, 'stocks', async () => {
    ensureTables(ctx);
    if (ctx.cfg.STOCKS_FROZEN) {
      // Frozen: keep only the mint classification current. No prices, no candidates, no tokens/multi polling.
      await refreshMap(ctx, FROZEN_MAP_TTL_MS);
      return;
    }
    await refreshMap(ctx);
    const rows = ctx.store.db.prepare('SELECT mint, rwa_id, symbol, name FROM scout_stock_tokens').all() as unknown as MapRow[];
    if (rows.length === 0) {
      ctx.log('stocks', 'no Solana Tokenized Stocks mapped yet');
      return;
    }

    // Underlying/aggregated reference prices (best effort; a failure here only drops the gap evidence).
    const tokenized = await tokenizedPrices(ctx, [...new Set(rows.map((r) => r.rwa_id))]);
    const index = await underlyingIndex(ctx);

    const now = Date.now();
    let verified = 0;
    let rejected = 0;
    for (let i = 0; i < rows.length; i += MULTI_CHUNK) {
      const chunk = rows.slice(i, i + MULTI_CHUNK);
      const path = `${NET}/tokens/multi/${chunk.map((r) => r.mint).join(',')}`;
      const doc = await ctx.cg.get<JsonApiList>(path, { include: 'top_pools' }, 'stocks');
      const pools = new Map<string, JsonApiResource>();
      for (const r of doc.included ?? []) if (r.type === 'pool') pools.set(r.id, r);
      const byMint = new Map<string, JsonApiResource>();
      for (const t of doc.data ?? []) if (t.attributes?.address) byMint.set(String(t.attributes.address), t);

      for (const row of chunk) {
        const tok = byMint.get(row.mint);
        const id = `stock:${row.mint}`;
        const prev = ctx.store.getCandidate(id);
        const base = {
          id,
          kind: 'stock' as const,
          symbol: row.symbol,
          name: row.name,
          mint: row.mint,
          perpMarket: null,
          source: 'stocks' as const,
          firstSeenAt: prev?.firstSeenAt ?? now,
          updatedAt: now,
        };
        if (!tok) {
          // Listed by CoinGecko but GeckoTerminal has no market for it: nothing to trade.
          const c: Candidate = { ...base, pool: null, priceUsd: null, liquidityUsd: null, volume24hUsd: null, status: 'rejected', rejectReason: 'no_onchain_market: not returned by tokens/multi', score: 0, evidence: [{ endpoint: path, field: 'present_in_response', value: false }] };
          ctx.store.upsertCandidate(c);
          rejected++;
          continue;
        }
        const a = tok.attributes ?? {};
        const topPoolRef = tok.relationships?.top_pools?.data;
        const topPool = Array.isArray(topPoolRef) ? pools.get(topPoolRef[0]?.id ?? '') : undefined;
        const price = num(a.price_usd);
        const liq = num(topPool?.attributes?.reserve_in_usd) ?? num(a.total_reserve_in_usd);
        const vol = num(a.volume_usd?.h24);
        const tokenizedPx = tokenized.get(row.rwa_id) ?? null;
        const idx = index.get(row.rwa_id) ?? null;
        const vsTokenized = price !== null && tokenizedPx ? pct(price, tokenizedPx) : null;
        const vsUnderlying = price !== null && idx ? pct(price, idx.index) : null;
        const ev: Evidence[] = [
          { endpoint: path, field: 'price_usd', value: price },
          { endpoint: path, field: 'top_pool.reserve_in_usd', value: num(topPool?.attributes?.reserve_in_usd) },
          { endpoint: path, field: 'total_reserve_in_usd', value: num(a.total_reserve_in_usd) },
          { endpoint: path, field: 'volume_usd.h24', value: vol },
          { endpoint: '/rwas/markets', field: 'tokenized_market_data.current_price', value: tokenizedPx },
          { endpoint: '/rwas/markets', field: 'premium_vs_tokenized_market_pct', value: vsTokenized === null ? null : round(vsTokenized, 3) },
          { endpoint: ENDPOINT_DERIVATIVES, field: 'index (underlying reference price)', value: idx?.index ?? null },
          { endpoint: ENDPOINT_DERIVATIVES, field: 'premium_vs_underlying_pct', value: vsUnderlying === null ? null : round(vsUnderlying, 3) },
        ];
        const ok = (liq ?? 0) >= ctx.cfg.MIN_LIQUIDITY_USD;
        const c: Candidate = {
          ...base,
          symbol: String(a.symbol ?? row.symbol),
          name: String(a.name ?? row.name),
          pool: topPool?.attributes?.address ? String(topPool.attributes.address) : null,
          priceUsd: price,
          liquidityUsd: liq,
          volume24hUsd: vol,
          status: ok ? 'verified' : 'rejected',
          rejectReason: ok ? null : `low_liquidity: liquidity=${liq} < ${ctx.cfg.MIN_LIQUIDITY_USD}`,
          score: ok ? stockScore(ctx, liq, vol, vsUnderlying ?? vsTokenized) : 0,
          evidence: ev,
        };
        ctx.store.upsertCandidate(c);
        if (ok) {
          verified++;
          const gap = vsUnderlying ?? vsTokenized;
          if (gap !== null && Math.abs(gap) >= 1) ctx.store.event('stocks', 'price_gap', { id, symbol: c.symbol, mint: row.mint, gapPct: round(gap, 3) });
        } else rejected++;
      }
    }
    ctx.log('stocks', `${verified} verified, ${rejected} rejected of ${rows.length} Tokenized Stocks`);
  });
}

const ENDPOINT_DERIVATIVES = '/derivatives';

interface MapRow {
  mint: string;
  rwa_id: string;
  symbol: string;
  name: string;
}

function pct(price: number, ref: number): number | null {
  return ref > 0 ? ((price - ref) / ref) * 100 : null;
}

/**
 * Stock score 0..100 (ranking only):
 *   liquidity 0..40 = 10*log10(liq / MIN_LIQUIDITY_USD) + 10
 *   turnover  0..30 = 10 * volume24h / liquidity
 *   price gap 0..30 = 6 * |token premium/discount vs reference| in % (a real gap is a signal either way)
 */
export function stockScore(ctx: Ctx, liq: number | null, vol: number | null, gapPct: number | null): number {
  const floor = Math.max(ctx.cfg.MIN_LIQUIDITY_USD, 1);
  const l = liq && liq > 0 ? clamp(10 * Math.log10(liq / floor) + 10, 0, 40) : 0;
  const t = liq && liq > 0 && vol ? clamp((10 * vol) / liq, 0, 30) : 0;
  const g = gapPct === null ? 0 : clamp(6 * Math.abs(gapPct), 0, 30);
  return round(l + t + g);
}

// ---------------------------------------------------------------- mapping cache

/**
 * True when `mint` is a mapped tokenized stock (the stocks scout's mint map, or a stored `stock:` candidate). Spot
 * discovery uses it so a stock never enters the spot lane, frozen or not.
 */
export function isStockMint(store: Store, mint: string): boolean {
  if (store.getCandidate(`stock:${mint}`)) return true;
  try {
    return !!store.db.prepare('SELECT 1 FROM scout_stock_tokens WHERE mint = ?').get(mint);
  } catch {
    return false; // table not created yet (first boot)
  }
}

function ensureTables(ctx: Ctx): void {
  ctx.store.db.exec(`
    CREATE TABLE IF NOT EXISTS scout_stock_ids (rwa_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, name TEXT NOT NULL, fetched_at INTEGER);
    CREATE TABLE IF NOT EXISTS scout_stock_tokens (mint TEXT PRIMARY KEY, rwa_id TEXT NOT NULL, symbol TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scout_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
  `);
}

async function refreshMap(ctx: Ctx, ttlMs = MAP_TTL_MS): Promise<void> {
  const db = ctx.store.db;
  const now = Date.now();
  const listed = db.prepare("SELECT v FROM scout_meta WHERE k = 'stock_list_at'").get() as { v: number } | undefined;
  if (!listed || now - listed.v > ttlMs) {
    const list = await ctx.cg.get<{ id: string; symbol: string; name: string }[]>('/rwas/list', { asset_type: 'stock' }, 'stocks');
    const ins = db.prepare(
      `INSERT INTO scout_stock_ids (rwa_id, symbol, name, fetched_at) VALUES (?, ?, ?, NULL)
       ON CONFLICT(rwa_id) DO UPDATE SET symbol = excluded.symbol, name = excluded.name`,
    );
    for (const s of Array.isArray(list) ? list : []) ins.run(s.id, s.symbol, s.name);
    db.prepare("INSERT INTO scout_meta (k, v) VALUES ('stock_list_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(now);
    ctx.log('stocks', `stock list refreshed: ${Array.isArray(list) ? list.length : 0} stocks`);
  }

  const stale = db
    .prepare('SELECT rwa_id, symbol, name FROM scout_stock_ids WHERE fetched_at IS NULL OR fetched_at < ? ORDER BY fetched_at IS NOT NULL, fetched_at LIMIT ?')
    .all(now - ttlMs, MAP_REFRESH_PER_TICK) as unknown as { rwa_id: string; symbol: string; name: string }[];
  for (const s of stale) {
    try {
      const doc = await ctx.cg.get<{ tokens?: { id: string; symbol: string; name: string; platforms?: Record<string, string> }[] }>(
        `/rwas/${encodeURIComponent(s.rwa_id)}`,
        { tokens: true },
        'stocks',
      );
      db.prepare('DELETE FROM scout_stock_tokens WHERE rwa_id = ?').run(s.rwa_id);
      for (const t of doc.tokens ?? []) {
        const mint = t.platforms?.solana;
        if (mint && BASE58.test(mint)) {
          db.prepare('INSERT OR REPLACE INTO scout_stock_tokens (mint, rwa_id, symbol, name) VALUES (?, ?, ?, ?)').run(mint, s.rwa_id, t.symbol, t.name);
        }
      }
      db.prepare('UPDATE scout_stock_ids SET fetched_at = ? WHERE rwa_id = ?').run(now, s.rwa_id);
    } catch (err) {
      if (isRateLimit(err)) throw err;
      // Retry this stock in about an hour rather than every tick.
      db.prepare('UPDATE scout_stock_ids SET fetched_at = ? WHERE rwa_id = ?').run(now - ttlMs + 3600_000, s.rwa_id);
      ctx.log('stocks', `map ${s.rwa_id} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ------------------------------------------------------------ reference prices

async function tokenizedPrices(ctx: Ctx, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const rows = await ctx.cg.get<{ id: string; tokenized_market_data?: { current_price?: number | null } | null }[]>(
      '/rwas/markets',
      { asset_type: 'stock', ids: ids.slice(0, 250).join(','), per_page: 250 },
      'stocks',
    );
    for (const r of Array.isArray(rows) ? rows : []) {
      const p = num(r.tokenized_market_data?.current_price);
      if (p !== null) out.set(r.id, p);
    }
  } catch (err) {
    if (isRateLimit(err)) throw err;
    ctx.log('stocks', `rwas/markets failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}

/** Underlying reference price from the deepest perp that tracks the stock (derivatives rows carry rwa_id + index). */
async function underlyingIndex(ctx: Ctx): Promise<Map<string, { index: number }>> {
  const out = new Map<string, { index: number; oi: number }>();
  try {
    const rows = await getPerpTickers(ctx, 'stocks');
    for (const t of rows as DerivativeTicker[]) {
      if (!t.rwa_id || !(t.index && t.index > 0)) continue;
      const cur = out.get(t.rwa_id);
      if (!cur || (t.open_interest ?? 0) > cur.oi) out.set(t.rwa_id, { index: t.index, oi: t.open_interest ?? 0 });
    }
  } catch (err) {
    if (isRateLimit(err)) throw err;
    ctx.log('stocks', `derivatives reference failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}
