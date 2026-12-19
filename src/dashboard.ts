import { loadConfig } from './config.js';
import { CoinGecko } from './coingecko/client.js';
import { makeLog, type Ctx } from './context.js';
import { Store } from './db.js';
import { every } from './loop.js';
import { MarkBook, recordSnapshot } from './web/markbook.js';
import { startWeb } from './web/server.js';

/**
 * Standalone dashboard beside a running swarm: opens the swarm's database read-only, records its own mark and
 * API-usage snapshots in DASHBOARD_DB_PATH, and serves the gated, delayed page on DASHBOARD_HOST:DASHBOARD_PORT.
 * Its CoinGecko client has no store, so its price reads never touch the swarm's database.
 */
const cfg = loadConfig();
const store = new Store(cfg.DB_PATH, { readOnly: true });
const ctx: Ctx = { cfg, store, cg: new CoinGecko(cfg), log: makeLog() };
const book = new MarkBook(cfg.DASHBOARD_DB_PATH);

const stopRecorder = every(ctx, 'dashboard-marks', cfg.DASHBOARD_MARK_SEC, () => recordSnapshot(ctx, book));
const stopWeb = startWeb({ cfg, store, book, log: ctx.log }, cfg.DASHBOARD_HOST, cfg.DASHBOARD_PORT);

const shutdown = () => {
  stopRecorder();
  stopWeb();
  ctx.cg.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
