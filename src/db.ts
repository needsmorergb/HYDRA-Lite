import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MissedRunner } from './learning/counterfactual.js';
import type { LearningRun, Lesson } from './learning/types.js';
import { OHLCV_PREFIX } from './scouts/candles.js';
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
CREATE TABLE IF NOT EXISTS learning_lessons (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  retired_at INTEGER, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS learning_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, trigger TEXT NOT NULL, closed_seen INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS learning_runs_at ON learning_runs(at);
CREATE INDEX IF NOT EXISTS events_kind ON events(unit, kind, at);
CREATE TABLE IF NOT EXISTS missed_runners (
  id TEXT PRIMARY KEY, mint TEXT NOT NULL, skip_at INTEGER NOT NULL, checked_at INTEGER, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS missed_runners_mint ON missed_runners(mint, skip_at);
CREATE INDEX IF NOT EXISTS missed_runners_skip ON missed_runners(skip_at);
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
  /**
   * Scouts rewrite whole candidates; candle rows (`ohlcv.*`, written by the pre-entry candle check) are not theirs, so a
   * rewrite that brings none keeps the stored ones. Their own `ohlcv.fetched_at` row still decides when they refresh.
   */
  upsertCandidate(c: Candidate): void {
    if (!c.evidence.some((e) => e.field.startsWith(OHLCV_PREFIX))) {
      const kept = this.getCandidate(c.id)?.evidence.filter((e) => e.field.startsWith(OHLCV_PREFIX)) ?? [];
      if (kept.length) c = { ...c, evidence: [...c.evidence, ...kept] };
    }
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

  /** The first cage refusal with `code` on this candidate (its mint), or null. Oldest first: when it was first flagged. */
  firstRefusal(candidateId: string, code: string): { at: number; detail: string } | null {
    const row = this.db
      .prepare(
        `SELECT v.created_at AS at, v.body AS v FROM verdicts v JOIN proposals p ON p.id = v.proposal_id
         WHERE v.allowed = 0 AND v.code = ? AND json_extract(p.body, '$.candidateId') = ? ORDER BY v.created_at LIMIT 1`,
      )
      .get(code, candidateId) as { at: number; v: string } | undefined;
    return row ? { at: row.at, detail: (JSON.parse(row.v) as CageVerdict).detail } : null;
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

  /** Events of one unit/kind written in [`sinceMs`, `asOf`], oldest first. */
  eventsOf(unit: string, kind: string, asOf = Number.MAX_SAFE_INTEGER, sinceMs = 0): { at: number; body: unknown }[] {
    const rows = this.db
      .prepare('SELECT at, body FROM events WHERE unit = ? AND kind = ? AND at <= ? AND at >= ? ORDER BY id')
      .all(unit, kind, asOf, sinceMs) as {
      at: number;
      body: string;
    }[];
    return rows.map((r) => ({ at: r.at, body: JSON.parse(r.body) }));
  }

  // --- learning (lessons + reflection runs) ----------------------------
  saveLesson(l: Lesson): void {
    this.db
      .prepare(
        `INSERT INTO learning_lessons (id, kind, status, created_at, updated_at, retired_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, status=excluded.status, updated_at=excluded.updated_at,
           retired_at=excluded.retired_at, body=excluded.body`,
      )
      .run(l.id, l.kind, l.status, l.createdAt, l.updatedAt, l.retiredAt, JSON.stringify(l));
  }

  /** False only for a read-only viewer on a DB written by a build from before self-learning: its reads return empty. */
  private hasLearning(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'learning_runs'").get() !== undefined;
  }

  listLessons(status?: Lesson['status']): Lesson[] {
    if (!this.hasLearning()) return [];
    const rows = (
      status
        ? this.db.prepare('SELECT body FROM learning_lessons WHERE status = ? ORDER BY updated_at DESC').all(status)
        : this.db.prepare('SELECT body FROM learning_lessons ORDER BY updated_at DESC').all()
    ) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as Lesson).sort((a, b) => b.score - a.score);
  }

  addLearningRun(r: LearningRun): void {
    this.db
      .prepare('INSERT INTO learning_runs (at, trigger, closed_seen, body) VALUES (?, ?, ?, ?)')
      .run(r.at, r.trigger, r.closedSeen, JSON.stringify(r));
  }

  /** The newest reflection at or before `asOf`, or null. */
  lastLearningRun(asOf = Number.MAX_SAFE_INTEGER): LearningRun | null {
    if (!this.hasLearning()) return null;
    const row = this.db.prepare('SELECT id, body FROM learning_runs WHERE at <= ? ORDER BY at DESC, id DESC LIMIT 1').get(asOf) as
      | { id: number; body: string }
      | undefined;
    return row ? { ...(JSON.parse(row.body) as LearningRun), id: row.id } : null;
  }

  /** Reflections at or before `asOf`, oldest first (for the progression chart). */
  learningRuns(asOf = Number.MAX_SAFE_INTEGER, limit = 2000): LearningRun[] {
    if (!this.hasLearning()) return [];
    const rows = this.db.prepare('SELECT id, body FROM learning_runs WHERE at <= ? ORDER BY at DESC, id DESC LIMIT ?').all(asOf, limit) as {
      id: number;
      body: string;
    }[];
    return rows.map((r) => ({ ...(JSON.parse(r.body) as LearningRun), id: r.id })).reverse();
  }

  // --- missed runners (counterfactual re-checks of skipped spot coins) ---
  /** False only for a read-only viewer on a DB written by a build from before the tracker: its reads return empty. */
  private hasMissedRunners(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'missed_runners'").get() !== undefined;
  }

  saveMissedRunner(r: MissedRunner): void {
    const checkedAt = r.checks.reduce<number | null>((m, c) => (c.at != null && (m == null || c.at > m) ? c.at : m), null);
    this.db
      .prepare(
        `INSERT INTO missed_runners (id, mint, skip_at, checked_at, body) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at, body=excluded.body`,
      )
      .run(r.id, r.mint, r.skipAt, checkedAt, JSON.stringify(r));
  }

  /** Tracked skips with `skipAt` in [`sinceMs`, `untilMs`], newest first. */
  listMissedRunners(sinceMs = 0, untilMs = Number.MAX_SAFE_INTEGER, limit = 10_000): MissedRunner[] {
    if (!this.hasMissedRunners()) return [];
    const rows = this.db
      .prepare('SELECT body FROM missed_runners WHERE skip_at >= ? AND skip_at <= ? ORDER BY skip_at DESC LIMIT ?')
      .all(sinceMs, untilMs, limit) as { body: string }[];
    return rows.map((r) => JSON.parse(r.body) as MissedRunner);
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
