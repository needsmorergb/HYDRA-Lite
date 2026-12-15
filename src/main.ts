import { loadConfig } from './config.js';
import { CoinGecko } from './coingecko/client.js';
import { makeLog, type Ctx } from './context.js';
import { Store } from './db.js';
import { counterfactualTick, COUNTERFACTUAL_INTERVAL_SEC } from './learning/counterfactual.js';
import { learningTick } from './learning/reflect.js';
import { every } from './loop.js';
import { exitTick } from './exits/index.js';
import { perpsTick, SCOUT_INTERVALS_SEC, spotDiscoveryTick, spotVerifyTick, stocksTick } from './scouts/index.js';
import { traderTick } from './trader/index.js';
import { MarkBook, recordSnapshot } from './web/markbook.js';
import { startWeb } from './web/server.js';

const cfg = loadConfig();
const store = new Store(cfg.DB_PATH);
const ctx: Ctx = { cfg, store, cg: new CoinGecko(cfg, store), log: makeLog() };
const book = new MarkBook(cfg.DASHBOARD_DB_PATH);

ctx.log('main', `Hydra-lite starting: mode=${cfg.REAL_TRADING ? 'REAL (capped)' : 'paper'} coingecko=${cfg.COINGECKO_API_TIER}`);

const stops = [
  every(ctx, 'exits', cfg.EXIT_INTERVAL_SEC, () => exitTick(ctx)),
  every(ctx, 'spot-discovery', SCOUT_INTERVALS_SEC.spotDiscovery, () => spotDiscoveryTick(ctx)),
  every(ctx, 'spot-verify', SCOUT_INTERVALS_SEC.spotVerify, () => spotVerifyTick(ctx)),
  every(ctx, 'stocks', SCOUT_INTERVALS_SEC.stocks, () => stocksTick(ctx)),
  every(ctx, 'perps', SCOUT_INTERVALS_SEC.perps, () => perpsTick(ctx)),
  // Before the trader, so the first tick after a (re)start already has the backfilled lessons.
  every(ctx, 'learning', cfg.LEARNING_INTERVAL_SEC, () => learningTick(ctx)),
  every(ctx, 'trader', cfg.TRADER_INTERVAL_SEC, () => traderTick(ctx)),
  // Missed-runner re-checks: read-only for trading (never feeds the cage), lowest CoinGecko lane.
  every(ctx, 'counterfactual', COUNTERFACTUAL_INTERVAL_SEC, () => counterfactualTick(ctx)),
  every(ctx, 'dashboard-marks', cfg.DASHBOARD_MARK_SEC, () => recordSnapshot(ctx, book)),
  startWeb({ cfg, store, book, log: ctx.log }, cfg.DASHBOARD_HOST, cfg.PORT),
];

const shutdown = () => {
  ctx.log('main', 'shutting down');
  for (const s of stops) s();
  ctx.cg.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
