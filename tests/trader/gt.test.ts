import { describe, expect, it } from 'vitest';
import { gtFloor } from '../../src/cage/gt.js';
import type { Candidate } from '../../src/types.js';
import { makeCfg, txRows } from './helpers.js';

const cfg = makeCfg();
type In = Pick<Candidate, 'liquidityUsd' | 'volume24hUsd' | 'evidence'>;
const c = (liquidityUsd: number | null, volume24hUsd: number | null, buys: number | null, sells: number | null): In => ({
  liquidityUsd, volume24hUsd, evidence: txRows(buys, sells),
});
const LIQUID = { floor: 40, tier: 'liquid' };
const STRICT = { floor: 50, tier: 'strict' };

describe('gtFloor', () => {
  it('defaults: strict 50, liquid 40', () => {
    expect(cfg.MIN_GT_SCORE).toBe(50);
    expect(cfg.MIN_GT_SCORE_LIQUID).toBe(40);
  });

  it('GIGA-like profile ($934k, 15 + 90 h1 txns, $500k 24h) is liquid at 40', () => {
    expect(gtFloor(cfg, c(934_000, 500_000, 15, 90))).toEqual(LIQUID);
  });

  it('USELESS-like profile ($2.24M, active) is liquid', () => {
    expect(gtFloor(cfg, c(2_240_000, 1_800_000, 140, 160))).toEqual(LIQUID);
  });

  it('liquidity $200k is strict', () => {
    expect(gtFloor(cfg, c(200_000, 500_000, 15, 90))).toEqual(STRICT);
  });

  it('99 h1 txns is strict', () => {
    expect(gtFloor(cfg, c(934_000, 500_000, 9, 90))).toEqual(STRICT);
  });

  it('24h volume at 9% of liquidity is strict', () => {
    expect(gtFloor(cfg, c(1_000_000, 90_000, 15, 90))).toEqual(STRICT);
  });

  it('missing buys or sells evidence is strict', () => {
    expect(gtFloor(cfg, c(934_000, 500_000, null, 90))).toEqual(STRICT);
    expect(gtFloor(cfg, c(934_000, 500_000, 15, null))).toEqual(STRICT);
    expect(gtFloor(cfg, { liquidityUsd: 934_000, volume24hUsd: 500_000, evidence: [] })).toEqual(STRICT);
    expect(gtFloor(cfg, { liquidityUsd: 934_000, volume24hUsd: 500_000, evidence: txRows(15, 90).slice(0, 1) })).toEqual(STRICT);
  });

  it('non-finite tx evidence is strict', () => {
    expect(gtFloor(cfg, c(934_000, 500_000, Number.NaN, 200))).toEqual(STRICT);
    expect(gtFloor(cfg, c(934_000, 500_000, Number.POSITIVE_INFINITY, 0))).toEqual(STRICT);
  });

  it('null or NaN liquidity or volume is strict, even with zero thresholds', () => {
    expect(gtFloor(cfg, c(null, 500_000, 15, 90))).toEqual(STRICT);
    expect(gtFloor(cfg, c(934_000, null, 15, 90))).toEqual(STRICT);
    expect(gtFloor(cfg, c(Number.NaN, 500_000, 15, 90))).toEqual(STRICT);
    const loose = makeCfg({ LIQUID_TIER_USD: '0', LIQUID_TIER_MIN_TURNOVER: '0' });
    expect(gtFloor(loose, c(null, 500_000, 15, 90))).toEqual(STRICT);
    expect(gtFloor(loose, c(934_000, null, 15, 90))).toEqual(STRICT);
  });

  it('exact boundary values are liquid', () => {
    expect(gtFloor(cfg, c(250_000, 25_000, 40, 60))).toEqual(LIQUID);
  });

  it('MIN_GT_SCORE_LIQUID 50 or 60 makes it always strict', () => {
    for (const v of ['50', '60']) {
      expect(gtFloor(makeCfg({ MIN_GT_SCORE_LIQUID: v }), c(934_000, 500_000, 15, 90))).toEqual(STRICT);
    }
  });
});
