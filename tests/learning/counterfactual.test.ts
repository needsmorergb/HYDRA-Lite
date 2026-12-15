import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import {
  applyPrices,
  asOf,
  BASE_GRACE_MS,
  CHECK_GRACE_MS,
  counterfactualTick,
  foldMisses,
  MAX_MINTS_PER_TICK,
  missedRunnerSummary,
  planFetch,
  summarizeMissed,
  type MissEvent,
  type MissedRunner,
} from '../../src/learning/counterfactual.js';
import type { Candidate, Proposal } from '../../src/types.js';
import { cand, liquidCand, MINT, pos, setup } from '../trader/helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 14, 12, 0, 0);

const ev = (over: Partial<MissEvent> = {}): MissEvent => ({
  at: T0, stage: 'trader', candidateId: `spot:${MINT}`, mint: MINT, symbol: 'WSOL', pool: null, code: 'skip', detail: 'thin', ...over,
});

/** A fresh row skipped at T0 (no base yet). */
const fresh = (over: Partial<MissEvent> = {}): MissedRunner => foldMisses([], [ev(over)])[0]!;
/** A row skipped at T0 with base price `base` read right away. */
const based = (base = 1, over: Partial<MissEvent> = {}): MissedRunner =>
  applyPrices(fresh(over), new Map([[over.mint ?? MINT, base]]), new Set([over.mint ?? MINT]), (over.at ?? T0) + MIN, null);

describe('foldMisses: one row per coin per episode', () => {
  it('dedups repeat skips into one row and is idempotent on re-ingestion', () => {
    const events = [ev(), ev({ at: T0 + MIN }), ev({ at: T0 + 2 * MIN })];
    const [r] = foldMisses([], events);
    expect(r).toMatchObject({ id: `${MINT}:${T0}`, misses: 3, lastMissAt: T0 + 2 * MIN, skipAt: T0 });
    // the next tick re-reads the same 5-minute window: nothing changes
    expect(foldMisses([r!], events)).toEqual([]);
  });

  it('a further stage takes over the reason before the first check, not after', () => {
    const [v] = foldMisses([], [ev({ stage: 'verify', code: 'low_liquidity' })]);
    const [c] = foldMisses([v!], [ev({ at: T0 + 5 * MIN, stage: 'cage', code: 'chart_dump', detail: 'dump' })]);
    expect(c).toMatchObject({ stage: 'cage', code: 'chart_dump', misses: 2 });
    // a lower stage never downgrades it
    const [t] = foldMisses([c!], [ev({ at: T0 + 6 * MIN, stage: 'trader' })]);
    expect(t).toMatchObject({ stage: 'cage', code: 'chart_dump', misses: 3 });
    // past the first check's due time the reason is frozen
    const [late] = foldMisses([v!], [ev({ at: T0 + 61 * MIN, stage: 'cage', code: 'x' })]);
    expect(late).toMatchObject({ stage: 'verify', code: 'low_liquidity' });
  });

  it('opens a new episode after EPISODE_MS', () => {
    const [r] = foldMisses([], [ev()]);
    const [n] = foldMisses([r!], [ev({ at: T0 + 121 * MIN })]);
    expect(n!.id).toBe(`${MINT}:${T0 + 121 * MIN}`);
    expect(n!.misses).toBe(1);
  });
});

describe('applyPrices: counterfactual evaluation', () => {
  it('flags a runner at +25% or more and records +1h/+2h moves from the base', () => {
    let r = based(1);
    expect(r).toMatchObject({ basePrice: 1, basePriceAt: T0 + MIN, maxMovePct: null, isRunner: false });
    r = applyPrices(r, new Map([[MINT, 1.1]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.checks[0]).toMatchObject({ at: T0 + 60 * MIN, price: 1.1, movePct: 10 });
    expect(r.isRunner).toBe(false);
    r = applyPrices(r, new Map([[MINT, 1.25]]), new Set([MINT]), T0 + 121 * MIN, null);
    expect(r.checks[1]).toMatchObject({ price: 1.25, movePct: 25 });
    expect(r).toMatchObject({ maxMovePct: 25, minMovePct: 10, isRunner: true });
  });

  it('+24.99% is not a runner; a -30% check counts as dodged in the summary', () => {
    const r = applyPrices(based(1), new Map([[MINT, 1.2499]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.isRunner).toBe(false);
    const d = applyPrices(based(1, { mint: 'DUMP', candidateId: 'spot:DUMP' }), new Map([['DUMP', 0.7]]), new Set(['DUMP']), T0 + 60 * MIN, null);
    const s = summarizeMissed([r, d]);
    expect(s).toMatchObject({ tracked: 2, checked: 2, runners: 0, dodged: 1 });
  });

  it('gives up the base after BASE_GRACE_MS: the row is closed unjudged, never priced late', () => {
    let r = applyPrices(fresh(), new Map(), new Set(), T0 + BASE_GRACE_MS + 1, null);
    expect(r).toMatchObject({ basePrice: null, basePriceAt: T0 + BASE_GRACE_MS + 1 });
    r = applyPrices(r, new Map([[MINT, 9]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.checks[0]).toMatchObject({ at: T0 + 60 * MIN, price: null, movePct: null });
    expect(r.isRunner).toBe(false);
    expect(summarizeMissed([r]).tracked).toBe(0);
  });

  it('a check past CHECK_GRACE_MS is recorded as missed, not as a late price', () => {
    const late = T0 + 60 * MIN + CHECK_GRACE_MS + 1;
    const r = applyPrices(based(1), new Map([[MINT, 5]]), new Set([MINT]), late, null);
    expect(r.checks[0]).toMatchObject({ at: late, price: null, movePct: null });
    expect(r.isRunner).toBe(false);
  });

  it('a coin the swarm entered anyway is not a missed runner', () => {
    const r = applyPrices(based(1), new Map([[MINT, 2]]), new Set([MINT]), T0 + 60 * MIN, T0 + 30 * MIN);
    expect(r).toMatchObject({ maxMovePct: 100, enteredAt: T0 + 30 * MIN, isRunner: false });
    expect(summarizeMissed([r]).tracked).toBe(0);
  });

  it('waits (does not close the check) when the mint was not priced this tick', () => {
    const r = applyPrices(based(1), new Map(), new Set(), T0 + 61 * MIN, null);
    expect(r.checks[0]!.at).toBeNull();
  });
});

describe('planFetch: low-priority batching', () => {
  it('due checks first (oldest first), then fresh bases, deduped and capped', () => {
    const now = T0 + 61 * MIN;
    const due = Array.from({ length: 3 }, (_, i) => based(1, { mint: `D${i}`, candidateId: `spot:D${i}`, at: T0 + i * 1000 }));
    const fresh2 = foldMisses([], [ev({ mint: 'NEW', candidateId: 'spot:NEW', at: now - MIN })]);
    const done = { ...due[0]!, id: 'other', checks: due[0]!.checks.map((c) => ({ ...c, at: now })) };
    expect(planFetch([...fresh2, ...due.slice().reverse(), done], now)).toEqual(['D0', 'D1', 'D2', 'NEW']);
    expect(planFetch([...fresh2, ...due], now, 2)).toEqual(['D0', 'D1']);
  });

  it('caps a tick at MAX_MINTS_PER_TICK mints', () => {
    const now = T0 + MIN;
    const rows = Array.from({ length: 200 }, (_, i) => fresh({ mint: `M${i}`, candidateId: `spot:M${i}` }));
    expect(planFetch(rows, now)).toHaveLength(MAX_MINTS_PER_TICK);
  });
});

describe('counterfactualTick', () => {
  it('prices on the counterfactual lane in one multi-token call, and saves the base', async () => {
    const { ctx, store, market } = setup();
    market.cgPrice = 2;
    const now = Date.now();
    store.upsertCandidate(cand());
    store.event('trader', 'skip', { candidateId: `spot:${MINT}`, reason: 'thin tape' });
    store.event('spot-verify', 'rejected', { id: 'spot:OTHER', symbol: 'OTH', mint: 'OTHER', code: 'low_liquidity', detail: 'liq 900' });
    store.event('trader', 'refused', { positionId: 'p1', code: 'stop' }); // an exit refusal: not a miss
    const get = vi.spyOn(ctx.cg, 'get');
    await counterfactualTick(ctx, now + 1000);
    expect(get).toHaveBeenCalledTimes(1);
    const [path, , lane] = get.mock.calls[0]!;
    expect(lane).toBe('counterfactual');
    expect(path).toContain(MINT);
    expect(path).toContain('OTHER');
    const rows = store.listMissedRunners();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.mint === MINT)).toMatchObject({ basePrice: 2, stage: 'trader', code: 'skip', symbol: 'WSOL' });
    expect(rows.find((r) => r.mint === 'OTHER')).toMatchObject({ basePrice: null, stage: 'verify', code: 'low_liquidity' });
  });

  it('prices nothing while the rate budget is contended (busy): zero extra calls', async () => {
    const { ctx, store } = setup();
    store.event('trader', 'skip', { candidateId: `spot:${MINT}`, reason: 'x' });
    vi.spyOn(ctx.cg, 'busy', 'get').mockReturnValue(true);
    const get = vi.spyOn(ctx.cg, 'get');
    await counterfactualTick(ctx, Date.now() + 1000);
    expect(get).not.toHaveBeenCalled();
    expect(store.listMissedRunners()[0]).toMatchObject({ basePrice: null, basePriceAt: null });
  });

  it('runs the +1h check, writes the runner event once, and marks entered coins', async () => {
    const { ctx, store, market } = setup();
    const skipAt = Date.now() - 61 * MIN;
    store.saveMissedRunner({ ...based(1, { at: skipAt }), basePriceAt: skipAt + MIN });
    market.cgPrice = 1.5;
    await counterfactualTick(ctx, Date.now());
    const [r] = store.listMissedRunners();
    expect(r).toMatchObject({ maxMovePct: 50, isRunner: true });
    expect(store.eventsOf('counterfactual', 'runner')).toHaveLength(1);
    await counterfactualTick(ctx, Date.now());
    expect(store.eventsOf('counterfactual', 'runner')).toHaveLength(1);

    const s2 = setup();
    s2.store.saveMissedRunner({ ...based(1, { at: skipAt }), basePriceAt: skipAt + MIN });
    s2.store.savePosition(pos({ openedAt: skipAt + 10 * MIN }));
    s2.market.cgPrice = 1.5;
    await counterfactualTick(s2.ctx, Date.now());
    expect(s2.store.listMissedRunners()[0]).toMatchObject({ isRunner: false, enteredAt: skipAt + 10 * MIN });
  });
});

describe('asOf: the 1h-delay cutoff', () => {
  it('blanks checks taken after the watermark and re-judges the row', () => {
    let r = based(1);
    r = applyPrices(r, new Map([[MINT, 1.4]]), new Set([MINT]), T0 + 60 * MIN, null);
    r = applyPrices(r, new Map([[MINT, 1.1]]), new Set([MINT]), T0 + 120 * MIN, null);
    expect(r.isRunner).toBe(true);
    const cut = asOf(r, T0 + 60 * MIN - 1);
    expect(cut.checks.every((c) => c.at == null && c.movePct == null)).toBe(true);
    expect(cut).toMatchObject({ isRunner: false, maxMovePct: null });
    expect(asOf(r, T0 + 60 * MIN)).toMatchObject({ isRunner: true, maxMovePct: 40 });
    // a base read after the watermark is not known yet either
    expect(asOf(r, T0 + MIN - 1)).toMatchObject({ basePrice: null, basePriceAt: null });
    expect(summarizeMissed([asOf(r, T0 + MIN - 1)]).tracked).toBe(0);
  });

  it('missedRunnerSummary(store, since, at) counts nothing that happened after `at`', () => {
    const { store } = setup();
    const r = applyPrices(based(1), new Map([[MINT, 2]]), new Set([MINT]), T0 + 60 * MIN, null);
    store.saveMissedRunner(r);
    const later = applyPrices(based(1, { mint: 'LATE', candidateId: 'spot:LATE', at: T0 + 30 * MIN }), new Map([['LATE', 3]]), new Set(['LATE']), T0 + 90 * MIN, null);
    store.saveMissedRunner(later);
    // public view one hour behind a clock at T0+90m: only checks at or before T0+30m count
    expect(missedRunnerSummary(store, 0, T0 + 30 * MIN)).toMatchObject({ runners: 0, checked: 0 });
    expect(missedRunnerSummary(store, 0, T0 + 60 * MIN)).toMatchObject({ runners: 1, checked: 1 });
    expect(missedRunnerSummary(store, 0, T0 + 90 * MIN)).toMatchObject({ runners: 2, checked: 2 });
    // skips after `at` are not listed at all
    expect(missedRunnerSummary(store, 0, T0 + 29 * MIN).tracked).toBe(1);
  });
});

describe('summarizeMissed', () => {
  it('groups by stage:code and lists the top runners by max move', () => {
    const mk = (mint: string, stage: MissEvent['stage'], code: string, p: number) =>
      applyPrices(based(1, { mint, candidateId: `spot:${mint}`, stage, code }), new Map([[mint, p]]), new Set([mint]), T0 + 60 * MIN, null);
    const s = summarizeMissed([mk('A', 'cage', 'chart_dump', 1.3), mk('B', 'cage', 'chart_dump', 1.9), mk('C', 'verify', 'low_liquidity', 1.05), mk('D', 'trader', 'skip', 0.6)], 2);
    expect(s).toMatchObject({ tracked: 4, checked: 4, runners: 2, dodged: 1 });
    expect(s.byReason[0]).toEqual({ stage: 'cage', code: 'chart_dump', checked: 2, runners: 2, dodged: 0 });
    expect(s.top.map((t) => [t.mint, t.maxMovePct])).toEqual([['B', 90], ['A', 30]]);
  });
});

describe('the Cage stays sacred', () => {
  it('no cage or learning-gate source imports the tracker', () => {
    const root = join(__dirname, '../../src');
    const files = [...readdirSync(join(root, 'cage')).map((f) => join(root, 'cage', f)), join(root, 'learning/gate.ts')];
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/counterfactual|missed_?runner/i);
  });

  it('checkProposal gives identical verdicts with and without missed-runner rows', async () => {
    const prop = (c: Candidate, over: Partial<Proposal> = {}): Proposal => ({
      id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd: 40, reason: 'liq 100000', positionId: null, createdAt: Date.now(), ...over,
    });
    const cases: [Candidate, Partial<Proposal>][] = [
      [cand(), {}],
      [cand({ status: 'new' }), {}],
      [cand({ updatedAt: Date.now() - 16 * MIN }), {}],
      [liquidCand(20), {}],
      [cand(), { side: 'short' }],
      [cand(), { sizeUsd: 500 }],
    ];
    const verdicts = async (seed: boolean) => {
      const out = [];
      for (const [c, over] of cases) {
        const { ctx, store } = setup();
        if (seed) {
          // a screaming missed runner on this very coin, skipped by the cage itself
          const r = applyPrices(based(1, { mint: c.mint ?? MINT, stage: 'cage', code: 'chart_dump' }), new Map([[c.mint ?? MINT, 10]]), new Set([c.mint ?? MINT]), T0 + 60 * MIN, null);
          store.saveMissedRunner({ ...r, skipAt: Date.now() - 30 * MIN });
          store.event('counterfactual', 'runner', { mint: r.mint, maxMovePct: r.maxMovePct });
        }
        const v = await checkProposal(ctx, prop(c, over), c, 'paper');
        out.push({ ...v, proposalId: 'x' });
      }
      return out;
    };
    expect(await verdicts(true)).toEqual(await verdicts(false));
  });
});
