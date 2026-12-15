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
  MAX_OPEN_POSITIONS: z.coerce.number().int().positive().default(5),
  DAILY_LOSS_LIMIT_USD: z.coerce.number().positive().default(100),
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

  // Exits
  STOP_LOSS_PCT: z.coerce.number().positive().default(15),
  TAKE_PROFIT_PCT: z.coerce.number().positive().default(30),
  MAX_HOLD_MIN: z.coerce.number().int().positive().default(240),
  EXIT_INTERVAL_SEC: z.coerce.number().int().positive().default(30),

  // Self-learning. It can only make entries rarer: a per-coin cooldown after every exit, refusals for patterns that
  // only ever lost, and a capped memory in the trader prompt. It never reads or changes the cage rails above.
  LEARNING_GATE: boolOn,
  LEARNING_MAX_LESSONS: z.coerce.number().int().min(1).max(20).default(8),
  LEARNING_BLOCK_MIN_TRADES: z.coerce.number().int().min(3).default(4),
  LEARNING_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  COOLDOWN_MIN: z.coerce.number().nonnegative().default(30),
  COOLDOWN_AFTER_LOSS_MIN: z.coerce.number().nonnegative().default(120),
  COOLDOWN_LOSS_STREAK_MIN: z.coerce.number().nonnegative().default(360),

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
