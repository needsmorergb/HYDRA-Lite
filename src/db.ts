import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Candidate, CageVerdict, Position, Proposal } from './types.js';

// One SQLite file holds everything. JSON columns keep the schema small.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
  score REAL NOT NULL, updated_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS candidates_status ON candidates(status, updated_at);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS verdicts (
  proposal_id TEXT PRIMARY KEY, allowed INTEGER NOT NULL, code TEXT NOT NULL, created_at INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS positions (
  id TEXT PRIMARY KEY, status TEXT NOT NULL, mode TEXT NOT NULL, opened_at INTEGER NOT NULL,
  closed_at INTEGER, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, unit TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS api_calls (
  day TEXT NOT NULL, endpoint TEXT NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (day, endpoint)
);
`;

export class Store {
  readonly db: DatabaseSync;

  /** `readOnly` opens an existing file without any write (no WAL pragma, no schema): for viewers beside a running swarm. */
  constructor(path: string, opts: { readOnly?: boolean } = {}) {
    if (opts.readOnly) {
      this.db = new DatabaseSync(path, { readOnly: true });
      return;
    }
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  // --- candidates -------------------------------------------------------
  upsertCandidate(c: Candidate): void {
    this.db
      .prepare(
        `INSERT INTO candidates (id, kind, status, source, score, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, status=excluded.status, source=excluded.source,
           score=excluded.score, updated_at=excluded.updated_at, body=excluded.body`,
      )
      .run(c.id, c.kind, c.status, c.source, c.score, c.updatedAt, JSON.stringify(c));
  }

  getCandidate(id: string): Candidate | null {
    const row = this.db.prepare('SELECT body FROM candidates WHERE id = ?').get(id) as { body: string } | undefined;
    return row ? (JSON.parse(row.body) as Candidate) : null;
  }

  listCandidates(opts: { status?: Candidate['status']; kind?: Candidate['kind']; sinceMs?: number; limit?: number } = {}): Candidate[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (opts.status) (where.push('status = ?'), args.push(opts.status));
    if (opts.kind) (where.push('kind = ?'), args.push(opts.kind));
    if (opts.sinceMs) (where.push('updated_at >= ?'), args.push(opts.sinceMs));
    const sql = `SELECT body FROM candidates ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY score DESC, updated_at DESC LIMIT ?`;
    args.push(opts.limit ?? 50);
    return (this.db.prepare(sql).all(...args) as { body: string }[]).map((r) => JSON.parse(r.body) as Candidate);
  }

  // --- proposals + verdicts --------------------------------------------
  addProposal(p: Proposal): void {
    this.db.prepare('INSERT INTO proposals (id, created_at, body) VALUES (?, ?, ?)').run(p.id, p.createdAt, JSON.stringify(p));
  }

  addVerdict(v: CageVerdict): void {
    this.db
      .prepare('INSERT INTO verdicts (proposal_id, allowed, code, created_at, body) VALUES (?, ?, ?, ?, ?)')
      .run(v.proposalId, v.allowed ? 1 : 0, v.code, Date.now(), JSON.stringify(v));
  }

  /** Newest proposals with their verdicts. With `asOf`, only rows written at or before it (a later verdict reads as none). */
  recentDecisions(limit = 50, asOf = Number.MAX_SAFE_INTEGER): { proposal: Proposal; verdict: CageVerdict | null }[] {
    const rows = this.db
      .prepare(
        `SELECT p.body AS p, v.body AS v FROM proposals p
         LEFT JOIN verdicts v ON v.proposal_id = p.id AND v.created_at <= ?
         WHERE p.created_at <= ? ORDER BY p.created_at DESC LIMIT ?`,
      )
      .all(asOf, asOf, limit) as { p: string; v: string | null }[];
    return rows.map((r) => ({ proposal: JSON.parse(r.p) as Proposal, verdict: r.v ? (JSON.parse(r.v) as CageVerdict) : null }));
  }

  // --- positions --------------------------------------------------------
  savePosition(p: Position): void {
    this.db
      .prepare(
        `INSERT INTO positions (id, status, mode, opened_at, closed_at, body) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status=excluded.status, closed_at=excluded.closed_at, body=excluded.body`,
      )
      .run(p.id, p.status, p.mode, p.openedAt, p.closedAt, JSON.stringify(p));
  }

  listPositions(status?: Position['status'], limit = 200): Position[] {
    const rows = (
      status
        ? this.db.prepare('SELECT body FROM positions WHERE status = ? ORDER BY opened_at DESC LIMIT ?').all(status, limit)
        : this.db.prepare('SELECT body FROM positions ORDER BY opened_at DESC LIMIT ?').all(limit)
    ) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Position);
  }

  /** Realized P&L of positions closed since `sinceMs` (for the daily loss halt). */
  realizedPnlSince(sinceMs: number, mode?: Position['mode']): number {
    return this.listPositions('closed', 10_000)
      .filter((p) => (p.closedAt ?? 0) >= sinceMs && (!mode || p.mode === mode))
      .reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
  }

  // --- events (activity feed) ------------------------------------------
  event(unit: string, kind: string, body: unknown): void {
    this.db.prepare('INSERT INTO events (at, unit, kind, body) VALUES (?, ?, ?, ?)').run(Date.now(), unit, kind, JSON.stringify(body));
  }

  recentEvents(limit = 100, asOf = Number.MAX_SAFE_INTEGER): { at: number; unit: string; kind: string; body: unknown }[] {
    const rows = this.db.prepare('SELECT at, unit, kind, body FROM events WHERE at <= ? ORDER BY id DESC LIMIT ?').all(asOf, limit) as {
      at: number;
      unit: string;
      kind: string;
      body: string;
    }[];
    return rows.map((r) => ({ ...r, body: JSON.parse(r.body) }));
  }

  /** Event counts per unit/kind written at or before `asOf`, and the first event time (the run start). */
  eventCounts(asOf = Number.MAX_SAFE_INTEGER): { counts: { unit: string; kind: string; n: number }[]; firstAt: number | null } {
    const counts = this.db
      .prepare('SELECT unit, kind, COUNT(*) AS n FROM events WHERE at <= ? GROUP BY unit, kind')
      .all(asOf) as { unit: string; kind: string; n: number }[];
    const first = this.db.prepare('SELECT MIN(at) AS t FROM events').get() as { t: number | null };
    return { counts, firstAt: first.t };
  }

  /** Candidates first seen at or before `asOf`, per kind (firstSeenAt never changes after the first upsert). */
  candidatesFound(asOf = Number.MAX_SAFE_INTEGER): Record<string, number> {
    const rows = this.db
      .prepare(`SELECT kind, COUNT(*) AS n FROM candidates WHERE json_extract(body, '$.firstSeenAt') <= ? GROUP BY kind`)
      .all(asOf) as { kind: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
  }

  // --- CoinGecko call accounting ---------------------------------------
  countCall(endpoint: string): void {
    const day = new Date().toISOString().slice(0, 10);
    this.db
      .prepare(
        `INSERT INTO api_calls (day, endpoint, calls) VALUES (?, ?, 1)
         ON CONFLICT(day, endpoint) DO UPDATE SET calls = calls + 1`,
      )
      .run(day, endpoint);
  }

  callsToday(): { endpoint: string; calls: number }[] {
    const day = new Date().toISOString().slice(0, 10);
    return this.db.prepare('SELECT endpoint, calls FROM api_calls WHERE day = ? ORDER BY calls DESC').all(day) as {
      endpoint: string;
      calls: number;
    }[];
  }
}
