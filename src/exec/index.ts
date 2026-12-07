import { readFileSync } from 'node:fs';
import { Connection, Keypair, VersionedTransaction } from '@solana/web3.js';
import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';
import type { Candidate, Executor, Mode, Position } from '../types.js';
import { jupQuote, jupSwapTx, USDC_DECIMALS, USDC_MINT, usdToUnits, type JupQuote } from './jupiter.js';
import { perpPrices, tokenDecimals } from './prices.js';

/**
 * One Executor interface, two money modes behind it. This file is the money boundary:
 *  - paper: fills at the live Jupiter quote (spot/stock) or the CoinGecko /derivatives price (perps). Nothing is signed.
 *  - real: spot/stock only. Jupiter quote -> swap tx -> fee-payer check -> sign -> send -> confirm.
 * Callers never branch on mode; they get an Executor from createExecutor.
 */

/** Sends an already-signed transaction and resolves with the confirmed signature. Injected in tests. */
export type SendTx = (tx: VersionedTransaction, meta: { lastValidBlockHeight: number | null }) => Promise<string>;

export interface ExecDeps {
  /** CoinGecko lane for price/decimals reads ('cage' while entering, 'exits' while closing). */
  lane?: Lane;
  sendTx?: SendTx;
  /** Real mode signer; defaults to the keypair file in SOLANA_KEYPAIR_PATH. */
  keypair?: Keypair;
}

export function createExecutor(ctx: Ctx, mode: Mode, deps: ExecDeps = {}): Executor {
  const lane = deps.lane ?? 'cage';
  return mode === 'real' ? realExecutor(ctx, lane, deps) : paperExecutor(ctx, lane);
}

const unitsToNum = (u: string, dec: number) => Number(u) / 10 ** dec;
const tokenUnits = (qty: number, dec: number) => BigInt(Math.floor(qty * 10 ** dec));

async function perpFill(ctx: Ctx, market: string | null, lane: Lane): Promise<number> {
  if (!market) throw new Error('perp without market');
  const price = (await perpPrices(ctx, [market], lane)).get(market);
  if (!price) throw new Error(`no perp price for ${market}`);
  return price;
}

function paperExecutor(ctx: Ctx, lane: Lane): Executor {
  return {
    async buy(c: Candidate, sizeUsd: number) {
      if (c.kind === 'perp') {
        const price = await perpFill(ctx, c.perpMarket, lane);
        return { price, qty: sizeUsd / price, tx: null };
      }
      if (!c.mint) throw new Error('candidate without mint');
      const dec = await tokenDecimals(ctx, c.mint, lane);
      const q = await jupQuote(ctx.cfg, USDC_MINT, c.mint, usdToUnits(sizeUsd));
      const qty = unitsToNum(q.outAmount, dec);
      return { price: sizeUsd / qty, qty, tx: null };
    },
    async sell(p: Position) {
      if (p.kind === 'perp') return { price: await perpFill(ctx, p.perpMarket, lane), tx: null };
      if (!p.mint) throw new Error('position without mint');
      const dec = await tokenDecimals(ctx, p.mint, lane);
      const q = await jupQuote(ctx.cfg, p.mint, USDC_MINT, tokenUnits(p.qty, dec));
      return { price: unitsToNum(q.outAmount, USDC_DECIMALS) / p.qty, tx: null };
    },
  };
}

export function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(raw)) throw new Error('keypair file must be a JSON array of bytes');
  return Keypair.fromSecretKey(Uint8Array.from(raw as number[]));
}

/** Default sender: send raw, then confirm against the tx's blockhash. */
export function rpcSender(rpcUrl: string): SendTx {
  const conn = new Connection(rpcUrl, 'confirmed');
  return async (tx, meta) => {
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
    const blockhash = tx.message.recentBlockhash;
    const lastValidBlockHeight = meta.lastValidBlockHeight ?? (await conn.getLatestBlockhash('confirmed')).lastValidBlockHeight;
    const res = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
    if (res.value.err) throw new Error(`swap failed on-chain: ${JSON.stringify(res.value.err)}`);
    return sig;
  };
}

function realExecutor(ctx: Ctx, lane: Lane, deps: ExecDeps): Executor {
  let kp = deps.keypair;
  let send = deps.sendTx;
  const ready = () => {
    if (!ctx.cfg.REAL_TRADING) throw new Error('real executor used while REAL_TRADING is off');
    if (!kp) {
      if (!ctx.cfg.SOLANA_KEYPAIR_PATH) throw new Error('no SOLANA_KEYPAIR_PATH');
      kp = loadKeypair(ctx.cfg.SOLANA_KEYPAIR_PATH);
    }
    send ??= rpcSender(ctx.cfg.SOLANA_RPC_URL);
    return { kp, send };
  };

  /** Build, check, sign and send one swap for `quote`. Returns the signature. */
  const swap = async (quote: JupQuote): Promise<string> => {
    const { kp: signer, send: sender } = ready();
    const { swapTransaction, lastValidBlockHeight } = await jupSwapTx(ctx.cfg, quote, signer.publicKey.toBase58());
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, 'base64'));
    // The fee payer must be our key; refuse anything the swap API hands back that is not ours to sign.
    const payer = tx.message.staticAccountKeys[0];
    if (!payer || !payer.equals(signer.publicKey)) throw new Error('swap tx fee payer is not our key; refusing to sign');
    tx.sign([signer]);
    return sender(tx, { lastValidBlockHeight });
  };

  return {
    async buy(c: Candidate, sizeUsd: number) {
      if (c.kind === 'perp') throw new Error('perps are never real');
      if (!c.mint) throw new Error('candidate without mint');
      const dec = await tokenDecimals(ctx, c.mint, lane);
      const q = await jupQuote(ctx.cfg, USDC_MINT, c.mint, usdToUnits(sizeUsd));
      const tx = await swap(q);
      // Filled amount is taken from the quote (exact-in, slippage-bounded), not read back from the chain.
      const qty = unitsToNum(q.outAmount, dec);
      return { price: sizeUsd / qty, qty, tx };
    },
    async sell(p: Position) {
      if (p.kind === 'perp') throw new Error('perps are never real');
      if (!p.mint) throw new Error('position without mint');
      const dec = await tokenDecimals(ctx, p.mint, lane);
      const q = await jupQuote(ctx.cfg, p.mint, USDC_MINT, tokenUnits(p.qty, dec));
      const tx = await swap(q);
      return { price: unitsToNum(q.outAmount, USDC_DECIMALS) / p.qty, tx };
    },
  };
}
