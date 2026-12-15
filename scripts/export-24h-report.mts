/**
 * `pnpm report [--backup]`: the capped 24h run report, written to data/reports/24h-report.{md,json} and printed.
 * `--backup` first copies the live databases online into data/backups/ (integrity-checked) and reads the report from
 * that copy, so the report is one consistent point in time. The live files are only ever opened read-only.
 * Prints no configuration beyond RUN_STARTED_AT, RUN_HOURS, PAPER_START_USD and paths.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { backupSqlite, buildReport, gatherReport, openMarkBookReadOnly, renderMarkdown, reportWindow } from '../src/report.js';

const args = process.argv.slice(2);
const doBackup = args.includes('--backup');
const cfg = loadConfig();
if (!cfg.RUN_STARTED_AT) throw new Error('RUN_STARTED_AT is not set: the report needs the run window');

const dataDir = dirname(cfg.DB_PATH);
let dbPath = cfg.DB_PATH;
let dashPath: string | null = existsSync(cfg.DASHBOARD_DB_PATH) ? cfg.DASHBOARD_DB_PATH : null;
const logPath = join(dataDir, 'run.log');
const err = (s: string) => process.stderr.write(s + '\n');

err(`RUN_STARTED_AT=${cfg.RUN_STARTED_AT} RUN_HOURS=${cfg.RUN_HOURS} PAPER_START_USD=${cfg.PAPER_START_USD}`);

if (doBackup) {
  const stamp = new Date().toISOString().replace(/:/g, '-');
  const dir = join(dataDir, 'backups');
  const main = await backupSqlite(cfg.DB_PATH, join(dir, `hydra-lite-${stamp}.db`), ['positions', 'events', 'verdicts', 'proposals', 'candidates', 'learning_lessons', 'api_calls']);
  const all = [main];
  if (dashPath) all.push(await backupSqlite(dashPath, join(dir, `dashboard-${stamp}.db`), ['snapshot_runs', 'mark_snapshots', 'api_snapshots']));
  for (const b of all) {
    const counts = Object.entries(b.counts).map(([k, n]) => `${k}=${n}`).join(' ');
    err(`backup ${b.source} -> ${b.path} via ${b.method}: ${(b.bytes / 1024 / 1024).toFixed(2)} MiB, integrity_check=${b.integrity}, ${counts}`);
    if (b.integrity !== 'ok') throw new Error(`backup of ${b.source} failed integrity_check`);
  }
  dbPath = main.path;
  if (dashPath) dashPath = all[1]!.path;
}

// "Now" is after the copy, so the copy holds nothing later than the cutoff.
const now = Date.now();
const store = new Store(dbPath, { readOnly: true });
const book = dashPath ? openMarkBookReadOnly(dashPath) : null;
let runLogText: string | null = null;
try {
  runLogText = readFileSync(logPath, 'utf8');
} catch {
  runLogText = null;
}

const report = buildReport(
  gatherReport(store, book, {
    window: reportWindow(cfg.RUN_STARTED_AT, cfg.RUN_HOURS, now),
    startUsd: cfg.PAPER_START_USD,
    runLogText,
    sources: { db: dbPath, dashboardDb: dashPath, runLog: runLogText == null ? null : logPath },
  }),
);
store.db.close();
book?.db.close();

const md = renderMarkdown(report);
const outDir = join(dataDir, 'reports');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, '24h-report.md'), md);
writeFileSync(join(outDir, '24h-report.json'), JSON.stringify(report, null, 2) + '\n');
err(`wrote ${join(outDir, '24h-report.md')} and ${join(outDir, '24h-report.json')}`);
process.stdout.write(md);
