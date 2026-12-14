import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { positionsAt } from '../account.js';
import { normalizePath } from '../coingecko/client.js';
import type { Ctx } from '../context.js';
import { markPositions } from '../exits/marks.js';

/**
 * Timestamped history the swarm's own tables don't keep: price marks of open positions and CoinGecko call totals.
 * The dashboard records a row set every few minutes and shows only rows at or before its delayed watermark.
 * It lives in its own file so a viewer never writes to the swarm's database.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS mark_snapshots (at INTEGER NOT NULL, position_id TEXT NOT NULL, price REAL NOT NULL);
CREATE INDEX IF NOT EXISTS mark_snapshots_at ON mark_snapshots(at);
CREATE TABLE IF NOT EXISTS api_snapshots (at INTEGER NOT NULL, day TEXT NOT NULL, endpoint TEXT NOT NULL, calls INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS api_snapshots_at ON api_snapshots(at);
CREATE TABLE IF NOT EXISTS snapshot_runs (at INTEGER PRIMARY KEY, open_positions INTEGER NOT NULL, marked INTEGER NOT NULL);
`;

export interface MarkSnapshot {
  at: number;
  prices: Map<string, number>;
}

/** Call totals merged per normalized endpoint, largest first (rows counted before the normalizer collapsed address lists). */
export function mergeCalls(rows: { endpoint: string; calls: number }[]): { endpoint: string; calls: number }[] {
  const merged = new Map<string, number>();
  for (const r of rows) {
    const k = normalizePath(r.endpoint);
    merged.set(k, (merged.get(k) ?? 0) + r.calls);
  }
  return [...merged].map(([endpoint, calls]) => ({ endpoint, calls })).sort((a, b) => b.calls - a.calls);
}

export class MarkBook {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  record(at: number, openPositions: number, marks: Map<string, number>, calls: { endpoint: string; calls: number }[]): void {
    const day = new Date(at).toISOString().slice(0, 10);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('INSERT OR REPLACE INTO snapshot_runs (at, open_positions, marked) VALUES (?, ?, ?)').run(at, openPositions, marks.size);
      const m = this.db.prepare('INSERT INTO mark_snapshots (at, position_id, price) VALUES (?, ?, ?)');
      for (const [id, price] of marks) m.run(at, id, price);
      const a = this.db.prepare('INSERT INTO api_snapshots (at, day, endpoint, calls) VALUES (?, ?, ?, ?)');
      for (const c of calls) a.run(at, day, c.endpoint, c.calls);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Every snapshot taken at or before `asOf`, oldest first. */
  snapshotsUpTo(asOf: number): MarkSnapshot[] {
    const runs = this.db.prepare('SELECT at FROM snapshot_runs WHERE at <= ? ORDER BY at').all(asOf) as { at: number }[];
    const rows = this.db.prepare('SELECT at, position_id, price FROM mark_snapshots WHERE at <= ?').all(asOf) as {
      at: number;
      position_id: string;
      price: number;
    }[];
    const byAt = new Map<number, Map<string, number>>(runs.map((r) => [r.at, new Map()]));
    for (const r of rows) byAt.get(r.at)?.set(r.position_id, r.price);
    return runs.map((r) => ({ at: r.at, prices: byAt.get(r.at)! }));
  }

  /** CoinGecko call totals per endpoint from the newest snapshot at or before `asOf` (that snapshot's UTC day). */
  callsAt(asOf: number): { at: number; day: string; rows: { endpoint: string; calls: number }[] } | null {
    const last = this.db.prepare('SELECT MAX(at) AS at FROM api_snapshots WHERE at <= ?').get(asOf) as { at: number | null };
    if (last.at == null) return null;
    const rows = this.db.prepare('SELECT day, endpoint, calls FROM api_snapshots WHERE at = ? ORDER BY calls DESC').all(last.at) as {
      day: string;
      endpoint: string;
      calls: number;
    }[];
    return { at: last.at, day: rows[0]?.day ?? '', rows: rows.map(({ endpoint, calls }) => ({ endpoint, calls })) };
  }

  firstSnapshotAt(): number | null {
    return (this.db.prepare('SELECT MIN(at) AS at FROM snapshot_runs').get() as { at: number | null }).at;
  }
}

/**
 * One recorder tick: mark the positions open right now through the one marking path, and copy today's call totals.
 * Failures are logged, never thrown: the store may be read-only, so the runner must not try to write an error event.
 */
export async function recordSnapshot(ctx: Ctx, book: MarkBook, now = Date.now()): Promise<void> {
  try {
    const open = positionsAt(ctx.store).filter((p) => p.status === 'open');
    const marks = open.length ? await markPositions(ctx, open, 'exits') : new Map<string, number>();
    book.record(now, open.length, marks, mergeCalls(ctx.store.callsToday()));
  } catch (err) {
    ctx.log('dashboard', `snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
