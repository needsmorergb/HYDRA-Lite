import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/db.js';
import {
  backupSqlite, buildReport, callsInWindow, gatherReport, MANUAL_EXIT, maxDrawdown, renderMarkdown, reportWindow, runLogStats, verdictCounts,
} from '../../src/report.js';
import type { CageVerdict, Position, Proposal } from '../../src/types.js';
import { MarkBook } from '../../src/web/markbook.js';
import { cand, pos } from '../trader/helpers.js';

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.parse('2026-12-10T06:00:00Z');
const START = new Date(T0).toISOString();

/** A closed paper trade: $50 at entry 1, so pnlUsd is the whole move. */
function closed(store: Store, o: { id: string; openedAt: number; closedAt: number; pnlUsd: number; exit?: string; kind?: Position['kind'] }): Position {
  const p = pos({
    id: o.id,
    kind: o.kind ?? 'spot',
    status: 'closed',
    openedAt: o.openedAt,
    closedAt: o.closedAt,
    exitPrice: 1 + o.pnlUsd / 50,
    exitReason: o.exit ?? (o.pnlUsd > 0 ? 'take_profit' : 'stop_loss'),
    pnlUsd: o.pnlUsd,
  });
  store.savePosition(p);
  return p;
}

function report(store: Store, now: number, book: MarkBook | null = null) {
  return buildReport(gatherReport(store, book, { window: reportWindow(START, 24, now), startUsd: 1000, runLogText: null, sources: { db: ':memory:', dashboardDb: null, runLog: null } }));
}

describe('maxDrawdown', () => {
  it('is zero when every close is a win', () => {
    const d = maxDrawdown(1000, [
      { closedAt: 2, pnlUsd: 3 },
      { closedAt: 1, pnlUsd: 5 },
    ]);
    expect(d).toMatchObject({ maxUsd: 0, maxPct: 0 });
  });

  it('keeps the deepest drop after the curve recovers to a new high', () => {
    // 1000 -> 1010 (peak) -> 980 -> 975 (trough, -35) -> 1025 (new peak) -> 1015 (-10)
    const d = maxDrawdown(1000, [
      { closedAt: 5, pnlUsd: -10 },
      { closedAt: 1, pnlUsd: 10 },
      { closedAt: 2, pnlUsd: -30 },
      { closedAt: 3, pnlUsd: -5 },
      { closedAt: 4, pnlUsd: 50 },
    ]);
    expect(d.maxUsd).toBe(35);
    expect(d.maxPct).toBeCloseTo((35 / 1010) * 100, 3);
    expect(d).toMatchObject({ peakUsd: 1010, troughUsd: 975, peakAt: 1, troughAt: 3 });
  });

  it('counts a drop from the start balance before any win', () => {
    const d = maxDrawdown(1000, [{ closedAt: 1, pnlUsd: -20 }]);
    expect(d).toMatchObject({ maxUsd: 20, maxPct: 2, peakUsd: 1000, troughUsd: 980, peakAt: null });
  });
});

describe('24h cutoff', () => {
  it('excludes a close after the end from realized, counts it open, and ignores an entry after the end', () => {
    const store = new Store(':memory:');
    const book = new MarkBook(':memory:');
    closed(store, { id: 'a', openedAt: T0 + H, closedAt: T0 + 2 * H, pnlUsd: 4 });
    closed(store, { id: 'b', openedAt: T0 + 20 * H, closedAt: T0 + 25 * H, pnlUsd: -3 });
    closed(store, { id: 'c', openedAt: T0 + 26 * H, closedAt: T0 + 27 * H, pnlUsd: 9 });
    book.record(T0 + 23 * H, 1, new Map([['b', 1.1]]), []);
    book.record(T0 + 24.5 * H, 1, new Map([['b', 2]]), []); // after the end: never used

    const r = report(store, T0 + 30 * H, book);
    expect(r.status).toBe('FINAL');
    expect(r.window.cutoff).toBe(T0 + 24 * H);
    expect(r.headline.all).toMatchObject({ trades: 1, wins: 1, realizedUsd: 4 });
    expect(r.account).toMatchObject({ realizedUsd: 4, cashUsd: 954, openCostUsd: 50 });
    expect(r.open.map((p) => p.id)).toEqual(['b']);
    expect(r.open[0]).toMatchObject({ closedAfterCutoff: true, mark: { price: 1.1, source: 'markbook', ageMin: 60 } });
    expect(r.account.unrealizedUsd).toBeCloseTo(5, 6);
    expect(r.account.equityUsd).toBeCloseTo(1009, 6);
  });

  it('caps an unfinished run at now, marks it partial, and falls back to the candidate price', () => {
    const store = new Store(':memory:');
    store.upsertCandidate(cand({ priceUsd: 0.9, updatedAt: T0 + 9 * H }));
    store.savePosition(pos({ id: 'o', openedAt: T0 + 8 * H }));
    const r = report(store, T0 + 10 * H);
    expect(r.status).toBe('PARTIAL (run in progress)');
    expect(r.window.cutoff).toBe(T0 + 10 * H);
    expect(r.open[0]).toMatchObject({ mark: { price: 0.9, source: 'candidate', ageMin: 60 } });
    expect(r.account.unrealizedUsd).toBeCloseTo(-5, 6);
    expect(renderMarkdown(r)).toContain('PARTIAL (run in progress)');
  });
});

describe('manual cleanup split', () => {
  it('reports every headline metric with and without manual_farm_cleanup exits', () => {
    const store = new Store(':memory:');
    closed(store, { id: 'w', openedAt: T0 + H, closedAt: T0 + 2 * H, pnlUsd: 4 });
    closed(store, { id: 'l', openedAt: T0 + H, closedAt: T0 + 3 * H, pnlUsd: -3 });
    closed(store, { id: 'm1', openedAt: T0 + H, closedAt: T0 + 4 * H, pnlUsd: 1, exit: MANUAL_EXIT });
    closed(store, { id: 'm2', openedAt: T0 + H, closedAt: T0 + 4 * H, pnlUsd: 0.5, exit: MANUAL_EXIT });
    closed(store, { id: 'm3', openedAt: T0 + H, closedAt: T0 + 4 * H, pnlUsd: 0.5, exit: MANUAL_EXIT });
    const r = report(store, T0 + 30 * H);
    expect(r.headline.all).toMatchObject({ trades: 5, wins: 4, losses: 1, realizedUsd: 3, profitFactor: 2, winRate: 0.8 });
    expect(r.headline.exclManual).toMatchObject({ trades: 2, wins: 1, losses: 1, realizedUsd: 1, profitFactor: 1.33, winRate: 0.5, expectancyUsd: 0.5 });
    expect(r.headline.manual).toMatchObject({ trades: 3, realizedUsd: 2 });
    expect(r.headline.all.equityUsd - r.headline.exclManual.equityUsd).toBeCloseTo(2, 6);
    expect(r.headline.exclManual.drawdown.maxUsd).toBe(3);
    expect(r.byExit.find((e) => e.exit === MANUAL_EXIT)).toMatchObject({ trades: 3, pnlUsd: 2 });
    expect(r.byExit.find((e) => e.exit === 'trader')).toBeUndefined();
    expect(r.byMarket.find((m) => m.market === 'perp')).toMatchObject({ trades: 0, realizedUsd: 0, openAtCutoff: 0 });
    expect(r.byMarket.find((m) => m.market === 'spot')).toMatchObject({ trades: 5, realizedUsd: 3, realizedExclManualUsd: 1 });
  });
});

describe('cage refusals in the window', () => {
  const prop = (id: string, createdAt: number, action: Proposal['action'] = 'enter'): Proposal => ({
    id, candidateId: 'spot:X', action, side: 'long', sizeUsd: 50, reason: 'r', positionId: null, createdAt,
  });
  const v = (id: string, allowed: boolean, code: string): CageVerdict => ({ proposalId: id, allowed, code, detail: '', sizeUsd: 50 });

  it('counts refusals by code for proposals created inside the window only', () => {
    const c = verdictCounts(
      [
        { proposal: prop('before', T0 - MIN), verdict: v('before', false, 'max_positions') },
        { proposal: prop('a', T0 + H), verdict: v('a', false, 'max_positions') },
        { proposal: prop('b', T0 + 2 * H), verdict: v('b', false, 'max_positions') },
        { proposal: prop('c', T0 + 3 * H), verdict: v('c', false, 'chart_bleed') },
        { proposal: prop('d', T0 + 4 * H), verdict: v('d', true, 'ok') },
        { proposal: prop('e', T0 + 5 * H, 'exit'), verdict: v('e', true, 'exit_ok') },
        { proposal: prop('f', T0 + 6 * H), verdict: null },
        { proposal: prop('after', T0 + 25 * H), verdict: v('after', false, 'chart_bleed') },
      ],
      T0,
      T0 + 24 * H,
    );
    expect(c.refused).toEqual([
      { code: 'max_positions', n: 2 },
      { code: 'chart_bleed', n: 1 },
    ]);
    expect(c).toMatchObject({ proposals: 6, refusedTotal: 3, allowedEntries: 1, allowedExits: 1, noVerdict: 1 });
  });

  it('reads verdicts from the store as of the cutoff', () => {
    const store = new Store(':memory:');
    const now = Date.now();
    const start = new Date(now - 2 * H).toISOString();
    store.addProposal(prop('old', now - 3 * H));
    store.addVerdict(v('old', false, 'stale_candidate'));
    store.addProposal(prop('in', now - H));
    store.addVerdict(v('in', false, 'chart_farm'));
    const r = buildReport(
      gatherReport(store, null, { window: reportWindow(start, 24, now + 1000), startUsd: 1000, runLogText: null, sources: { db: ':memory:', dashboardDb: null, runLog: null } }),
    );
    expect(r.verdicts.refused).toEqual([{ code: 'chart_farm', n: 1 }]);
  });
});

describe('CoinGecko calls in the window', () => {
  const rows = [
    { day: '2026-12-10', endpoint: '/derivatives', calls: 100 },
    { day: '2026-12-11', endpoint: '/derivatives', calls: 40 },
  ];
  const base = { startMs: T0, dayRows: rows, startSnap: null, endSnap: null };

  it('is exact when the store starts after the window start and the cutoff is now', () => {
    const c = callsInWindow({ ...base, cutoffMs: T0 + 20 * H, nowMs: T0 + 20 * H, storeFirstAt: T0 + 1000 });
    expect(c).toMatchObject({ method: 'exact', total: 140 });
  });

  it('subtracts the end-day snapshot for a finished window', () => {
    const endSnap = { at: T0 + 24 * H - 5 * MIN, day: '2026-12-11', rows: [{ endpoint: '/derivatives', calls: 30 }] };
    const c = callsInWindow({ ...base, cutoffMs: T0 + 24 * H, nowMs: T0 + 30 * H, storeFirstAt: T0 + 1000, endSnap });
    expect(c).toMatchObject({ method: 'snapshot', total: 130 });
  });

  it('falls back to per-day buckets without a timestamped edge', () => {
    const c = callsInWindow({ ...base, cutoffMs: T0 + 24 * H, nowMs: T0 + 30 * H, storeFirstAt: T0 - H });
    expect(c.method).toBe('day_buckets');
    expect(c.total).toBe(140);
    expect(c.notes[0]).toMatch(/do not align/);
  });
});

describe('run.log restarts', () => {
  it('counts starts in the window and the longest silence', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const log = [
      `${iso(T0 - H)} [main] Hydra-lite starting: mode=paper`,
      `${iso(T0 + 1000)} [main] Hydra-lite starting: mode=paper`,
      '(node:1) ExperimentalWarning: SQLite is an experimental feature',
      `${iso(T0 + H)} [trader] tick`,
      `${iso(T0 + 3 * H)} [main] Hydra-lite starting: mode=paper`,
      `${iso(T0 + 3 * H + MIN)} [trader] tick`,
    ].join('\n');
    const s = runLogStats(log, T0, T0 + 24 * H);
    expect(s).toMatchObject({ starts: 2, restarts: 1, longestGap: { from: T0 + H, to: T0 + 3 * H, minutes: 120 } });
    expect(s.startTimes[1]).toEqual({ at: T0 + 3 * H, downtimeSec: 7200 });
  });
});

describe('online backup', () => {
  let dir = '';
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  it('copies a WAL database that is still open for writing and checks the copy', async () => {
    dir = mkdtempSync(join(tmpdir(), 'hl-report-'));
    const live = new Store(join(dir, 'live.db'));
    live.savePosition(pos({ id: 'x' }));
    live.event('main', 'start', {});
    const b = await backupSqlite(join(dir, 'live.db'), join(dir, 'backups', 'copy.db'), ['positions', 'events', 'verdicts', 'missing']);
    live.savePosition(pos({ id: 'y' })); // the writer keeps going
    expect(b).toMatchObject({ method: 'backup_api', integrity: 'ok', counts: { positions: 1, events: 1, verdicts: 0 } });
    expect(b.bytes).toBeGreaterThan(0);
    live.db.close();
  });
});
