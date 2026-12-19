import { Keypair, PublicKey, SystemProgram, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { vi } from 'vitest';
import { loadConfig, type Config } from '../../src/config.js';
import { CoinGecko } from '../../src/coingecko/client.js';
import type { Ctx } from '../../src/context.js';
import { Store } from '../../src/db.js';
import { clearDecimalsCache } from '../../src/exec/prices.js';
import { resetDerivativesCache } from '../../src/scouts/derivatives.js';
import { candleEvidence, ohlcvPath, summarize, type Candle } from '../../src/scouts/candles.js';
import type { Candidate, Position } from '../../src/types.js';

export const MINT = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/** Mutable market the fake network reads from. */
export interface Market {
  /** Reference price CoinGecko reports for MINT. */
  cgPrice: number | null;
  /** Pool reserve in USD CoinGecko reports for MINT when asked (`include_total_reserve_in_usd`). */
  cgReserveUsd: number | null;
  /** Price Jupiter quotes execute at (USD per token). */
  jupPrice: number;
  /** Fraction lost on the sell leg (liquidity impact). */
  sellLoss: number;
  buyRoute: boolean;
  sellRoute: boolean;
  decimals: number;
  perpPrice: number | null;
  llmContent: string | null;
  llmCalls: number;
  /** The last request body sent to the LLM (to inspect the prompt). */
  llmBody: string | null;
  swapTx: string | null;
  /** Pool OHLCV response body CoinGecko returns; null answers 404. */
  ohlcv: unknown;
  /** Token /info attributes CoinGecko returns (a clean, safe token by default); null answers 404. */
  tokenInfo: Record<string, unknown> | null;
}

/** A safe token's /info: authorities revoked, GT 80, 5,000 holders, top-10 at 20%. */
export const CLEAN_TOKEN_INFO = { gt_score: 80, mint_authority: 'no', freeze_authority: 'no', is_honeypot: 'no', holders: { count: 5000, distribution_percentage: { top_10: 20 } } };

export function newMarket(): Market {
  return { cgPrice: 1, cgReserveUsd: 100_000, jupPrice: 1, sellLoss: 0, buyRoute: true, sellRoute: true, decimals: 6, perpPrice: 100, llmContent: null, llmCalls: 0, llmBody: null, swapTx: null, ohlcv: null, tokenInfo: { ...CLEAN_TOKEN_INFO } };
}

export function makeFetch(m: Market): typeof fetch {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return (async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname;
    if (url.host.includes('coingecko.com')) {
      if (path.includes('/onchain/simple/networks/solana/token_price/')) {
        const reserve = url.searchParams.get('include_total_reserve_in_usd') === 'true' && m.cgReserveUsd !== null ? { total_reserve_in_usd: { [MINT]: String(m.cgReserveUsd) } } : {};
        return json({ data: { attributes: { token_prices: m.cgPrice === null ? {} : { [MINT]: String(m.cgPrice) }, ...reserve } } });
      }
      if (/\/onchain\/networks\/solana\/pools\/[^/]+\/ohlcv\//.test(path)) return m.ohlcv === null ? json({}, 404) : json(m.ohlcv);
      if (/\/onchain\/networks\/solana\/tokens\/[^/]+\/info$/.test(path)) return m.tokenInfo === null ? json({}, 404) : json({ data: { attributes: m.tokenInfo } });
      if (path.includes('/onchain/networks/solana/tokens/')) return json({ data: { attributes: { decimals: m.decimals } } });
      if (path.endsWith('/derivatives')) {
        return json(m.perpPrice === null ? [] : [{ market: 'Drift Protocol', symbol: 'SOL-PERP', exchange_id: 'drift_protocol', price: String(m.perpPrice) }]);
      }
      return json({}, 404);
    }
    if (url.host === 'lite-api.jup.ag') {
      if (path.endsWith('/quote')) {
        const inMint = url.searchParams.get('inputMint');
        const amount = Number(url.searchParams.get('amount'));
        if (inMint === USDC) {
          if (!m.buyRoute) return json({ error: 'no route' }, 400);
          const tokens = amount / 1e6 / m.jupPrice;
          return json({ inputMint: inMint, outputMint: MINT, inAmount: String(amount), outAmount: String(Math.floor(tokens * 10 ** m.decimals)) });
        }
        if (!m.sellRoute) return json({ error: 'no route' }, 400);
        const usd = (amount / 10 ** m.decimals) * m.jupPrice * (1 - m.sellLoss);
        return json({ inputMint: inMint, outputMint: USDC, inAmount: String(amount), outAmount: String(Math.floor(usd * 1e6)) });
      }
      if (path.endsWith('/swap')) return json({ swapTransaction: m.swapTx, lastValidBlockHeight: 123 });
    }
    if (path.endsWith('/chat/completions')) {
      m.llmCalls++;
      m.llmBody = typeof init?.body === 'string' ? init.body : null;
      return json({ choices: [{ message: { content: m.llmContent ?? '' } }] });
    }
    return json({ error: `unrouted ${url.href}` }, 404);
  }) as typeof fetch;
}

/** Test config: every default, fake keys, plus overrides. */
export function makeCfg(over: Record<string, string> = {}): Config {
  return loadConfig({
    COINGECKO_API_KEY: 'test',
    LLM_API_KEY: 'test',
    LLM_BASE_URL: 'https://llm.test/v1',
    ...over,
  });
}

export function setup(over: Record<string, string> = {}) {
  clearDecimalsCache();
  resetDerivativesCache();
  const market = newMarket();
  const f = makeFetch(market);
  vi.stubGlobal('fetch', f);
  const store = new Store(':memory:');
  const cfg = makeCfg(over);
  const ctx: Ctx = { cfg, store, cg: new CoinGecko(cfg, store, f), log: () => {} };
  return { ctx, store, market, cfg };
}

/**
 * 5m candles from a list of closes, ending a minute before `now`. Each candle opens at the previous close; wicks are
 * `wick` (fraction) beyond the body unless `shape` says otherwise. Volume is `vol` per candle.
 */
export function candlesFrom(
  closes: number[],
  now = Date.now(),
  shape: (i: number, k: Candle) => Partial<Candle> = () => ({}),
  { wick = 0.006, vol = 1000, open = closes[0]! * 0.99 } = {},
): Candle[] {
  const end = now - 60_000;
  return closes.map((c, i) => {
    const o = i === 0 ? open : closes[i - 1]!;
    const k: Candle = { t: end - (closes.length - 1 - i) * 300_000, o, h: Math.max(o, c) * (1 + wick), l: Math.min(o, c) * (1 - wick), c, v: vol };
    return { ...k, ...shape(i, k) };
  });
}

/** A healthy, tradeable uptrend: higher highs with real red pullback candles, steady volume, small wicks. */
export const HEALTHY_CLOSES = [
  1.0, 1.02, 1.01, 1.04, 1.06, 1.04, 1.07, 1.09, 1.08, 1.11, 1.13, 1.1, 1.12, 1.15, 1.17, 1.14, 1.16, 1.19, 1.21, 1.18, 1.17, 1.19, 1.2, 1.22,
];

/** Candle evidence rows as the trader's candle check writes them. */
export function chartRows(candles: Candle[], now = Date.now(), fetchedAt = now) {
  return candleEvidence(ohlcvPath('POOL'), summarize(candles, now), fetchedAt);
}

export function cand(over: Partial<Candidate> = {}): Candidate {
  const now = Date.now();
  return {
    id: `spot:${MINT}`, kind: 'spot', symbol: 'WSOL', name: 'Wrapped SOL', mint: MINT, pool: null, perpMarket: null,
    priceUsd: 1, liquidityUsd: 100_000, volume24hUsd: 500_000, status: 'verified', rejectReason: null, score: 80,
    evidence: [{ endpoint: '/onchain/networks/solana/tokens/{addr}/info', field: 'gt_score', value: 80 }, ...txRows(60, 30), ...chartRows(candlesFrom(HEALTHY_CLOSES, now), now)],
    source: 'spot-verify', firstSeenAt: now, updatedAt: now, ...over,
  };
}

/** h1 transaction evidence rows as spot discovery writes them (null writes the row with a null value). */
export function txRows(buys: number | null, sells: number | null) {
  const endpoint = '/onchain/networks/solana/pools/{addr}';
  return [
    { endpoint, field: 'transactions.h1.buys', value: buys },
    { endpoint, field: 'transactions.h1.sells', value: sells },
  ];
}

/**
 * A verified, established spot coin shaped like GIGA: $934k liquidity, $500k 24h volume, 70 + 35 h1 txns, healthy chart.
 * `gt` is its GT score; `buys`/`sells` override the h1 txns.
 */
export function liquidCand(gt: number, over: Partial<Candidate> = {}, { buys = 70, sells = 35 } = {}): Candidate {
  const now = Date.now();
  return cand({
    liquidityUsd: 934_000, volume24hUsd: 500_000,
    evidence: [...txRows(buys, sells), { endpoint: '/onchain/networks/solana/tokens/{addr}/info', field: 'gt_score', value: gt }, ...chartRows(candlesFrom(HEALTHY_CLOSES, now), now)],
    ...over,
  });
}

export function perpCand(over: Partial<Candidate> = {}): Candidate {
  return cand({ id: 'perp:SOL-PERP', kind: 'perp', symbol: 'SOL-PERP', name: 'SOL perp', mint: null, perpMarket: 'SOL-PERP@drift_protocol', priceUsd: 100, liquidityUsd: null, source: 'perps', evidence: [], ...over });
}

export function pos(over: Partial<Position> = {}): Position {
  return {
    id: `p-${Math.random().toString(36).slice(2)}`, candidateId: `spot:${MINT}`, kind: 'spot', symbol: 'WSOL', mint: MINT, perpMarket: null,
    side: 'long', mode: 'paper', sizeUsd: 50, qty: 50, entryPrice: 1, status: 'open', exitPrice: null, exitReason: null, pnlUsd: null,
    entryTx: null, exitTx: null, openedAt: Date.now(), closedAt: null, ...over,
  };
}

/** A real, signed-able swap tx paying from `payer`, base64. */
export function fakeSwapTx(payer: PublicKey, programId?: PublicKey): string {
  const other = Keypair.generate().publicKey;
  const ix = programId
    ? new TransactionInstruction({ programId, keys: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Buffer.from([1]) })
    : SystemProgram.transfer({ fromPubkey: payer, toPubkey: other, lamports: 1 });
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: '11111111111111111111111111111111',
    instructions: [ix],
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
}
