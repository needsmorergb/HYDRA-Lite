import { readFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey, VersionedTransaction } from '@solana/web3.js';
import type { Ctx } from '../context.js';
import type { Lane } from '../coingecko/client.js';
import type { Config } from '../config.js';
import type { AssetKind, Candidate, Executor, Mode, Position } from '../types.js';
import { jupQuote, jupSwapTx, USDC_DECIMALS, USDC_MINT, usdToUnits, type JupQuote } from './jupiter.js';
import { perpPrices, tokenDecimals } from './prices.js';

/**
 * One Executor interface, two money modes behind it. This file is the money boundary:
 *  - paper: fills at the live Jupiter quote (spot/stock) or the CoinGecko /derivatives price (perps). Nothing is signed.
 *    Each paper close is charged the execution cost the quote leaves out (`executionCost`), so paper P&L is net.
 *  - real: spot/stock only. Jupiter quote -> swap tx -> fee-payer check -> sign -> send -> confirm.
 * Callers never branch on mode; they get an Executor from createExecutor.
 */

/** Sends an already-signed transaction and resolves with the confirmed signature. Injected in tests. */
export type SendTx = (tx: VersionedTransaction, meta: { lastValidBlockHeight: number | null }) => Promise<string>;

/** Raw (smallest-unit) balance the owner holds of a mint, summed over Token and Token-2022 accounts. */
export type GetTokenBalance = (owner: PublicKey, mint: string) => Promise<bigint>;

/** Programs a swap transaction may invoke at the top level. Anything else is refused before signing. */
export const ALLOWED_PROGRAMS: ReadonlySet<string> = new Set([
  'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4', // Jupiter v6 aggregator
  'ComputeBudget111111111111111111111111111111',
  '11111111111111111111111111111111', // System
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token Account
]);

const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];

/** Throws unless every top-level instruction targets an allowed program. (Program ids are never in lookup tables.) */
export function assertAllowedPrograms(tx: VersionedTransaction): void {
  const keys = tx.message.staticAccountKeys;
  for (const ix of tx.message.compiledInstructions) {
    const id = keys[ix.programIdIndex]?.toBase58();
    if (!id || !ALLOWED_PROGRAMS.has(id)) throw new Error(`swap tx calls a program outside the allowlist (${id ?? 'unknown'}); refusing to sign`);
  }
}

export function rpcTokenBalance(rpcUrl: string): GetTokenBalance {
  const conn = new Connection(rpcUrl, 'confirmed');
  return async (owner, mint) => {
    const mintKey = new PublicKey(mint);
    let total = 0n;
    for (const id of TOKEN_PROGRAMS) {
      const res = await conn.getParsedTokenAccountsByOwner(owner, { mint: mintKey, programId: new PublicKey(id) }, 'confirmed');
      for (const a of res.value) {
        const amt = (a.account.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } }).parsed?.info?.tokenAmount?.amount;
        if (amt && /^\d+$/.test(amt)) total += BigInt(amt);
      }
    }
    return total;
  };
}

export interface ExecDeps {
  /** Real mode on-chain balance reader; defaults to RPC. */
  getBalance?: GetTokenBalance;
  /** CoinGecko lane for price/decimals reads ('cage' while entering, 'exits' while closing). */
  lane?: Lane;
  sendTx?: SendTx;
  /** Real mode signer; defaults to the keypair file in SOLANA_KEYPAIR_PATH. */
  keypair?: Keypair;
}

export type CostCfg = Pick<
  Config,
  'PAPER_COST_FALLBACK_SPOT_BPS' | 'PAPER_COST_FALLBACK_STOCK_BPS' | 'PAPER_SLIPPAGE_BUFFER_BPS' | 'PAPER_TX_FEE_USD'
>;

type CostPos = Pick<Position, 'mode' | 'kind' | 'sizeUsd' | 'costBps'>;

/**
 * Whether both paper fills of a position were live Jupiter quotes. Spot and stock paper fills are always priced at the
 * quote (paperExecutor below), and the cage stores the round trip it measured (`costBps`) only when it got one. A quoted
 * fill already carries the pool fee and the price impact in the gross P&L, so charging them again would double count.
 */
export function quotedFills(p: Pick<Position, 'kind' | 'costBps'>): boolean {
  return p.kind !== 'perp' && p.costBps != null && Number.isFinite(p.costBps);
}

/**
 * The paper execution cost of a round trip, in USD and in bps of size.
 *  - quoted (spot/stock with a Jupiter round trip): only the friction the quote leaves out, a slippage buffer
 *    (PAPER_SLIPPAGE_BUFFER_BPS of size) plus two transaction fees (PAPER_TX_FEE_USD each, buy and sell).
 *  - not quoted (perps, or no quote at entry): the full fallback, 1.0% spot/perp, 0.3% stock.
 * A real fill already paid its own, so real positions cost 0 here.
 */
export function executionCost(cfg: CostCfg, p: CostPos): { usd: number; bps: number; quoted: boolean } {
  const quoted = quotedFills(p);
  if (p.mode !== 'paper' || !(p.sizeUsd > 0)) return { usd: 0, bps: 0, quoted };
  const usd = quoted
    ? (p.sizeUsd * cfg.PAPER_SLIPPAGE_BUFFER_BPS) / 10_000 + 2 * cfg.PAPER_TX_FEE_USD
    : (p.sizeUsd * (p.kind === 'stock' ? cfg.PAPER_COST_FALLBACK_STOCK_BPS : cfg.PAPER_COST_FALLBACK_SPOT_BPS)) / 10_000;
  return { usd, bps: (usd / p.sizeUsd) * 10_000, quoted };
}

/** The execution cost a close charges (USD). */
export function closeCostUsd(cfg: CostCfg, p: CostPos): number {
  return executionCost(cfg, p).usd;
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
    assertAllowedPrograms(tx);
    tx.sign([signer]);
    return sender(tx, { lastValidBlockHeight });
  };

  const balance = (mint: string): Promise<bigint> => {
    const { kp: signer } = ready();
    return (deps.getBalance ??= rpcTokenBalance(ctx.cfg.SOLANA_RPC_URL))(signer.publicKey, mint);
  };

  return {
    async buy(c: Candidate, sizeUsd: number) {
      if (c.kind === 'perp') throw new Error('perps are never real');
      if (!c.mint) throw new Error('candidate without mint');
      const dec = await tokenDecimals(ctx, c.mint, lane);
      const q = await jupQuote(ctx.cfg, USDC_MINT, c.mint, usdToUnits(sizeUsd));
      const before = await balance(c.mint);
      const tx = await swap(q);
      // The filled amount is the wallet's actual balance change; the quote is only a fallback when the read fails or shows no change.
      let received = BigInt(q.outAmount);
      let source = 'quote_fallback';
      try {
        const delta = (await balance(c.mint)) - before;
        if (delta > 0n) (received = delta), (source = 'onchain_balance_delta');
      } catch {
        /* keep the fallback; the event says so */
      }
      ctx.store.event('exec', 'real_buy_fill', { mint: c.mint, tx, quoted: q.outAmount, received: received.toString(), source });
      const qty = Number(received) / 10 ** dec;
      return { price: sizeUsd / qty, qty, tx };
    },
    async sell(p: Position) {
      if (p.kind === 'perp') throw new Error('perps are never real');
      if (!p.mint) throw new Error('position without mint');
      const dec = await tokenDecimals(ctx, p.mint, lane);
      // Never try to sell more than the wallet holds, so slippage on the way in cannot strand a position.
      const held = await balance(p.mint);
      const want = tokenUnits(p.qty, dec);
      const amount = held < want ? held : want;
      if (amount <= 0n) throw new Error(`wallet holds none of ${p.mint}`);
      const q = await jupQuote(ctx.cfg, p.mint, USDC_MINT, amount);
      const tx = await swap(q);
      ctx.store.event('exec', 'real_sell_fill', { mint: p.mint, tx, positionQty: p.qty, onchainBalance: held.toString(), sold: amount.toString(), clamped: held < want });
      return { price: unitsToNum(q.outAmount, USDC_DECIMALS) / (Number(amount) / 10 ** dec), tx };
    },
  };
}
