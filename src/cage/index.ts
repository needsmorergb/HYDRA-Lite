import { openExposure, paperCash, realizedToday, realSpentToday } from '../account.js';
import type { Ctx } from '../context.js';
import { jupQuote, USDC_DECIMALS, USDC_MINT, usdToUnits } from '../exec/jupiter.js';
import { perpPrices, tokenDecimals, tokenPrices } from '../exec/prices.js';
import { selectivityCheck } from '../learning/gate.js';
import { chartCheck } from './chart.js';
import { gtFloor } from './gt.js';
import type { Candidate, CageVerdict, Mode, Proposal } from '../types.js';

/**
 * The risk cage. Deterministic: the LLM proposes, this code decides. Every refusal has a stable code.
 *
 * Entry codes: kill_switch, daily_loss, bad_size, not_verified, stale_candidate, side_not_allowed, already_open,
 * max_positions, low_liquidity, low_gt_score, chart_unseen, chart_farm, chart_dump, chart_bleed, chart_distribution, perp_not_real, real_daily_cap, no_cash, cooldown, learned_block, no_mint,
 * no_reference_price, no_buy_route, price_gap, no_sell_route, sell_impact, no_perp_price. Allowed: ok.
 * low_gt_score uses the shared gtFloor (gt.ts): MIN_GT_SCORE, or MIN_GT_SCORE_LIQUID for a liquid, active coin; no gt_score evidence is not refused here.
 * The chart_* codes are spot only (see chart.ts): they read the 5m candles the trader already fetched, no extra call.
 * cooldown and learned_block come from the learning gate: it runs after every rail above and can only add a refusal.
 * Exit codes: exit_ok, no_such_position.
 */

export const STALE_MS = 15 * 60_000;
export const MIN_TRADE_USD = 5;

const deny = (p: Proposal, code: string, detail: string): CageVerdict => ({ proposalId: p.id, allowed: false, code, detail, sizeUsd: 0 });

export async function checkProposal(ctx: Ctx, proposal: Proposal, candidate: Candidate | null, mode: Mode): Promise<CageVerdict> {
  const { cfg, store } = ctx;

  // Exits are always allowed (kill switch and daily halt never block them).
  if (proposal.action === 'exit') {
    const pos = proposal.positionId ? store.listPositions('open', 1000).find((p) => p.id === proposal.positionId) : undefined;
    if (!pos) return deny(proposal, 'no_such_position', 'no open position with that id');
    return { proposalId: proposal.id, allowed: true, code: 'exit_ok', detail: 'exits are never blocked', sizeUsd: pos.sizeUsd };
  }

  if (cfg.KILL_SWITCH) return deny(proposal, 'kill_switch', 'KILL_SWITCH is on; entries are blocked');
  const lossToday = realizedToday(store, mode);
  if (lossToday <= -cfg.DAILY_LOSS_LIMIT_USD) {
    return deny(proposal, 'daily_loss', `realized ${lossToday.toFixed(2)} USD today (${mode}) hit the -${cfg.DAILY_LOSS_LIMIT_USD} limit`);
  }
  if (!candidate) return deny(proposal, 'not_verified', 'unknown candidate');
  if (!Number.isFinite(proposal.sizeUsd) || proposal.sizeUsd <= 0) return deny(proposal, 'bad_size', 'size must be a positive number');
  if (candidate.status !== 'verified') return deny(proposal, 'not_verified', `candidate status is ${candidate.status}`);
  const ageMs = Date.now() - candidate.updatedAt;
  if (ageMs > STALE_MS) return deny(proposal, 'stale_candidate', `candidate data is ${Math.round(ageMs / 60_000)} min old`);
  if (proposal.side === 'short' && candidate.kind !== 'perp') return deny(proposal, 'side_not_allowed', `${candidate.kind} is long only`);
  if (mode === 'real' && candidate.kind === 'perp') return deny(proposal, 'perp_not_real', 'perps are paper only');

  const open = store.listPositions('open', 1000);
  if (open.some((p) => p.candidateId === candidate.id)) return deny(proposal, 'already_open', 'one position per candidate');
  if (open.length >= cfg.MAX_OPEN_POSITIONS) return deny(proposal, 'max_positions', `${open.length}/${cfg.MAX_OPEN_POSITIONS} positions open`);

  if (candidate.kind !== 'perp') {
    if ((candidate.liquidityUsd ?? 0) < cfg.MIN_LIQUIDITY_USD) {
      return deny(proposal, 'low_liquidity', `liquidity ${candidate.liquidityUsd ?? 'unknown'} USD < ${cfg.MIN_LIQUIDITY_USD}`);
    }
    const gt = candidate.evidence.find((e) => e.field === 'gt_score');
    if (gt && typeof gt.value === 'number') {
      const { floor, tier } = gtFloor(cfg, candidate);
      if (gt.value < floor) return deny(proposal, 'low_gt_score', `gt_score ${gt.value} < ${floor} (${tier} tier)`);
    }
  }
  if (candidate.kind === 'spot') {
    const chart = chartCheck(candidate, Date.now());
    if (chart) return deny(proposal, chart.code, chart.detail);
  }

  // Size: clamp, never exceed.
  let size = Math.min(proposal.sizeUsd, cfg.MAX_POSITION_USD);
  if (mode === 'real') {
    size = Math.min(size, cfg.REAL_MAX_TRADE_USD);
    const room = cfg.REAL_DAILY_CAP_USD - realSpentToday(store);
    if (room < MIN_TRADE_USD) return deny(proposal, 'real_daily_cap', `real daily cap ${cfg.REAL_DAILY_CAP_USD} USD reached`);
    size = Math.min(size, room);
  } else {
    size = Math.min(size, paperCash(store, cfg));
  }
  if (size < MIN_TRADE_USD) {
    const cash = mode === 'paper' ? paperCash(store, cfg) : NaN;
    return deny(proposal, 'no_cash', `size after caps ${size.toFixed(2)} USD < ${MIN_TRADE_USD} (cash ${cash.toFixed(2)}, exposure ${openExposure(store, mode).toFixed(2)})`);
  }

  // Learning may only refuse (never approve, never resize). Before the price checks so a refused entry costs no quotes.
  const learned = selectivityCheck(store, cfg, candidate);
  if (learned) return deny(proposal, learned.code, learned.detail);

  const price = await priceChecks(ctx, candidate, size);
  if (price) return deny(proposal, price.code, price.detail);
  return { proposalId: proposal.id, allowed: true, code: 'ok', detail: `size ${size.toFixed(2)} USD`, sizeUsd: size };
}

/** Market sanity before money moves. Returns a refusal, or null when everything lines up. */
async function priceChecks(ctx: Ctx, c: Candidate, sizeUsd: number): Promise<{ code: string; detail: string } | null> {
  const { cfg } = ctx;
  if (c.kind === 'perp') {
    if (!c.perpMarket) return { code: 'no_perp_price', detail: 'no perp market' };
    const px = await perpPrices(ctx, [c.perpMarket], 'cage').catch(() => new Map<string, number>());
    return px.has(c.perpMarket) ? null : { code: 'no_perp_price', detail: `no /derivatives price for ${c.perpMarket}` };
  }
  if (!c.mint) return { code: 'no_mint', detail: 'candidate has no mint' };

  let reference: number | undefined;
  let decimals: number;
  try {
    [reference, decimals] = await Promise.all([
      tokenPrices(ctx, [c.mint], 'cage').then((m) => m.get(c.mint!)),
      tokenDecimals(ctx, c.mint, 'cage'),
    ]);
  } catch (err) {
    return { code: 'no_reference_price', detail: err instanceof Error ? err.message : String(err) };
  }
  if (!reference) return { code: 'no_reference_price', detail: 'CoinGecko has no price for this mint' };

  let buyOut: bigint;
  try {
    buyOut = BigInt((await jupQuote(cfg, USDC_MINT, c.mint, usdToUnits(sizeUsd))).outAmount);
  } catch (err) {
    return { code: 'no_buy_route', detail: err instanceof Error ? err.message : String(err) };
  }
  const implied = sizeUsd / (Number(buyOut) / 10 ** decimals);
  const gapBps = (Math.abs(implied - reference) / reference) * 10_000;
  if (gapBps > cfg.MAX_PRICE_GAP_BPS) {
    return { code: 'price_gap', detail: `quote price ${implied} vs CoinGecko ${reference}: ${gapBps.toFixed(0)} bps > ${cfg.MAX_PRICE_GAP_BPS}` };
  }

  // Round trip: could we sell what we would buy, and how much would the trip cost?
  let backUsd: number;
  try {
    const sell = await jupQuote(cfg, c.mint, USDC_MINT, buyOut);
    backUsd = Number(sell.outAmount) / 10 ** USDC_DECIMALS;
  } catch (err) {
    return { code: 'no_sell_route', detail: err instanceof Error ? err.message : String(err) };
  }
  const lossBps = ((sizeUsd - backUsd) / sizeUsd) * 10_000;
  if (lossBps > 2 * cfg.MAX_SLIPPAGE_BPS) {
    return { code: 'sell_impact', detail: `round trip loses ${lossBps.toFixed(0)} bps > ${2 * cfg.MAX_SLIPPAGE_BPS}` };
  }
  return null;
}
