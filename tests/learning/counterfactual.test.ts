import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import { loadConfig } from '../../src/config.js';
import { reflect } from '../../src/learning/reflect.js';
import { traderMemory } from '../../src/learning/memory.js';
import {
  applyPrices,
  asOf,
  classify,
  MAX_PLAUSIBLE_PCT,
  MISSED_RUNNER_RULE,
  RUNNER_MIN_RESERVE_USD,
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

/** A healthy pool well above the runner reserve floor. */
const DEEP = 100_000;
/** applyPrices with every priced mint reported with a `DEEP` pool unless `reserves` says otherwise. */
const apply = (r: MissedRunner, prices: Map<string, number>, fetched: Set<string>, now: number, entered: number | null, reserves?: Map<string, number>) =>
  applyPrices(r, prices, fetched, now, entered, reserves ?? new Map([...prices.keys()].map((k) => [k, DEEP])));
/** A row skipped at T0 with base 1, priced at +1h and +2h (`p2` null: the +2h check is still open). */
const path = (p1: number | null, p2: number | null, over: Partial<MissEvent> = {}, reserve2 = DEEP) => {
  const m = over.mint ?? MINT;
  let r = apply(based(1, over), new Map(p1 == null ? [] : [[m, p1]]), new Set([m]), T0 + 60 * MIN, null);
  if (p2 != null) r = apply(r, new Map([[m, p2]]), new Set([m]), T0 + 120 * MIN, null, new Map([[m, reserve2]]));
  return r;
};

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
  it('a runner holds +25% or more at the +2h check; records +1h/+2h moves and the pool reserve', () => {
    let r = based(1);
    expect(r).toMatchObject({ basePrice: 1, basePriceAt: T0 + MIN, maxMovePct: null, isRunner: false });
    r = apply(r, new Map([[MINT, 1.1]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.checks[0]).toMatchObject({ at: T0 + 60 * MIN, price: 1.1, movePct: 10, reserveUsd: DEEP });
    expect(r).toMatchObject({ isRunner: false, outcome: 'pending' });
    r = apply(r, new Map([[MINT, 1.25]]), new Set([MINT]), T0 + 121 * MIN, null);
    expect(r.checks[1]).toMatchObject({ price: 1.25, movePct: 25 });
    expect(r).toMatchObject({ maxMovePct: 25, minMovePct: 10, isRunner: true, outcome: 'missed_runner', badData: null });
  });

  it('+24.99% is not a runner; a -30% check counts as dodged in the summary', () => {
    const r = apply(based(1), new Map([[MINT, 1.2499]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.isRunner).toBe(false);
    const d = apply(based(1, { mint: 'DUMP', candidateId: 'spot:DUMP' }), new Map([['DUMP', 0.7]]), new Set(['DUMP']), T0 + 60 * MIN, null);
    const s = summarizeMissed([r, d]);
    expect(s).toMatchObject({ tracked: 2, checked: 2, runners: 0, dodged: 1 });
  });

  it('gives up the base after BASE_GRACE_MS: the row is closed unjudged, never priced late', () => {
    let r = apply(fresh(), new Map(), new Set(), T0 + BASE_GRACE_MS + 1, null);
    expect(r).toMatchObject({ basePrice: null, basePriceAt: T0 + BASE_GRACE_MS + 1 });
    r = apply(r, new Map([[MINT, 9]]), new Set([MINT]), T0 + 60 * MIN, null);
    expect(r.checks[0]).toMatchObject({ at: T0 + 60 * MIN, price: null, movePct: null });
    expect(r.isRunner).toBe(false);
    expect(summarizeMissed([r]).tracked).toBe(0);
  });

  it('a check past CHECK_GRACE_MS is recorded as missed, not as a late price', () => {
    const late = T0 + 60 * MIN + CHECK_GRACE_MS + 1;
    const r = apply(based(1), new Map([[MINT, 5]]), new Set([MINT]), late, null);
    expect(r.checks[0]).toMatchObject({ at: late, price: null, movePct: null });
    expect(r.isRunner).toBe(false);
  });

  it('a coin the swarm entered anyway is not a missed runner', () => {
    const r = apply(based(1), new Map([[MINT, 2]]), new Set([MINT]), T0 + 60 * MIN, T0 + 30 * MIN);
    expect(r).toMatchObject({ maxMovePct: 100, enteredAt: T0 + 30 * MIN, isRunner: false });
    expect(summarizeMissed([r]).tracked).toBe(0);
  });

  it('waits (does not close the check) when the mint was not priced this tick', () => {
    const r = apply(based(1), new Map(), new Set(), T0 + 61 * MIN, null);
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

  it('runs the +2h check with the pool reserve, writes the runner event once, and marks entered coins', async () => {
    const skipAt = Date.now() - 121 * MIN;
    // the +1h check was taken (+40%, deep pool); the +2h check is due now
    const seeded = (): MissedRunner => {
      const r = { ...based(1, { at: skipAt }), basePriceAt: skipAt + MIN };
      return { ...r, checks: [{ ...r.checks[0]!, at: skipAt + 60 * MIN, price: 1.4, movePct: 40, reserveUsd: DEEP }, r.checks[1]!] };
    };
    const { ctx, store, market } = setup();
    store.saveMissedRunner(seeded());
    market.cgPrice = 1.5;
    const get = vi.spyOn(ctx.cg, 'get');
    await counterfactualTick(ctx, Date.now());
    expect(get.mock.calls[0]![1]).toMatchObject({ include_total_reserve_in_usd: 'true' });
    const [r] = store.listMissedRunners();
    expect(r).toMatchObject({ maxMovePct: 50, isRunner: true, outcome: 'missed_runner' });
    expect(r!.checks[1]).toMatchObject({ movePct: 50, reserveUsd: 100_000 });
    expect(store.eventsOf('counterfactual', 'runner')).toHaveLength(1);
    await counterfactualTick(ctx, Date.now());
    expect(store.eventsOf('counterfactual', 'runner')).toHaveLength(1);

    // same move on a drained pool: bad data, no runner event
    const thin = setup();
    thin.store.saveMissedRunner(seeded());
    thin.market.cgPrice = 1.5;
    thin.market.cgReserveUsd = 800;
    await counterfactualTick(thin.ctx, Date.now());
    expect(thin.store.listMissedRunners()[0]).toMatchObject({ isRunner: false, outcome: 'bad_data', badData: 'thin_liquidity' });
    expect(thin.store.eventsOf('counterfactual', 'runner')).toHaveLength(0);

    const s2 = setup();
    s2.store.saveMissedRunner(seeded());
    s2.store.savePosition(pos({ openedAt: skipAt + 10 * MIN }));
    s2.market.cgPrice = 1.5;
    await counterfactualTick(s2.ctx, Date.now());
    expect(s2.store.listMissedRunners()[0]).toMatchObject({ isRunner: false, outcome: 'entered', enteredAt: skipAt + 10 * MIN });
  });
});

describe('asOf: the 1h-delay cutoff', () => {
  it('blanks checks taken after the watermark and re-judges the row', () => {
    const r = path(1.4, 1.3);
    expect(r.isRunner).toBe(true);
    const cut = asOf(r, T0 + 60 * MIN - 1);
    expect(cut.checks.every((c) => c.at == null && c.movePct == null && c.reserveUsd == null)).toBe(true);
    expect(cut).toMatchObject({ isRunner: false, maxMovePct: null, outcome: 'pending' });
    // +40% at +1h alone is not a runner yet: it has to hold at +2h
    expect(asOf(r, T0 + 60 * MIN)).toMatchObject({ isRunner: false, outcome: 'pending', maxMovePct: 40 });
    expect(asOf(r, T0 + 120 * MIN)).toMatchObject({ isRunner: true, outcome: 'missed_runner', maxMovePct: 40 });
    // a base read after the watermark is not known yet either
    expect(asOf(r, T0 + MIN - 1)).toMatchObject({ basePrice: null, basePriceAt: null });
    expect(summarizeMissed([asOf(r, T0 + MIN - 1)]).tracked).toBe(0);
  });

  it('missedRunnerSummary(store, since, at) counts nothing that happened after `at`', () => {
    const { store } = setup();
    store.saveMissedRunner(path(2, 2.2));
    const L = { mint: 'LATE', candidateId: 'spot:LATE', at: T0 + 30 * MIN };
    let later = apply(based(1, L), new Map([['LATE', 3]]), new Set(['LATE']), T0 + 90 * MIN, null);
    later = apply(later, new Map([['LATE', 3.3]]), new Set(['LATE']), T0 + 150 * MIN, null);
    store.saveMissedRunner(later);
    // public view one hour behind: only checks at or before `at` count, and a runner needs its +2h check
    expect(missedRunnerSummary(store, 0, T0 + 30 * MIN)).toMatchObject({ runners: 0, checked: 0 });
    expect(missedRunnerSummary(store, 0, T0 + 60 * MIN)).toMatchObject({ runners: 0, checked: 1, pending: 1 });
    expect(missedRunnerSummary(store, 0, T0 + 120 * MIN)).toMatchObject({ runners: 1, checked: 2, pending: 1 });
    expect(missedRunnerSummary(store, 0, T0 + 150 * MIN)).toMatchObject({ runners: 2, checked: 2, rule: MISSED_RUNNER_RULE });
    // skips after `at` are not listed at all
    expect(missedRunnerSummary(store, 0, T0 + 29 * MIN).tracked).toBe(1);
  });
});

describe('summarizeMissed', () => {
  it('groups by stage:code and lists the top runners by the move held at +2h', () => {
    const mk = (mint: string, stage: MissEvent['stage'], code: string, p1: number, p2: number) => path(p1, p2, { mint, candidateId: `spot:${mint}`, stage, code });
    const s = summarizeMissed([mk('A', 'cage', 'chart_dump', 1.3, 1.35), mk('B', 'cage', 'chart_dump', 1.9, 1.8), mk('C', 'verify', 'low_liquidity', 1.05, 1.02), mk('D', 'trader', 'skip', 0.6, 0.5)], 2);
    expect(s).toMatchObject({ tracked: 4, checked: 4, runners: 2, dodged: 1, neutral: 1, badData: 0 });
    expect(s.byReason[0]).toEqual({ stage: 'cage', code: 'chart_dump', checked: 2, runners: 2, dodged: 0, badData: 0 });
    expect(s.top.map((t) => [t.mint, t.finalMovePct, t.maxMovePct])).toEqual([['B', 80, 90], ['A', 35, 35]]);
  });
});

describe('self-learning firewall: a dump or a bad print is never a missed runner', () => {
  it('the runner reserve floor is learning-owned and matches the default trade liquidity floor', () => {
    expect(RUNNER_MIN_RESERVE_USD).toBe(loadConfig({ COINGECKO_API_KEY: 'x', LLM_API_KEY: 'x' }).MIN_LIQUIDITY_USD);
  });

  const sym = (mint: string) => ({ mint, candidateId: `spot:${mint}`, symbol: mint });
  // Each case is a coin we skipped; none of these may ever be counted, listed or fed to the trader as a runner.
  const notRunners: [string, MissedRunner, string, string | null][] = [
    ['a plain dump (-30% at +1h)', path(0.7, null, sym('DUMP')), 'dodged_dump', null],
    ['a dump that kept falling (-30%, -80%)', path(0.7, 0.2, sym('RUG')), 'dodged_dump', null],
    ['a pump that then dumped (+30%, -60%)', path(1.3, 0.4, sym('PND')), 'dodged_dump', null],
    ['a wick that dumped then recovered (-40%, +30%)', path(0.6, 1.3, sym('WICK')), 'dodged_dump', null],
    ['a drained pool printing +1e9% on a $0.01 reserve', path(1e7, 1e7 * 1.1, sym('DRAIN'), 0.01), 'bad_data', 'implausible_move'],
    ['a +1000.01% jump even on a deep pool', path(1.2, 1 + (MAX_PLAUSIBLE_PCT + 0.01) / 100, sym('JUMP')), 'bad_data', 'implausible_move'],
    ['+80% held on a $500 pool (rug-wick, chart farm)', path(1.6, 1.8, sym('THIN'), 500), 'bad_data', 'thin_liquidity'],
    ['+50% on a frozen price (no trades between checks)', path(1.5, 1.5, sym('STALE')), 'bad_data', 'stale_price'],
    ['a +40% spike that faded to +10% by +2h', path(1.4, 1.1, sym('FADE')), 'neutral', null],
    ['+30% at +1h with no +2h price', apply(path(1.3, null, sym('GAP')), new Map(), new Set(['GAP']), T0 + 120 * MIN, null), 'neutral', null],
    ['+40% at +1h, +2h not taken yet', path(1.4, null, sym('WAIT')), 'pending', null],
  ];
  const real = path(1.3, 1.45, sym('REAL'));

  it.each(notRunners)('%s is %s, never missed_runner', (_name, r, outcome, why) => {
    expect(r).toMatchObject({ outcome, badData: why, isRunner: false });
    expect(r.outcome).not.toBe('missed_runner');
    expect(classify(r).outcome).not.toBe('missed_runner');
  });

  it('only a sustained, liquid, moving +25% is a missed runner', () => {
    expect(real).toMatchObject({ outcome: 'missed_runner', isRunner: true, badData: null });
  });

  it('a row checked before reserves were captured needs the audit reserve, and only after it was read', () => {
    const legacy: MissedRunner = { ...real, checks: real.checks.map(({ reserveUsd: _r, ...c }) => c) };
    expect(classify(legacy)).toEqual({ outcome: 'bad_data', badData: 'liquidity_unknown' });
    const audited = { ...legacy, auditReserveUsd: 60_000, auditReserveAt: T0 + 300 * MIN };
    expect(asOf(audited, T0 + 300 * MIN)).toMatchObject({ outcome: 'missed_runner' });
    expect(asOf(audited, T0 + 300 * MIN - 1)).toMatchObject({ outcome: 'bad_data', badData: 'liquidity_unknown' });
    expect(asOf({ ...audited, auditReserveUsd: 3 }, T0 + 300 * MIN)).toMatchObject({ outcome: 'bad_data', badData: 'thin_liquidity' });
  });

  it('the summary counts runners by outcome only: dumps are dodged, bad prints are excluded, top lists only runners', () => {
    const s = summarizeMissed([real, ...notRunners.map((c) => c[1])], 10);
    expect(s).toMatchObject({ checked: 12, runners: 1, dodged: 4, badData: 4, neutral: 2, pending: 1 });
    expect(s.badDataBy).toEqual({ implausible_move: 2, thin_liquidity: 1, stale_price: 1 });
    expect(s.top.map((t) => t.mint)).toEqual(['REAL']);
    expect(s.top.every((t) => t.outcome === 'missed_runner')).toBe(true);
    expect(s.byReason.reduce((n, g) => n + g.runners, 0)).toBe(1);
  });

  it('reflect stores only true runners and the trader memory never sees a dump as a runner', () => {
    const { store, cfg } = setup();
    const now = Date.now();
    const shift = (r: MissedRunner): MissedRunner => {
      const d = now - 3 * 3_600_000 - T0;
      return { ...r, id: `${r.mint}:${r.skipAt + d}`, skipAt: r.skipAt + d, lastMissAt: r.lastMissAt + d, basePriceAt: r.basePriceAt! + d, checks: r.checks.map((c) => ({ ...c, dueAt: c.dueAt + d, at: c.at == null ? null : c.at + d })) };
    };
    for (const r of [real, ...notRunners.map((c) => c[1])]) store.saveMissedRunner(shift(r));
    const run = reflect(store, cfg, now, 'backfill');
    expect(run.missedRunners).toMatchObject({ rule: MISSED_RUNNER_RULE, runners: 1, dodged: 4, badData: 4 });
    expect(run.missedRunners!.top.map((t) => t.symbol)).toEqual(['REAL']);
    const mem = traderMemory(store, cfg, []).learning.missedRunners!;
    expect(mem).toMatchObject({ runners: 1, dodged: 4, badData: 4 });
    expect(mem.top).toEqual([{ symbol: 'REAL', stage: 'trader', code: 'skip', heldPct: 45 }]);
    expect(JSON.stringify(mem)).not.toMatch(/DUMP|RUG|PND|WICK|DRAIN|JUMP|THIN|STALE|FADE/);
  });

  it('trader memory drops a summary stored under the old any-check rule', () => {
    const { store, cfg } = setup();
    const run = reflect(store, cfg, Date.now(), 'backfill');
    // the pre-fix shape: no rule, a "runner" that was a +1e9% bad print
    store.addLearningRun({ ...run, at: run.at + 1, missedRunners: { ...run.missedRunners!, rule: undefined as unknown as string, runners: 9, top: [{ ...real, symbol: 'DRAIN', maxMovePct: 1e9, outcome: 'missed_runner', finalMovePct: 1e9 }] } });
    expect(traderMemory(store, cfg, []).learning.missedRunners).toBeNull();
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
          const r = apply(based(1, { mint: c.mint ?? MINT, stage: 'cage', code: 'chart_dump' }), new Map([[c.mint ?? MINT, 10]]), new Set([c.mint ?? MINT]), T0 + 60 * MIN, null);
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
