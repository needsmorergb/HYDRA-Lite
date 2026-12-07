import { CoinGeckoError } from '../coingecko/client.js';
import type { Ctx } from '../context.js';

/** CoinGecko returns most numbers as strings ("0.0066"); parse to a finite number or null. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function round(x: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
/** Tokens a spot candidate can never be (they are what we trade against). */
export const QUOTE_MINTS: ReadonlySet<string> = new Set([SOL_MINT, USDC_MINT, USDT_MINT]);

/** Minimal JSON:API shapes used by the /onchain endpoints. */
export interface JsonApiResource {
  id: string;
  type: string;
  attributes?: Record<string, any>;
  relationships?: Record<string, { data?: { id: string; type: string } | { id: string; type: string }[] | null }>;
}
export interface JsonApiList {
  data?: JsonApiResource[];
  included?: JsonApiResource[];
}

export function indexIncluded(doc: JsonApiList): Map<string, JsonApiResource> {
  const m = new Map<string, JsonApiResource>();
  for (const r of doc.included ?? []) m.set(`${r.type}:${r.id}`, r);
  return m;
}

export function related(res: JsonApiResource, rel: string, inc: Map<string, JsonApiResource>): JsonApiResource | null {
  const d = res.relationships?.[rel]?.data;
  if (!d || Array.isArray(d)) return null;
  return inc.get(`${d.type}:${d.id}`) ?? null;
}

/**
 * Run one scout tick. A 429 ends the tick quietly (the rest of its calls are skipped and the next
 * interval retries); any other error is logged and recorded as an event, never thrown into the loop.
 */
export async function guardTick(ctx: Ctx, unit: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof CoinGeckoError && err.status === 429) {
      ctx.log(unit, 'rate limited (429), skipping the rest of this tick');
      ctx.store.event(unit, 'rate_limited', { path: err.path });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    ctx.log(unit, `tick failed: ${message}`);
    ctx.store.event(unit, 'error', { message });
  }
}

export function isRateLimit(err: unknown): boolean {
  return err instanceof CoinGeckoError && err.status === 429;
}
