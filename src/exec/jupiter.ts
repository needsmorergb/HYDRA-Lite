import type { Config } from '../config.js';

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDC_DECIMALS = 6;

export interface JupQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  priceImpactPct?: string;
  [k: string]: unknown;
}

type JupCfg = Pick<Config, 'JUPITER_API_URL' | 'MAX_SLIPPAGE_BPS'>;

const base = (cfg: JupCfg) => cfg.JUPITER_API_URL.replace(/\/+$/, '');

/** ExactIn quote. `amount` is in the input token's smallest unit. Throws on no route / HTTP error. */
export async function jupQuote(cfg: JupCfg, inputMint: string, outputMint: string, amount: bigint): Promise<JupQuote> {
  const url = new URL(`${base(cfg)}/quote`);
  url.searchParams.set('inputMint', inputMint);
  url.searchParams.set('outputMint', outputMint);
  url.searchParams.set('amount', amount.toString());
  url.searchParams.set('slippageBps', String(cfg.MAX_SLIPPAGE_BPS));
  const res = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`jupiter quote ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
  const q = (await res.json()) as JupQuote;
  if (!q || typeof q.outAmount !== 'string' || !/^\d+$/.test(q.outAmount) || BigInt(q.outAmount) <= 0n) {
    throw new Error('jupiter quote: no usable outAmount');
  }
  return q;
}

/** Ask Jupiter to build the swap transaction for a quote. Returns the base64 VersionedTransaction. */
export async function jupSwapTx(
  cfg: JupCfg,
  quote: JupQuote,
  userPublicKey: string,
): Promise<{ swapTransaction: string; lastValidBlockHeight: number | null }> {
  const res = await fetch(`${base(cfg)}/swap`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: { priorityLevelWithMaxLamports: { priorityLevel: 'high', maxLamports: 200_000 } },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`jupiter swap ${res.status}: ${(await res.text().catch(() => '')).slice(0, 160)}`);
  const j = (await res.json()) as { swapTransaction?: string; lastValidBlockHeight?: number };
  if (!j.swapTransaction) throw new Error('jupiter swap: no transaction');
  return { swapTransaction: j.swapTransaction, lastValidBlockHeight: j.lastValidBlockHeight ?? null };
}

/** USD (6-dec USDC) amount to smallest units. */
export const usdToUnits = (usd: number): bigint => BigInt(Math.round(usd * 10 ** USDC_DECIMALS));
