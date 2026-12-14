import type { Ctx } from '../context.js';
import type { Candidate, Evidence } from '../types.js';
import { clamp, guardTick, indexIncluded, isRateLimit, num, QUOTE_MINTS, related, round, type JsonApiList, type JsonApiResource } from './util.js';
import { CoinGeckoError } from '../coingecko/client.js';
import { gtFloor } from '../cage/gt.js';

const NET = '/onchain/networks/solana';
/** A verified or rejected candidate is only re-queued for verification after this long. */
const REVERIFY_AFTER_MS = 60 * 60 * 1000;
/** Verify screens (fixed scout screens; the cage re-checks the rails separately). */
const MAX_TOP10_PCT = 60;
const VERIFY_BATCH = 5;
/** Consecutive non-404 failures after which a candidate is rejected instead of retried forever. */
const MAX_VERIFY_FAILURES = 3;
/**
 * Established Coins lane (megafilter, pro). Liquidity floor is cfg.LIQUID_TIER_USD, so everything it finds can
 * qualify for the liquid GT tier. No `checks` filter: GT is judged by the shared gtFloor at verify, not by CoinGecko.
 */
const ESTABLISHED_MIN_VOL_USD = 500_000;
/** Pool age floor in hours (megafilter `pool_created_hour_min` = minimum pool age). */
const ESTABLISHED_MIN_POOL_AGE_H = 24;
const ESTABLISHED_MAX_FDV_USD = 300_000_000;
/** Megafilter `tx_count_min`, over an explicit `tx_count_duration` of 24h. */
const ESTABLISHED_MIN_TX_24H = 2000;

// ---------------------------------------------------------------- discovery

interface Source {
  name: string;
  path: string;
  params: (ctx: Ctx) => Record<string, string | number>;
  proOnly: boolean;
  /** Drop pools whose reserve_in_usd is null or under cfg.MIN_LIQUIDITY_USD before they become candidates. */
  liquidityFloor?: boolean;
}

const SOURCES: Source[] = [
  { name: 'trending_5m', path: `${NET}/trending_pools`, params: () => ({ duration: '5m', include: 'base_token,quote_token' }), proOnly: false },
  {
    name: 'established',
    path: '/onchain/pools/megafilter',
    params: (ctx) => ({
      networks: 'solana',
      include: 'base_token,quote_token',
      sort: 'h24_tx_count_desc',
      reserve_in_usd_min: ctx.cfg.LIQUID_TIER_USD,
      h24_volume_usd_min: ESTABLISHED_MIN_VOL_USD,
      pool_created_hour_min: ESTABLISHED_MIN_POOL_AGE_H,
      fdv_usd_max: ESTABLISHED_MAX_FDV_USD,
      tx_count_min: ESTABLISHED_MIN_TX_24H,
      tx_count_duration: '24h',
    }),
    proOnly: true,
  },
  { name: 'new_pools', path: `${NET}/new_pools`, params: () => ({ include: 'base_token,quote_token' }), proOnly: false, liquidityFloor: true },
  { name: 'trending_1h', path: `${NET}/trending_pools`, params: () => ({ duration: '1h', include: 'base_token,quote_token' }), proOnly: false },
  {
    name: 'megafilter',
    path: '/onchain/pools/megafilter',
    // Minimums come from config, never hardcoded.
    params: (ctx) => ({
      networks: 'solana',
      include: 'base_token,quote_token',
      reserve_in_usd_min: ctx.cfg.MIN_LIQUIDITY_USD,
      h24_volume_usd_min: ctx.cfg.MIN_LIQUIDITY_USD,
      checks: 'good_gt_score',
      sort: 'h6_trending',
    }),
    proOnly: true,
  },
];

const rotation = new WeakMap<object, number>();

/**
 * Spot discovery: ONE source per tick, rotating
 *   pro:  trending 5m -> established -> new pools -> trending 1h -> megafilter
 *   demo: trending 5m -> new pools -> trending 1h
 * `established` sits second so the first poll after a restart lands one tick (about 1 minute) in.
 * Max calls per tick: 1.
 */
export async function spotDiscoveryTick(ctx: Ctx): Promise<void> {
  await guardTick(ctx, 'spot-discovery', async () => {
    const usable = SOURCES.filter((s) => !s.proOnly || ctx.cg.tier === 'pro');
    const n = rotation.get(ctx.store) ?? 0;
    rotation.set(ctx.store, n + 1);
    const src = usable[n % usable.length]!;
    const doc = await ctx.cg.get<JsonApiList>(src.path, src.params(ctx), 'discovery');
    const { found, underFloor, stocks } = poolsToCandidates(ctx, doc, src);
    let written = 0;
    for (const c of found) if (applyDiscovered(ctx, c)) written++;
    const extra = `${src.liquidityFloor ? `, ${underFloor} under floor` : ''}${stocks ? `, ${stocks} stock skipped` : ''}`;
    ctx.log('spot-discovery', `${src.name}: ${found.length} candidates, ${written} written${extra}`);
  });
}

/**
 * Convert a pools response into one candidate per mint (deepest pool wins).
 * Skips pools under the liquidity floor (sources with `liquidityFloor`) and mints the stock scout already owns.
 */
function poolsToCandidates(ctx: Ctx, doc: JsonApiList, src: Source): { found: Candidate[]; underFloor: number; stocks: number } {
  const inc = indexIncluded(doc);
  const best = new Map<string, Candidate>();
  const now = Date.now();
  let underFloor = 0;
  const stockMints = new Set<string>();
  for (const pool of doc.data ?? []) {
    const a = pool.attributes ?? {};
    const baseTok = related(pool, 'base_token', inc);
    const quoteTok = related(pool, 'quote_token', inc);
    const baseAddr: string | undefined = baseTok?.attributes?.address;
    const quoteAddr: string | undefined = quoteTok?.attributes?.address;
    if (!baseAddr || !quoteAddr) continue;
    // The candidate is the non-quote token; handle a pool listed quote/base inverted (e.g. SOL / BONK).
    let tok: JsonApiResource | null;
    let priceKey: string;
    if (!QUOTE_MINTS.has(baseAddr)) {
      tok = baseTok;
      priceKey = 'base_token_price_usd';
    } else if (!QUOTE_MINTS.has(quoteAddr)) {
      tok = quoteTok;
      priceKey = 'quote_token_price_usd';
    } else continue; // SOL/USDC style pair: nothing to propose
    const mint: string | undefined = tok?.attributes?.address;
    if (!mint || QUOTE_MINTS.has(mint)) continue;
    const liq = num(a.reserve_in_usd);
    if (src.liquidityFloor && (liq === null || liq < ctx.cfg.MIN_LIQUIDITY_USD)) {
      underFloor++;
      continue;
    }
    // Tokenized stocks belong to the stock scout.
    if (stockMints.has(mint) || ctx.store.getCandidate(`stock:${mint}`)) {
      stockMints.add(mint);
      continue;
    }
    const poolAddr: string = a.address ?? pool.id.replace(/^solana_/, '');
    const vol = num(a.volume_usd?.h24);
    const price = num(a[priceKey]);
    const buys1h = num(a.transactions?.h1?.buys);
    const sells1h = num(a.transactions?.h1?.sells);
    const chg1h = num(a.price_change_percentage?.h1);
    const buys24h = num(a.transactions?.h24?.buys);
    const sells24h = num(a.transactions?.h24?.sells);
    const createdAt = typeof a.pool_created_at === 'string' && a.pool_created_at ? a.pool_created_at : null;
    const prev = best.get(mint);
    if (prev && (prev.liquidityUsd ?? 0) >= (liq ?? 0)) continue;

    const ev: Evidence[] = [
      { endpoint: src.path, field: 'reserve_in_usd', value: liq },
      { endpoint: src.path, field: 'volume_usd.h24', value: vol },
      { endpoint: src.path, field: priceKey, value: price },
      { endpoint: src.path, field: 'transactions.h1.buys', value: buys1h },
      { endpoint: src.path, field: 'transactions.h1.sells', value: sells1h },
      { endpoint: src.path, field: 'price_change_percentage.h1', value: chg1h },
    ];
    if (buys24h !== null && sells24h !== null) ev.push({ endpoint: src.path, field: 'transactions.h24', value: buys24h + sells24h });
    if (createdAt) ev.push({ endpoint: src.path, field: 'pool_created_at', value: createdAt });
    best.set(mint, {
      id: `spot:${mint}`,
      kind: 'spot',
      symbol: String(tok?.attributes?.symbol ?? '?'),
      name: String(tok?.attributes?.name ?? tok?.attributes?.symbol ?? mint),
      mint,
      pool: poolAddr,
      perpMarket: null,
      priceUsd: price,
      liquidityUsd: liq,
      volume24hUsd: vol,
      status: 'new',
      rejectReason: null,
      score: discoveryScore(ctx, liq, vol, buys1h, sells1h, chg1h),
      evidence: ev,
      source: 'spot-discovery',
      firstSeenAt: now,
      updatedAt: now,
    });
  }
  return { found: [...best.values()], underFloor, stocks: stockMints.size };
}

/**
 * Discovery score 0..100 (ranking only, decides which candidates get verified first):
 *   liquidity  0..25  = 10*log10(liq / MIN_LIQUIDITY_USD) + 5   (5 at the floor, 25 at 100x the floor)
 *   turnover   0..25  = 10 * volume24h / liquidity
 *   buy flow   0..25  = 25 * buys / (buys + sells), last hour
 *   momentum   0..25  = 1h price change in %, floored at 0 (a falling coin earns nothing)
 */
export function discoveryScore(ctx: Ctx, liq: number | null, vol: number | null, buys: number | null, sells: number | null, chg1h: number | null): number {
  const floor = Math.max(ctx.cfg.MIN_LIQUIDITY_USD, 1);
  const liqPts = liq && liq > 0 ? clamp(10 * Math.log10(liq / floor) + 5, 0, 25) : 0;
  const turnPts = liq && liq > 0 && vol ? clamp((10 * vol) / liq, 0, 25) : 0;
  const tx = (buys ?? 0) + (sells ?? 0);
  const flowPts = tx > 0 ? (25 * (buys ?? 0)) / tx : 0;
  const momPts = chg1h && chg1h > 0 ? clamp(chg1h, 0, 25) : 0;
  return round(liqPts + turnPts + flowPts + momPts);
}

/** Write a discovered candidate unless a fresh verified/rejected verdict already exists. */
function applyDiscovered(ctx: Ctx, c: Candidate): boolean {
  const prev = ctx.store.getCandidate(c.id);
  if (!prev) {
    ctx.store.upsertCandidate(c);
    ctx.store.event('spot-discovery', 'candidate_found', { id: c.id, symbol: c.symbol, mint: c.mint, liquidityUsd: c.liquidityUsd, score: c.score });
    return true;
  }
  if (prev.status !== 'new' && Date.now() - prev.updatedAt < REVERIFY_AFTER_MS) return false;
  // Same coin seen again: fresh numbers, back to 'new' (re-verify), history kept.
  ctx.store.upsertCandidate({ ...c, firstSeenAt: prev.firstSeenAt });
  if (prev.status !== 'new') ctx.store.event('spot-discovery', 'requeued', { id: c.id, was: prev.status });
  return true;
}

// ------------------------------------------------------------------- verify

const failures = new Map<string, number>();

/** GeckoTerminal reports an authority as the string "no" when revoked; anything else is not proven revoked. */
function authorityState(v: unknown): 'revoked' | 'active' | 'unknown' {
  if (v === 'no' || v === false) return 'revoked';
  if (v == null || v === 'unknown' || v === '') return 'unknown';
  return 'active'; // "yes", an address, true
}

/**
 * Spot verify: up to 5 'new' spot candidates (highest score first) per tick.
 * Max calls per tick: demo 5 (info each); pro 20 (info + top_holders + top_traders + pool trades each).
 * Candidates rejected on the info response skip the pro calls.
 */
export async function spotVerifyTick(ctx: Ctx): Promise<void> {
  await guardTick(ctx, 'spot-verify', async () => {
    const batch = ctx.store.listCandidates({ kind: 'spot', status: 'new', limit: VERIFY_BATCH });
    for (const c of batch) {
      try {
        await verifyOne(ctx, c);
      } catch (err) {
        if (isRateLimit(err)) throw err; // guardTick ends the tick; the rest stay 'new'
        const notFound = err instanceof CoinGeckoError && err.status === 404;
        const n = (failures.get(c.id) ?? 0) + 1;
        failures.set(c.id, n);
        const message = err instanceof Error ? err.message : String(err);
        ctx.log('spot-verify', `${c.id}: ${message}`);
        if (notFound || n >= MAX_VERIFY_FAILURES) {
          failures.delete(c.id);
          reject(ctx, c, notFound ? 'no_token_info' : 'verify_error', message.slice(0, 160), c.evidence);
        }
      }
    }
  });
}

async function verifyOne(ctx: Ctx, c: Candidate): Promise<void> {
  const mint = c.mint!;
  const infoPath = `${NET}/tokens/${mint}/info`;
  const info = await ctx.cg.get<{ data?: JsonApiResource }>(infoPath, {}, 'verify');
  const a = info.data?.attributes ?? {};
  const gt = num(a.gt_score);
  const top10 = num(a.holders?.distribution_percentage?.top_10);
  const holderCount = num(a.holders?.count);
  const ev: Evidence[] = [
    { endpoint: infoPath, field: 'gt_score', value: gt },
    { endpoint: infoPath, field: 'mint_authority', value: a.mint_authority ?? null },
    { endpoint: infoPath, field: 'freeze_authority', value: a.freeze_authority ?? null },
    { endpoint: infoPath, field: 'holders.distribution_percentage.top_10', value: top10 },
    { endpoint: infoPath, field: 'holders.count', value: holderCount },
    { endpoint: infoPath, field: 'is_honeypot', value: typeof a.is_honeypot === 'boolean' || typeof a.is_honeypot === 'string' ? a.is_honeypot : null },
    { endpoint: c.evidence[0]?.endpoint ?? 'discovery', field: 'reserve_in_usd', value: c.liquidityUsd },
  ];

  const why = screen(ctx, c, a);
  if (why) return reject(ctx, c, why.code, why.detail, [...c.evidence, ...ev]);

  // Pro-only depth: who holds it, who is winning in it, and what the last 300 trades look like.
  let profitable: number | null = null;
  let trackedTraders: number | null = null;
  let top1Pct: number | null = null;
  let buyUsd: number | null = null;
  let sellUsd: number | null = null;
  if (ctx.cg.tier === 'pro') {
    const holdersPath = `${NET}/tokens/${mint}/top_holders`;
    const th = await ctx.cg.get<{ data?: { attributes?: { holders?: { percentage?: string }[] } } }>(holdersPath, {}, 'verify');
    top1Pct = num(th.data?.attributes?.holders?.[0]?.percentage);
    ev.push({ endpoint: holdersPath, field: 'holders[0].percentage', value: top1Pct });

    const tradersPath = `${NET}/tokens/${mint}/top_traders`;
    const tt = await ctx.cg.get<{ data?: { attributes?: { traders?: { realized_pnl_usd?: string }[] } } }>(tradersPath, { traders: 'max' }, 'verify');
    const traders = tt.data?.attributes?.traders ?? [];
    trackedTraders = traders.length;
    profitable = traders.filter((t) => (num(t.realized_pnl_usd) ?? 0) > 0).length;
    ev.push({ endpoint: tradersPath, field: 'traders_with_positive_realized_pnl', value: profitable });
    ev.push({ endpoint: tradersPath, field: 'traders_returned', value: trackedTraders });

    if (c.pool) {
      const tradesPath = `${NET}/pools/${c.pool}/trades`;
      const tr = await ctx.cg.get<{ data?: { attributes?: { kind?: string; volume_in_usd?: string } }[] }>(tradesPath, {}, 'verify');
      let buys = 0;
      let sells = 0;
      buyUsd = 0;
      sellUsd = 0;
      for (const t of tr.data ?? []) {
        const usd = num(t.attributes?.volume_in_usd) ?? 0;
        if (t.attributes?.kind === 'buy') (buys++, (buyUsd += usd));
        else if (t.attributes?.kind === 'sell') (sells++, (sellUsd += usd));
      }
      ev.push(
        { endpoint: tradesPath, field: 'recent_trades.buy_count', value: buys },
        { endpoint: tradesPath, field: 'recent_trades.sell_count', value: sells },
        { endpoint: tradesPath, field: 'recent_trades.buy_usd', value: round(buyUsd) },
        { endpoint: tradesPath, field: 'recent_trades.sell_usd', value: round(sellUsd) },
      );
    }
  }

  const score = verifiedScore(ctx, { gt: gt!, top10: top10!, liq: c.liquidityUsd ?? 0, profitable, buyUsd, sellUsd });
  failures.delete(c.id);
  ctx.store.upsertCandidate({
    ...c,
    status: 'verified',
    rejectReason: null,
    score,
    evidence: [...c.evidence, ...ev],
    source: 'spot-verify',
    updatedAt: Date.now(),
  });
  ctx.store.event('spot-verify', 'verified', { id: c.id, symbol: c.symbol, mint, score, gtScore: gt, top10, profitable });
  ctx.log('spot-verify', `verified ${c.symbol} ${mint} score=${score}`);
}

/** The scout screens. First failing screen wins. Returns null when the coin passes. */
function screen(ctx: Ctx, c: Candidate, a: Record<string, any>): { code: string; detail: string } | null {
  const mintA = authorityState(a.mint_authority);
  if (mintA === 'active') return { code: 'mint_authority_active', detail: `mint_authority=${String(a.mint_authority)}` };
  const freezeA = authorityState(a.freeze_authority);
  if (freezeA === 'active') return { code: 'freeze_authority_active', detail: `freeze_authority=${String(a.freeze_authority)}` };
  // Not proven revoked (null / "unknown") is treated like active: we only pass what we can show.
  if (mintA === 'unknown') return { code: 'mint_authority_unknown', detail: 'mint_authority not reported' };
  if (freezeA === 'unknown') return { code: 'freeze_authority_unknown', detail: 'freeze_authority not reported' };
  if (a.is_honeypot === true) return { code: 'honeypot', detail: 'is_honeypot=true' };
  const gt = num(a.gt_score);
  const { floor, tier } = gtFloor(ctx.cfg, c);
  if (gt === null || gt < floor) return { code: 'gt_score_low', detail: `gt_score=${gt} < ${floor} (${tier} tier)` };
  const top10 = num(a.holders?.distribution_percentage?.top_10);
  if (top10 === null) return { code: 'holders_unknown', detail: 'top-10 holder share not reported' };
  if (top10 > MAX_TOP10_PCT) return { code: 'top10_concentrated', detail: `top_10=${top10}% > ${MAX_TOP10_PCT}%` };
  if ((c.liquidityUsd ?? 0) < ctx.cfg.MIN_LIQUIDITY_USD) {
    return { code: 'low_liquidity', detail: `liquidity=${c.liquidityUsd} < ${ctx.cfg.MIN_LIQUIDITY_USD}` };
  }
  return null;
}

/**
 * Verified score 0..100 (ranking only; the trader decides, the cage gates):
 *   GT score         0..35 = 0.35 * gt_score
 *   liquidity        0..15 = 10*log10(liq / MIN_LIQUIDITY_USD) + 5, clamped
 *   holder spread    0..15 = 15 * (MAX_TOP10 - top10) / MAX_TOP10
 *   buy pressure     0..15 = 15 * buyUsd / (buyUsd + sellUsd) over the last 300 trades (pro; 0 on demo)
 *   profitable wallets 0..20 = 2 per top-trader wallet with positive realized PnL (pro; 0 on demo)
 */
export function verifiedScore(
  ctx: Ctx,
  x: { gt: number; top10: number; liq: number; profitable: number | null; buyUsd: number | null; sellUsd: number | null },
): number {
  const floor = Math.max(ctx.cfg.MIN_LIQUIDITY_USD, 1);
  const gtPts = 0.35 * clamp(x.gt, 0, 100);
  const liqPts = x.liq > 0 ? clamp(10 * Math.log10(x.liq / floor) + 5, 0, 15) : 0;
  const spreadPts = (15 * clamp(MAX_TOP10_PCT - x.top10, 0, MAX_TOP10_PCT)) / MAX_TOP10_PCT;
  const flow = (x.buyUsd ?? 0) + (x.sellUsd ?? 0);
  const flowPts = flow > 0 ? (15 * (x.buyUsd ?? 0)) / flow : 0;
  const walletPts = clamp(2 * (x.profitable ?? 0), 0, 20);
  return round(clamp(gtPts + liqPts + spreadPts + flowPts + walletPts, 0, 100));
}

function reject(ctx: Ctx, c: Candidate, code: string, detail: string, evidence: Evidence[]): void {
  ctx.store.upsertCandidate({ ...c, status: 'rejected', rejectReason: `${code}: ${detail}`, evidence, source: 'spot-verify', updatedAt: Date.now() });
  ctx.store.event('spot-verify', 'rejected', { id: c.id, symbol: c.symbol, mint: c.mint, code, detail });
  ctx.log('spot-verify', `rejected ${c.symbol} ${c.mint}: ${code}`);
}
