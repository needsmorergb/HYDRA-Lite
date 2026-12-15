import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/db.js';
import type { MissedRunner, MissStage } from '../../src/learning/counterfactual.js';
import { MarkBook } from '../../src/web/markbook.js';
import { PAGE } from '../../src/web/page.js';
import { dashboardView, type DashboardView } from '../../src/web/view.js';
import { makeCfg } from '../trader/helpers.js';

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
};

type Check = { at: number | null; move: number | null; noPrice?: boolean };

/** A tracked skip with a base of 1.0 and its two checks as given (`at` null = not taken yet). */
function row(mint: string, symbol: string, skipAt: number, c1: Check, c2: Check, over: Partial<MissedRunner> = {}, stage: MissStage = 'cage'): MissedRunner {
  const check = (offsetMin: number, c: Check) => ({
    offsetMin,
    dueAt: skipAt + offsetMin * MIN,
    at: c.at,
    price: c.at == null || c.noPrice ? null : 1 + (c.move ?? 0) / 100,
    movePct: c.at == null || c.noPrice ? null : c.move,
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
  // Fell 30% then 40%, the +2h check taken with no price: dodged.
  store.saveMissedRunner(row(M.dodged, 'DODG', AS_OF - 200 * MIN, { at: AS_OF - 140 * MIN, move: -30 }, { at: AS_OF - 80 * MIN, move: null, noPrice: true }, {}, 'verify'));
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

/**
 * Runs the page's own script against `view` with a stub DOM and returns what it wrote into #missed. Every element is
 * a permissive stub (any property or call works); ids keep their element so innerHTML can be read back.
 */
async function renderPage(view: DashboardView): Promise<{ missed: string; line: string }> {
  const stub = (): unknown => {
    const props: Record<string | symbol, unknown> = { textContent: '', innerHTML: '', dataset: {}, hidden: false, open: false };
    return new Proxy(function () {}, {
      get: (_t, p) => (p === Symbol.toPrimitive ? () => '' : p in props ? props[p] : (props[p] = stub())),
      set: (_t, p, v) => ((props[p] = v), true),
      apply: () => stub(),
    });
  };
  const els = new Map<string, { innerHTML: string; textContent: string }>();
  const document = {
    hidden: false,
    body: stub(),
    getElementById: (id: string) => els.get(id) ?? (els.set(id, stub() as never), els.get(id)),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => stub(),
  };
  const script = PAGE.slice(PAGE.indexOf('<script>') + '<script>'.length, PAGE.lastIndexOf('</script>'));
  const payload = JSON.parse(JSON.stringify(view));
  const errors: unknown[] = [];
  runInNewContext(script, {
    document,
    location: { search: '', pathname: '/' },
    history: { replaceState: () => {} },
    navigator: {},
    URLSearchParams,
    matchMedia: () => ({ matches: false }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async () => ({ ok: true, json: async () => payload }),
    console: { ...console, error: (e: unknown) => errors.push(e) },
  });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  const missed = els.get('missed')?.innerHTML ?? '';
  if (!missed) throw new Error(`the page did not render the card (render threw?) ${errors.join(' ')}`);
  return { missed, line: els.get('missedline')?.textContent ?? '' };
}

describe('missed runners card: 1h delay', () => {
  it('delayed view: a check taken after now - 60m is not shown, and a move known only after it is not counted', () => {
    const v = dashboardView(seeded(), NOW);
    const m = v.missedRunners;
    expect(v.asOf).toBe(AS_OF);

    // Listed: priced by the watermark, not entered; runners first, then best move.
    expect(m.rows.map((r) => r.mint)).toEqual([M.runner, M.partial, M.dodged]);
    const partial = m.rows.find((r) => r.mint === M.partial)!;
    expect(partial.checks).toEqual([
      { offsetMin: 60, at: AS_OF - 30 * MIN, price: 1.1, movePct: 10 },
      { offsetMin: 120, at: null, price: null, movePct: null },
    ]);
    expect(partial).toMatchObject({ maxMovePct: 10, isRunner: false });

    // The +40% at +1h that landed after the watermark: not a runner, not checked, not listed.
    expect(m).toMatchObject({ checked: 3, runners: 1, dodged: 1, runnerPct: 25, offsetsMin: [60, 120] });
    expect(m.byReason).toEqual(
      expect.arrayContaining([
        { stage: 'cage', code: 'chart_dump', checked: 1, runners: 1, dodged: 0 },
        { stage: 'trader', code: 'skip', checked: 1, runners: 0, dodged: 0 },
        { stage: 'verify', code: 'skip', checked: 1, runners: 0, dodged: 1 },
      ]),
    );

    // Nothing after the watermark anywhere in the section: no skip, no check, no due time.
    const json = JSON.stringify(m);
    for (const mint of [M.lateMove, M.lateSkip, M.entered]) expect(json).not.toContain(mint);
    expect(json).not.toContain('"movePct":50');
    expect(timestamps(m).filter(([, t]) => t > AS_OF)).toEqual([]);
  });

  it('live founder view at now shows the later checks and counts the later runners', () => {
    const v = dashboardView(seeded(), NOW, { delayMin: 0, founder: true });
    const m = v.missedRunners;
    expect(v.asOf).toBe(NOW);
    expect(m.rows.map((r) => r.mint)).toEqual([M.runner, M.partial, M.lateMove, M.dodged]);
    expect(m.rows.find((r) => r.mint === M.partial)).toMatchObject({ maxMovePct: 50, isRunner: true });
    expect(m.rows.find((r) => r.mint === M.partial)!.checks[1]).toEqual({ offsetMin: 120, at: AS_OF + 30 * MIN, price: 1.5, movePct: 50 });
    expect(m).toMatchObject({ checked: 4, runners: 3, dodged: 1 });
    expect(JSON.stringify(m)).not.toContain(M.entered);
  });

  it('a later clock reveals the delayed rows once they are an hour old', () => {
    const m = dashboardView(seeded(), NOW + 31 * MIN).missedRunners;
    expect(m.rows.find((r) => r.mint === M.partial)).toMatchObject({ maxMovePct: 50, isRunner: true });
    expect(m.runners).toBe(3);
  });
});

describe('missed runners card: page', () => {
  it('renders the summary, the by-reason table, and each row with the full CA, copy and both links', async () => {
    const { missed, line } = await renderPage(dashboardView(seeded(), NOW));
    expect(missed).toContain('1</b> of <b class="num">3</b> checked skips ran ≥ +25% within 2 h; <b class="num">1</b> dodged a ≥ 25% drop');
    expect(missed).toContain('<th>Stage</th><th>Code</th>');
    expect(line).toBe('3 checked skips · last 24h');
    for (const mint of [M.runner, M.partial, M.dodged]) {
      expect(missed).toContain(`<code class="ca" title="Contract address (mint)">${mint}</code>`);
      expect(missed).toContain(`data-copy="${mint}"`);
      expect(missed).toContain(`https://dexscreener.com/solana/${mint}`);
      expect(missed).toContain(`https://solscan.io/token/${mint}`);
    }
    expect(missed).toContain('Copy CA');
    expect(missed).not.toContain(M.lateMove);
    // +2h not taken by the watermark is a dash; taken with no price is "missed"; the runner gets its badge.
    expect(missed).toContain('title="not taken by the watermark">–</span>');
    expect(missed).toContain('>missed</span>');
    expect(missed).toContain('<span class="chip ok">Runner</span>');
    expect(missed).toContain('<span class="chip no">Dodged</span>');
    // Untrusted detail is escaped (cell text and tooltip).
    expect(missed).toContain('&lt;b&gt;not html&lt;/b&gt;');
    expect(missed).not.toContain('<b>not html</b>');
    expect(missed).toContain('Hindsight only: never loosens a cage rail. Moves are sampled at +1h/+2h from CoinGecko onchain prices.');
    expect(PAGE).toContain('Missed Runners &amp; Why Skipped');
    expect(PAGE).toContain('Data by CoinGecko API');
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
      expect(v.missedRunners).toMatchObject({ tracked: 0, checked: 0, runners: 0, dodged: 0, byReason: [], rows: [] });
      const { missed } = await renderPage(v);
      expect(missed).toContain('Tracking starts after the next swarm restart; no checks yet.');
      expect(missed).toContain('Hindsight only');
      ro.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an empty table renders the same empty state', async () => {
    const v = dashboardView({ cfg: makeCfg({}), store: new Store(':memory:'), book: new MarkBook(':memory:') }, NOW);
    expect((await renderPage(v)).missed).toContain('Tracking starts after the next swarm restart; no checks yet.');
  });
});
