# HYDRA-lite

A small autonomous trading swarm for Solana, driven by CoinGecko API data.
**Scouts propose, an LLM trader (HYDRA) decides, and a deterministic risk cage gates every entry.** Exits always run.

Built for the CoinGecko × Superteam **Long Tail** hackathon (Trading & Financial Markets track).

> Paper trading by default. Paper fills are simulated at live Jupiter quotes and are not real trades.
> An optional real-swap mode exists, off by default, capped per trade and per day.

<!-- screenshots: docs/screenshot-*.png (added after the first live run) -->

## What it does

```
             ┌─────────── CoinGecko API (one client, one shared rate budget) ───────────┐
             │                                                                            │
  spot scout team ── discovery ─► candidates (new) ─► verify ─► candidates (verified/rejected)
  Tokenized Stocks scout ──────────────────────────────────────► candidates (verified)
  perps scout ─────────────────────────────────────────────────► candidates (verified)
                                                                     │
                                         HYDRA trader (LLM) ◄────────┘  proposes enter / exit / skip,
                                                │                        citing the numbers it used
                                                ▼
                                    risk cage (plain code, no LLM) ── refuses with a stable reason code
                                                │ allowed
                                                ▼
                       executor: paper (Jupiter quote fill) │ real (signed Jupiter swap, capped)
                                                │
                                   exit watcher: stop-loss / take-profit / time stop
                                                │ closed trades
                                                ▼
                        self-learning: reflect winners vs losers ─► lessons + cooldowns
                        (fed back to the trader every tick; can only make the cage stricter)
```

| Unit | Job |
|---|---|
| **Spot scout team** | Two workers sharing one candidate stream. *Discovery* reads trending pools, new pools and the pool megafilter. *Verify* screens each coin: GT score, mint and freeze authority, holder concentration, honeypot flag, top holders, profitable top traders, recent buy/sell flow. |
| **Tokenized Stocks scout** | Finds tokenized stocks on Solana, prices them on-chain and compares them with the underlying stock price (premium / discount). |
| **Perps scout** | Funding rate, open interest change and basis from CoinGecko derivatives tickers. Perps are paper-only. |
| **HYDRA trader** | Any OpenAI-compatible model. Sees verified candidates with their evidence, open positions and the rails; returns JSON decisions with reasons. Before each entry it checks the coin's **5-minute pool candles** (CoinGecko onchain OHLCV, last 2 h): distance from the recent high and low, last-3/6-candle momentum, upper-wick rejection and volume trend, so it does not chase a vertical move, buy into wick exhaustion or catch a falling knife. A new pool with few or no candles is marked as such, never guessed. Decisions without numbers in their reason are dropped. |
| **Risk cage** | Deterministic checks: kill switch, daily loss halt, max positions, position size and cash, liquidity, GT score, staleness, Jupiter buy route, **price gap between the Jupiter quote and CoinGecko's on-chain price**, sell route and round-trip impact. **Spot chart rails** (no extra API call, they read the 5m candles the trader already pulled): `chart_unseen` (no blind buys: no chart read, fetch failed, under 6 candles, or no trade for 15 min), `chart_farm` (a bot-made staircase, at least +4% over 18+ candles, 60%+ green, no candle closing more than 0.75% red, or recent trades averaging under $10), `chart_dump` (25%+ under the 2h high, or 15%+ under it and still falling), `chart_bleed` (last 3 and 6 candles down, at most 2 of 6 green), `chart_distribution` (upper wicks 45%+ of the last 3 candles on fading volume, or 60%+). Every refusal is stored with its code. |
| **Exit watcher** | Marks every open position from CoinGecko prices and closes on stop-loss, take-profit or time stop. Runs even when entries are blocked. |
| **Self-learning** | After every closed trade (and every 30 min) it compares winners with losers on the entry numbers (GT score, top-10 holder share, buy/sell flow, h1 move, liquidity, the candle setup at entry, re-entry timing, prior losses on the coin) and stores up to `LEARNING_MAX_LESSONS` evidence-backed lessons in SQLite, each citing the trades behind it. The trader sees a scorecard, the lessons and anti-patterns every tick. Coins it just exited sit out a cooldown (30 min, 2 h after a loss, 6 h after two losses in a row), and coins matching a **block** lesson are refused by the cage with `cooldown` / `learned_block`. |
| **Dashboard** | Everything shown **1 hour delayed** (`DASHBOARD_DELAY_MIN`): equity curve, realized and marked P&L, wins and losses, active lessons and win-rate progression, spot / stocks / perps funnels, open and closed positions with Solscan links, every proposal next to its cage verdict, and CoinGecko call counts. Private by default (HTTP Basic, `DASHBOARD_PASSWORD`); `DASHBOARD_PUBLIC=true` opens it. |

## Run it

Needs Node 22.13+ and pnpm.

```bash
git clone https://github.com/needsmorergb/hydra-lite && cd hydra-lite
pnpm install
cp .env.example .env     # add COINGECKO_API_KEY and LLM_API_KEY
pnpm start               # swarm + dashboard at http://127.0.0.1:8787
```

The dashboard can also run as its own process beside a running swarm. It opens the swarm's database read-only and keeps its price marks and call snapshots in `data/dashboard.db`:

```bash
pnpm dashboard           # http://127.0.0.1:8788, 1h delayed
```

Set `DASHBOARD_PASSWORD` in `.env` (user `DASHBOARD_USER`, default `founder`). With no password and `DASHBOARD_PUBLIC` unset, it answers 401 to everyone.

All settings are in `.env.example` and `src/config.ts`. State lives in one SQLite file (`data/hydra-lite.db`); delete it to start fresh.

`pnpm test` runs the unit tests (no network, no keys).

## How CoinGecko API is used

CoinGecko is the only market-data source. Every call goes through one client (`src/coingecko/client.ts`) with one rate budget shared by all units; exits are served first, so open positions are never starved by scouting.

| Endpoint | Used by | For |
|---|---|---|
| `/onchain/networks/solana/trending_pools`, `/new_pools` | spot discovery | finding candidates |
| `/onchain/pools/megafilter` | spot discovery | liquidity / volume / GT score pre-filter |
| `/onchain/networks/solana/tokens/{mint}/info` | spot verify | GT score, mint/freeze authority, holder split, honeypot flag |
| `/onchain/networks/solana/tokens/{mint}/top_holders`, `/top_traders` | spot verify | concentration, profitable wallets in the coin |
| `/onchain/networks/solana/pools/{pool}/trades` | spot verify | recent buy/sell flow |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=24` | trader (pre-entry) | 5m candle structure for spot and stock candidates, at most once per candle per coin |
| `/rwas/list`, `/rwas/{id}` | Tokenized Stocks scout | stock → Solana token address, underlying price |
| `/derivatives` | perps scout, executor, exits | funding, open interest, basis, perp marks |
| `/onchain/simple/networks/solana/token_price/{mints}` | cage, exits | reference price for the price-gap check; position marks |
| `/onchain/networks/solana/tokens/{mint}` | executor | token decimals |

The dashboard shows each endpoint's call count for the day (as of its 1h-delayed watermark). Data by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

- Every candidate is a Solana token (mint address) or a perp on a Solana-ecosystem asset; every coin shown links its full mint to Solscan.
- Paper fills are priced from **live Jupiter quotes** (USDC ⇄ token), and the cage refuses a buy with no sell route back to USDC.
- With `REAL_TRADING=true`, cage-approved spot entries and exits are real Jupiter swaps signed by a local keypair: the transaction's fee payer must be our key and every instruction's program must be on an allowlist before it is signed. Caps: `REAL_MAX_TRADE_USD` (≤ $100) per trade, `REAL_DAILY_CAP_USD` per day. Use a fresh wallet holding only what you are willing to lose.

## Safety notes

- The LLM never holds keys and never sets rails; rails are env settings read by plain code.
- Self-learning can only make entries stricter: it adds refusals (cooldowns, block lessons) after the rail checks and never reads or changes a rail, the daily loss halt or the program allowlist. A property test checks that learning never turns a refusal into an entry or changes a size. `LEARNING_GATE=false` turns the gate off; lessons are still shown to the trader.
- No key is ever committed: `.env` and keypair files are git-ignored.
- This is experimental software, not financial advice.

## Built during the hackathon

Everything in this repository was written from 2026-12-06 onward for Long Tail. It is a new, separate codebase inspired by the design of HYDRA, the author's hosted trading agent; no code from that product is included.

## License

MIT
