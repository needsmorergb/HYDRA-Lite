import 'dotenv/config';
import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1');

/** Like `bool`, but on when unset: for safeguards that must be explicitly turned off. */
const boolOn = z
  .enum(['true', 'false', '1', '0', ''])
  .optional()
  .transform((v) => v === undefined || v === '' || v === 'true' || v === '1');

const schema = z.object({
  // CoinGecko. `pro` = paid / hackathon Analyst key (pro-api.coingecko.com); `demo` = free key (api.coingecko.com).
  COINGECKO_API_KEY: z.string().min(1, 'COINGECKO_API_KEY is required (see .env.example)'),
  COINGECKO_API_TIER: z.enum(['pro', 'demo']).default('pro'),
  // Hard ceiling for all CoinGecko calls from this process (Analyst = 500/min; stay well under it).
  COINGECKO_CALLS_PER_MIN: z.coerce.number().int().positive().default(240),

  // Trader LLM: any OpenAI-compatible chat-completions endpoint.
  LLM_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  LLM_API_KEY: z.string().min(1, 'LLM_API_KEY is required (see .env.example)'),
  LLM_MODEL: z.string().min(1).default('gpt-4o-mini'),
  TRADER_INTERVAL_SEC: z.coerce.number().int().positive().default(120),

  // Solana
  SOLANA_RPC_URL: z.string().url().default('https://api.mainnet-beta.solana.com'),
  JUPITER_API_URL: z.string().url().default('https://lite-api.jup.ag/swap/v1'),

  // Paper account
  PAPER_START_USD: z.coerce.number().positive().default(1000),

  // Cage rails (hard; the trader cannot change these)
  MAX_POSITION_USD: z.coerce.number().positive().default(50),
  /** Spot (and perp) slot budget. Stocks never use it. */
  MAX_OPEN_POSITIONS: z.coerce.number().int().positive().default(5),
  /** Tokenized stocks' own slot budget, independent of the spot one (both stay under MAX_DEPLOYED_PCT combined). */
  MAX_STOCK_POSITIONS: z.coerce.number().int().nonnegative().max(5).default(2),
  /** Entries stop for the UTC day once today's realized loss reaches this (2% of the $1,000 paper account). */
  DAILY_LOSS_LIMIT_USD: z.coerce.number().positive().default(20),
  /** Spot entries allowed on one coin per rolling 48 h, win or lose; the next one waits until the window clears. */
  SPOT_MAX_ENTRIES_48H: z.coerce.number().int().min(1).default(2),
  /** After this many spot closes in a row lost, no new spot entry for SPOT_LOSS_PAUSE_MIN; each further loss pauses again. */
  SPOT_LOSS_STREAK: z.coerce.number().int().min(1).default(3),
  SPOT_LOSS_PAUSE_MIN: z.coerce.number().nonnegative().default(60),
  /** A spot entry needs at least this many last-hour buys per sell; missing counts or zero sells are refused (src/cage/flow.ts). */
  SPOT_MIN_H1_BUY_SELL_RATIO: z.coerce.number().positive().default(1.3),
  MIN_LIQUIDITY_USD: z.coerce.number().nonnegative().default(25000),
  MIN_GT_SCORE: z.coerce.number().min(0).max(100).default(50),
  /** Liquidity-tiered GT floor (see src/cage/gt.ts): an established, active, liquid coin needs only this GT score. */
  MIN_GT_SCORE_LIQUID: z.coerce.number().min(0).max(100).default(40),
  LIQUID_TIER_USD: z.coerce.number().nonnegative().default(250000),
  LIQUID_TIER_MIN_TX_H1: z.coerce.number().int().nonnegative().default(100),
  LIQUID_TIER_MIN_TURNOVER: z.coerce.number().nonnegative().default(0.1),
  MAX_PRICE_GAP_BPS: z.coerce.number().int().positive().default(300),
  MAX_SLIPPAGE_BPS: z.coerce.number().int().positive().default(150),
  KILL_SWITCH: bool,
  /**
   * Hard cap on paper USD deployed in open positions, as a percent of paper equity (cash + cost of open positions).
   * The cage clamps each entry to the room left and refuses one below the minimum trade (max_deployed).
   */
  MAX_DEPLOYED_PCT: z.coerce.number().positive().max(100).default(75),

  // Exits
  /** Hard stop for stocks and perps. */
  STOP_LOSS_PCT: z.coerce.number().positive().default(15),
  /** Hard stop for spot tokens (tighter: spot winners rarely trade below -5% on the way up). */
  SPOT_STOP_LOSS_PCT: z.coerce.number().positive().max(50).default(7),
  TAKE_PROFIT_PCT: z.coerce.number().positive().default(30),
  MAX_HOLD_MIN: z.coerce.number().int().positive().default(240),
  EXIT_INTERVAL_SEC: z.coerce.number().int().positive().default(30),
  /**
   * Profit floor (see `winnerFloor`). Spot uses fixed steps (`SPOT_FLOOR_STEPS`: +5% locks +1%, +8% locks +3%, +15% locks
   * +10%, +25% locks +20%, trailing the peak above that). Stocks and perps: once TRAIL_ARM_PCT up at a mark, the floor trails the best mark by
   * TRAIL_GIVEBACK_PCT of price. No floor sits under entry + TRAIL_BE_PCT. 0 for TRAIL_ARM_PCT turns it off for every market.
   */
  TRAIL_ARM_PCT: z.coerce.number().nonnegative().default(3),
  TRAIL_BE_PCT: z.coerce.number().nonnegative().default(0.5),
  TRAIL_GIVEBACK_PCT: z.coerce.number().positive().max(50).default(8),
  /** The trader may not sell a green spot position below this P&L unless the reason is a hard thesis break. 0 turns it off. */
  SPOT_MIN_GREEN_EXIT_PCT: z.coerce.number().nonnegative().default(10),

  /**
   * Paper execution cost, charged at every paper close so realized P&L is net. A spot or stock
   * paper fill is the live Jupiter quote, so the pool fee and the price impact are already in the gross P&L: such a
   * close is charged only the friction the quote leaves out, a slippage buffer (bps of size, round trip) plus a
   * transaction fee per swap (buy and sell). A fill that was not quoted (perps: CoinGecko price) pays the full fallback.
   */
  PAPER_SLIPPAGE_BUFFER_BPS: z.coerce.number().nonnegative().max(200).default(15),
  PAPER_TX_FEE_USD: z.coerce.number().nonnegative().max(1).default(0.005),
  PAPER_COST_FALLBACK_SPOT_BPS: z.coerce.number().nonnegative().max(500).default(100),
  PAPER_COST_FALLBACK_STOCK_BPS: z.coerce.number().nonnegative().max(500).default(30),

  // Entry cooldowns (src/cage/cooldown.ts): fixed waits on a coin after an exit, the same for every coin. They only refuse.
  COOLDOWN_MIN: z.coerce.number().nonnegative().default(30),
  COOLDOWN_AFTER_LOSS_MIN: z.coerce.number().nonnegative().default(120),
  COOLDOWN_LOSS_STREAK_MIN: z.coerce.number().nonnegative().default(360),
  /** Losing exits on one coin within 24 h after which the coin cools down until that window clears. */
  COIN_MAX_LOSSES_24H: z.coerce.number().int().min(1).default(2),

  /**
   * Tokenized-stock freeze: no new stock entries at the trader or the cage, no stock price polling. Open stock
   * positions are still marked and exited by the normal exit path, and the mint map stays current (weekly) so a stock
   * mint is never mistaken for a spot token.
   */
  STOCKS_FROZEN: boolOn,

  // Optional real trading (spot only). Off unless REAL_TRADING=true AND a keypair path is set.
  REAL_TRADING: bool,
  SOLANA_KEYPAIR_PATH: z.string().optional(),
  REAL_MAX_TRADE_USD: z.coerce.number().positive().max(100).default(5),
  REAL_DAILY_CAP_USD: z.coerce.number().positive().max(500).default(20),

  // Storage + web
  DB_PATH: z.string().default('data/hydra-lite.db'),
  PORT: z.coerce.number().int().positive().default(8787),

  // Dashboard. Gated by HTTP Basic auth unless DASHBOARD_PUBLIC=true; with no password and not public it refuses everyone.
  // Everything it shows is at least DASHBOARD_DELAY_MIN old. Mark and API-usage snapshots go to their own file.
  DASHBOARD_PUBLIC: bool,
  DASHBOARD_USER: z.string().min(1).default('founder'),
  DASHBOARD_PASSWORD: z.string().optional(),
  DASHBOARD_DELAY_MIN: z.coerce.number().int().nonnegative().default(60),
  DASHBOARD_HOST: z.string().default('127.0.0.1'),
  DASHBOARD_PORT: z.coerce.number().int().positive().default(8788),
  DASHBOARD_DB_PATH: z.string().default('data/dashboard.db'),
  DASHBOARD_MARK_SEC: z.coerce.number().int().positive().default(300),
  // Optional run window for the progress clock (ISO time + hours). Without it the clock starts at the first event.
  RUN_STARTED_AT: z.string().datetime().optional(),
  RUN_HOURS: z.coerce.number().positive().default(24),
});

export type Config = z.infer<typeof schema>;

/** The shortest delay a public (unauthenticated) dashboard may run with. */
export const PUBLIC_MIN_DELAY_MIN = 60;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${msg}`);
  }
  const cfg = parsed.data;
  if (cfg.REAL_TRADING && !cfg.SOLANA_KEYPAIR_PATH) {
    throw new Error('REAL_TRADING=true needs SOLANA_KEYPAIR_PATH');
  }
  // A public dashboard never shows anything younger than an hour, whatever the delay is set to.
  if (cfg.DASHBOARD_PUBLIC && cfg.DASHBOARD_DELAY_MIN < PUBLIC_MIN_DELAY_MIN) {
    throw new Error(`DASHBOARD_PUBLIC=true needs DASHBOARD_DELAY_MIN >= ${PUBLIC_MIN_DELAY_MIN}`);
  }
  return cfg;
}
