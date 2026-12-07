import type { Ctx } from '../context.js';
import type { Candidate, Evidence } from '../types.js';
import { getPerpTickers, getSolanaVenueIds, type DerivativeTicker } from './derivatives.js';
import { clamp, guardTick, num, round } from './util.js';

/** Solana-ecosystem coins we watch perps for. A constant list, edit here to widen it. */
export const SOLANA_PERP_COINS: readonly string[] = ['SOL', 'JUP', 'BONK', 'WIF', 'JTO', 'PYTH', 'RAY', 'RENDER', 'POPCAT', 'W', 'TNSR', 'DRIFT', 'KMNO', 'FARTCOIN'];

const ENDPOINT = '/derivatives';
/** Previous open interest per market, in memory, to compute OI change between ticks. */
const prevOi = new Map<string, number>();

/** Venue symbols often carry a unit prefix (1000BONK, kBONK, 1MBABYDOGE). Map them back to the coin. */
function coinOf(t: DerivativeTicker): string | null {
  const raw = (t.index_id ?? '').toUpperCase().replace(/^(1000000|1000|1M|K)(?=[A-Z])/, '');
  return raw || null;
}

/**
 * Perps scout. Max calls per tick: 1 (/derivatives, 60 s shared cache), plus 1 per day for
 * /derivatives/exchanges/list. For each watched coin it picks the deepest (highest open interest) Solana venue
 * if one lists it, else the deepest venue overall. Paper-only: perps are never traded for real in this app.
 */
export async function perpsTick(ctx: Ctx): Promise<void> {
  await guardTick(ctx, 'perps', async () => {
    const solVenues = await getSolanaVenueIds(ctx, 'perps');
    const rows = await getPerpTickers(ctx, 'perps');
    const watch = new Set(SOLANA_PERP_COINS);
    const best = new Map<string, { t: DerivativeTicker; solana: boolean }>();
    for (const t of rows) {
      const coin = coinOf(t);
      if (!coin || !watch.has(coin) || t.funding_rate == null || t.open_interest == null) continue;
      const solana = solVenues.has(t.exchange_id);
      const cur = best.get(coin);
      const better = !cur || (solana && !cur.solana) || (solana === cur.solana && (t.open_interest ?? 0) > (cur.t.open_interest ?? 0));
      if (better) best.set(coin, { t, solana });
    }
    const now = Date.now();
    for (const [coin, { t, solana }] of best) {
      const market = `${t.symbol}@${t.exchange_id}`;
      const oi = t.open_interest!;
      const before = prevOi.get(market);
      const oiChangePct = before && before > 0 ? ((oi - before) / before) * 100 : null;
      prevOi.set(market, oi);
      const funding = t.funding_rate!;
      const basis = t.basis;
      const id = `perp:${market}`;
      const prev = ctx.store.getCandidate(id);
      const ev: Evidence[] = [
        { endpoint: ENDPOINT, field: 'funding_rate', value: funding },
        { endpoint: ENDPOINT, field: 'open_interest', value: oi },
        { endpoint: ENDPOINT, field: 'open_interest_change_pct_since_last_tick', value: oiChangePct === null ? null : round(oiChangePct, 3) },
        { endpoint: ENDPOINT, field: 'basis', value: basis },
        { endpoint: ENDPOINT, field: 'spread', value: t.spread },
        { endpoint: ENDPOINT, field: 'volume_24h', value: t.volume_24h },
        { endpoint: ENDPOINT, field: 'index', value: t.index },
        { endpoint: ENDPOINT, field: 'is_solana_venue', value: solana },
      ];
      const c: Candidate = {
        id,
        kind: 'perp',
        symbol: coin,
        name: `${coin} perpetual on ${t.market}`,
        mint: null,
        pool: null,
        perpMarket: market,
        priceUsd: num(t.price),
        liquidityUsd: oi, // open interest is the depth proxy for a perp
        volume24hUsd: t.volume_24h,
        status: 'verified',
        rejectReason: null,
        score: perpScore(funding, oiChangePct, basis, solana),
        evidence: ev,
        source: 'perps',
        firstSeenAt: prev?.firstSeenAt ?? now,
        updatedAt: now,
      };
      ctx.store.upsertCandidate(c);
      if (c.score >= 50) ctx.store.event('perps', 'signal', { id, funding, oiChangePct, basis, score: c.score });
    }
    ctx.log('perps', `${best.size} perp markets scored`);
  });
}

/**
 * Perp score 0..100 (ranking only):
 *   funding   0..40 = |funding_rate| (percent per interval) * 800, so 0.05% scores 40 (crowded one way)
 *   OI change 0..30 = |change since last tick| in % * 6 (0 on the first tick)
 *   basis     0..20 = |basis| in % * 20
 *   venue     10    = on a Solana venue
 */
export function perpScore(funding: number, oiChangePct: number | null, basis: number | null, solanaVenue: boolean): number {
  const f = clamp(Math.abs(funding) * 800, 0, 40);
  const o = oiChangePct === null ? 0 : clamp(Math.abs(oiChangePct) * 6, 0, 30);
  const b = basis === null ? 0 : clamp(Math.abs(basis) * 20, 0, 20);
  return round(f + o + b + (solanaVenue ? 10 : 0));
}

/** Tests only. */
export function resetPerpsState(): void {
  prevOi.clear();
}
