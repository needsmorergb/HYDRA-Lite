import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/db.js';
import type { MissedRunner, MissStage } from '../../src/learning/counterfactual.js';
import { MarkBook } from '../../src/web/markbook.js';
import { page } from '../../src/web/page.js';
import { dashboardView, type DashboardView } from '../../src/web/view.js';
import { makeCfg } from '../trader/helpers.js';
import { renderPage } from './render.js';

const NOW = Date.parse('2026-12-14T18:00:00Z');
const MIN = 60_000;
const AS_OF = NOW - 60 * MIN;
const POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';
const M = {
  runner: 'RunR1111111111111111111111111111111111111pump',
  partial: 'PartiaL11111111111111111111111111111111111pump',
  lateMove: 'LateMove1111111111111111111111111111111111pump',
  dodged: 'DodgeD11111111111111111111111111111111111pump',
  lateSkip: 'LateSkip1111111111111111111111111111111111pump',
  entered: 'EntereD11111111111111111111111111111111111pump',
  pumpDump: 'PumpDump1111111111111111111111111111111111pump',
  early: 'EarlyDump111111111111111111111111111111111pump',
  drain: 'DraineD11111111111111111111111111111111111pump',
  thin: 'ThinPool1111111111111111111111111111111111pump',
};

/** `reserve` is the pool's USD reserve read with the price (default: well above the $25k floor). */
type Check = { at: number | null; move: number | null; noPrice?: boolean; reserve?: number };

/** A tracked skip with a base of 1.0 and its two checks as given (`at` null = not taken yet). */
function row(mint: string, symbol: string, skipAt: number, c1: Check, c2: Check, over: Partial<MissedRunner> = {}, stage: MissStage = 'cage'): MissedRunner {
  const check = (offsetMin: number, c: Check) => ({
    offsetMin,
    dueAt: skipAt + offsetMin * MIN,
    at: c.at,
    price: c.at == null || c.noPrice ? null : 1 + (c.move ?? 0) / 100,
    movePct: c.at == null || c.noPrice ? null : c.move,
    reserveUsd: c.at == null || c.noPrice ? null : (c.reserve ?? 100_000),
  });
  const checks = [check(60, c1), check(120, c2)];
  const moves = checks.map((c) => c.movePct).filter((m): m is number => m != null);
  const max = moves.length ? Math.max(...moves) : null;
  return {
    id: `${mint}:${skipAt}`,
    candidateId: `spot:${mint}`,
    mint,
    symbol,
    pool: POOL,
    stage,
    code: stage === 'cage' ? 'chart_dump' : 'skip',
    detail: `detail for ${symbol} <b>not html</b>`,
    skipAt,
    lastMissAt: skipAt,
    misses: 1,
    basePrice: 1,
    basePriceAt: skipAt + MIN,
    checks,
    maxMovePct: max,
    minMovePct: moves.length ? Math.min(...moves) : null,
    isRunner: max != null && max >= 25,
    enteredAt: null,
    ...over,
  };
}

/** Rows on both sides of the 1h watermark, stored as the tracker would have saved them by NOW. */
function seeded() {
  const store = new Store(':memory:');
  // Ran +30% at +1h and +80% at +2h, both checks before the watermark: a runner on every view.
  store.saveMissedRunner(row(M.runner, 'RUNR', AS_OF - 180 * MIN, { at: AS_OF - 120 * MIN, move: 30 }, { at: AS_OF - 60 * MIN, move: 80 }));
  // +1h (+10%) before the watermark; +2h (+50%) only after it: on the delayed view +1h only, not a runner.
  store.saveMissedRunner(row(M.partial, 'PART', AS_OF - 90 * MIN, { at: AS_OF - 30 * MIN, move: 10 }, { at: AS_OF + 30 * MIN, move: 50 }, {}, 'trader'));
  // Skipped before the watermark, +1h (+40%) known only after it: not checked, not counted, not listed when delayed.
  store.saveMissedRunner(row(M.lateMove, 'LMOV', AS_OF - 30 * MIN, { at: AS_OF + 30 * MIN, move: 40 }, { at: null, move: null }));
  // Fell 30%, the +2h check taken with no price: dodged.
  store.saveMissedRunner(row(M.dodged, 'DODG', AS_OF - 200 * MIN, { at: AS_OF - 140 * MIN, move: -30 }, { at: AS_OF - 80 * MIN, move: null, noPrice: true }, {}, 'verify'));
  // Pumped +40% at +1h then dumped to -60% at +2h: a dodged dump, never a runner.
  store.saveMissedRunner(row(M.pumpDump, 'PND', AS_OF - 190 * MIN, { at: AS_OF - 130 * MIN, move: 40 }, { at: AS_OF - 70 * MIN, move: -60 }));
  // -40% at +1h before the watermark; +2h (-50%) only after it: dodged on every view.
  store.saveMissedRunner(row(M.early, 'ERLY', AS_OF - 100 * MIN, { at: AS_OF - 40 * MIN, move: -40 }, { at: AS_OF + 20 * MIN, move: -50 }, {}, 'trader'));
  // A drained pool printing +5000% / +9000%: bad data, listed nowhere.
  store.saveMissedRunner(row(M.drain, 'DRN', AS_OF - 210 * MIN, { at: AS_OF - 150 * MIN, move: 5000, reserve: 4 }, { at: AS_OF - 90 * MIN, move: 9000, reserve: 2 }, {}, 'verify'));
  // +60% / +90% held, but on a $300 pool: bad data (thin liquidity), listed nowhere.
  store.saveMissedRunner(row(M.thin, 'THN', AS_OF - 220 * MIN, { at: AS_OF - 160 * MIN, move: 60, reserve: 300 }, { at: AS_OF - 100 * MIN, move: 90, reserve: 300 }));
  // Skipped after the watermark: never on the delayed view.
  store.saveMissedRunner(row(M.lateSkip, 'LSKP', AS_OF + 10 * MIN, { at: null, move: null }, { at: null, move: null }));
  // Entered anyway within the episode: not a miss, never listed.
  store.saveMissedRunner(row(M.entered, 'ENTR', AS_OF - 150 * MIN, { at: AS_OF - 90 * MIN, move: 60 }, { at: null, move: null }, { enteredAt: AS_OF - 120 * MIN, isRunner: false }));
  return { cfg: makeCfg({ PAPER_START_USD: '1000' }), store, book: new MarkBook(':memory:') };
}

/** Every timestamp-like field in a payload, with its path. */
function timestamps(v: unknown, path = '$', out: [string, number][] = []): [string, number][] {
  if (Array.isArray(v)) v.forEach((x, i) => timestamps(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'number' && /(^at$|^t$|At$)/.test(k)) out.push([`${path}.${k}`, x]);
      else timestamps(x, `${path}.${k}`, out);
    }
  }
  return out;
}

/** The missed-runners card as the page renders it. */
async function renderMissed(view: DashboardView): Promise<{ missed: string; line: string }> {
  const r = await renderPage(view);
  return { missed: r.html('missed'), line: r.text('missedline') };
}

describe('missed runners card: 1h delay', () => {
  it('delayed view: only sustained winners are runners; dumps are dodged; bad prints and later checks are not listed', () => {
    const v = dashboardView(seeded(), NOW);
    const m = v.missedRunners;
    expect(v.asOf).toBe(AS_OF);

    // Two lists, never mixed. Runners: held +25% at +2h on a real pool. Dodged: worst drop first.
    expect(m.runnerRows.map((r) => r.mint)).toEqual([M.runner]);
    expect(m.dodgedRows.map((r) => r.mint)).toEqual([M.pumpDump, M.early, M.dodged]);
    expect(m.runnerRows.every((r) => r.outcome === 'missed_runner')).toBe(true);
    expect(m.dodgedRows.every((r) => r.outcome === 'dodged_dump')).toBe(true);
    const early = m.dodgedRows.find((r) => r.mint === M.early)!;
    expect(early.checks).toEqual([
      { offsetMin: 60, at: AS_OF - 40 * MIN, price: 0.6, movePct: -40, reserveUsd: 100_000 },
      { offsetMin: 120, at: null, price: null, movePct: null, reserveUsd: null },
    ]);

    // PART (+10% by the watermark) is pending; the +40% landing after the watermark is not checked at all.
    expect(m).toMatchObject({ checked: 7, runners: 1, dodged: 3, badData: 2, neutral: 0, pending: 1, runnerPct: 25, offsetsMin: [60, 120], minLiquidityUsd: 25_000 });
    expect(m.badDataBy).toEqual({ implausible_move: 1, thin_liquidity: 1 });
    expect(m.byReason).toEqual(
      expect.arrayContaining([
        { stage: 'cage', code: 'chart_dump', checked: 3, runners: 1, dodged: 1, badData: 1 },
        { stage: 'verify', code: 'skip', checked: 2, runners: 0, dodged: 1, badData: 1 },
      ]),
    );

    // Nothing after the watermark anywhere in the section: no skip, no check, no due time; bad prints never listed.
    const json = JSON.stringify(m);
    for (const mint of [M.lateMove, M.lateSkip, M.entered, M.drain, M.thin, M.partial]) expect(json).not.toContain(mint);
    expect(json).not.toContain('"movePct":50');
    expect(timestamps(m).filter(([, t]) => t > AS_OF)).toEqual([]);
  });

  it('live founder view at now shows the later checks and counts the later runners', () => {
    const v = dashboardView(seeded(), NOW, { delayMin: 0, founder: true });
    const m = v.missedRunners;
    expect(v.asOf).toBe(NOW);
    expect(m.runnerRows.map((r) => r.mint)).toEqual([M.runner, M.partial]);
    expect(m.runnerRows.find((r) => r.mint === M.partial)!.checks[1]).toEqual({ offsetMin: 120, at: AS_OF + 30 * MIN, price: 1.5, movePct: 50, reserveUsd: 100_000 });
    expect(m.dodgedRows.map((r) => r.mint)).toEqual([M.pumpDump, M.early, M.dodged]);
    expect(m).toMatchObject({ checked: 8, runners: 2, dodged: 3, badData: 2, pending: 1 });
    expect(JSON.stringify(m)).not.toContain(M.entered);
  });

  it('a later clock reveals the delayed rows once they are an hour old', () => {
    const m = dashboardView(seeded(), NOW + 31 * MIN).missedRunners;
    expect(m.runnerRows.map((r) => r.mint)).toEqual([M.runner, M.partial]);
    expect(m.runners).toBe(2);
  });
});

describe('missed runners card: page', () => {
  it('renders the counts, the by-reason table, and runners and dodged dumps as separate tables with CA, copy and links', async () => {
    const { missed, line } = await renderMissed(dashboardView(seeded(), NOW));
    expect(missed).toContain('Of <b class="num">7</b> checked skips: <b class="num up">1</b> missed runner (held ≥ +25% at +2h) · <b class="num down">3</b> dodged dumps (fell ≥ 25%: good skips) · <b class="num">2</b> bad data excluded');
    expect(missed).toContain('1 implausible jump');
    expect(missed).toContain('1 drained / thin pool');
    expect(missed).toContain('<th>Stage</th><th>Code</th>');
    // Three tables (reasons, runners, dodged) scroll inside the card under a sticky header; no rows behind a button.
    expect(missed.match(/<div class="mrwrap scroll"[^>]*><table class="mr"><thead>/g)).toHaveLength(3);
    expect(missed).not.toContain('data-more');
    expect(line).toBe('7 checked skips · last 24h');
    const [, afterRunners] = missed.split('id="h-runners"');
    const [runnersPart, dodgedPart] = afterRunners!.split('id="h-dodged"');
    expect(runnersPart).toContain('<span class="chip ok">Missed Runners</span>');
    expect(dodgedPart).toContain('<span class="chip no">Dodged Dumps · Good Skips</span>');
    // A dump is never under the Missed Runners heading; a runner is never under Dodged.
    expect(runnersPart).toContain(M.runner);
    for (const mint of [M.pumpDump, M.early, M.dodged]) expect(runnersPart).not.toContain(mint);
    expect(dodgedPart).not.toContain(M.runner);
    for (const mint of [M.runner, M.pumpDump, M.early, M.dodged]) {
      expect(missed).toContain(`<code class="ca" title="Contract address (mint)">${mint}</code>`);
      expect(missed).toContain(`data-copy="${mint}"`);
      expect(missed).toContain(`https://dexscreener.com/solana/${mint}`);
      expect(missed).toContain(`https://solscan.io/token/${mint}`);
    }
    for (const mint of [M.lateMove, M.drain, M.thin, M.partial]) expect(missed).not.toContain(mint);
    expect(missed).toContain('Copy CA');
    // +2h not taken by the watermark is a dash; taken with no price is "missed"; the runner shows its +2h pool.
    expect(missed).toContain('title="not taken by the watermark">–</span>');
    expect(missed).toContain('>missed</span>');
    expect(runnersPart).toContain('$100.0k');
    expect(dodgedPart).toContain('<span class="num down">−60.00%</span>');
    // Untrusted detail is escaped (cell text and tooltip).
    expect(missed).toContain('&lt;b&gt;not html&lt;/b&gt;');
    expect(missed).not.toContain('<b>not html</b>');
    expect(missed).toContain('Hindsight only: never loosens a cage rail. Moves are sampled at +1h/+2h from CoinGecko onchain prices.');
    expect(missed).toContain('with a pool of at least $25.0k at +2h; any jump over +1,000% or a frozen price is bad data, not a runner.');
    expect(page(false)).toContain('Missed Runners &amp; Dodged Dumps');
    expect(page(false)).toContain('Powered by CoinGecko API');
  });

  it('with no sustained runner the Missed Runners table says so instead of showing dumps', async () => {
    const store = new Store(':memory:');
    store.saveMissedRunner(row(M.pumpDump, 'PND', AS_OF - 190 * MIN, { at: AS_OF - 130 * MIN, move: 40 }, { at: AS_OF - 70 * MIN, move: -60 }));
    const v = dashboardView({ cfg: makeCfg({}), store, book: new MarkBook(':memory:') }, NOW);
    const { missed } = await renderMissed(v);
    expect(missed.split('id="h-dodged"')[0]).toContain('No sustained runner in this window');
    expect(missed.split('id="h-dodged"')[0]).not.toContain(M.pumpDump);
    expect(missed.split('id="h-dodged"')[1]).toContain(M.pumpDump);
  });

  it('a read-only DB without the tracker table renders the honest empty state, without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-mr-'));
    try {
      const file = join(dir, 'old.db');
      const old = new Store(file);
      old.db.exec('DROP TABLE missed_runners;');
      old.db.close();
      const ro = new Store(file, { readOnly: true });
      const v = dashboardView({ cfg: makeCfg({}), store: ro, book: new MarkBook(':memory:') }, NOW);
      expect(v.missedRunners).toMatchObject({ tracked: 0, checked: 0, runners: 0, dodged: 0, byReason: [], runnerRows: [], dodgedRows: [] });
      const { missed } = await renderMissed(v);
      expect(missed).toContain('Tracking starts after the next swarm restart; no checks yet.');
      expect(missed).toContain('Hindsight only');
      ro.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an empty table renders the same empty state', async () => {
    const v = dashboardView({ cfg: makeCfg({}), store: new Store(':memory:'), book: new MarkBook(':memory:') }, NOW);
    expect((await renderMissed(v)).missed).toContain('Tracking starts after the next swarm restart; no checks yet.');
  });
});
