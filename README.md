# HYDRA-lite

A small autonomous trading swarm for Solana, driven by CoinGecko API data.
**Scouts propose, an LLM trader (HYDRA) decides, and a deterministic risk cage gates every entry.** Exits always run.

**Live showcase (public, 1 hour delayed): [hydraswarm.si/lite](https://hydraswarm.si/lite)**

[![HYDRA-Lite](https://hydraswarm.si/og-lite.png)](https://hydraswarm.si/lite)

**Powered by [CoinGecko API](https://www.coingecko.com/en/api).** Architecture: [diagram below](#what-it-does).

Built for the CoinGecko × Superteam **Long Tail** hackathon (Trading & Financial Markets track).

> Paper trading by default. Paper fills are simulated at live Jupiter quotes and are not real trades.
> An optional real-swap mode exists, off by default, capped per trade and per day.

## Screenshots

From the public showcase at [hydraswarm.si/lite](https://hydraswarm.si/lite), taken Dec 15 after the 24-hour paper run.

**Performance:** equity curve, realized P&L and the swarm's counters (candidates, proposals, entries, CoinGecko calls).

![Dashboard: performance and equity curve](docs/screenshots/dashboard-performance.png)

**Decisions:** open positions, and each trader proposal next to the risk cage's verdict.

![Dashboard: open positions and cage verdicts](docs/screenshots/dashboard-decisions.png)

**CoinGecko usage:** closed trades and the day's CoinGecko API calls by endpoint.

![Dashboard: closed trades and CoinGecko API calls by endpoint](docs/screenshots/dashboard-coingecko-calls.png)

## What it does

```mermaid
flowchart TD
  CG["CoinGecko API (one client, one shared rate budget)"]
  CG --> SPOT["Spot scout team: discovery + verify"]
  CG --> STK["Tokenized Stocks scout"]
  CG --> PRP["Perps scout (watch-only)"]
  SPOT --> CAND["Candidates (verified / rejected)"]
  STK --> CAND
  PRP --> CAND
  CAND --> TR["HYDRA trader (LLM): enter / exit / skip, citing numbers"]
  TR --> CAGE["Risk cage (plain code, no LLM): refuses with a stable reason code"]
  CAGE -->|"allowed"| EX["Executor: paper (Jupiter quote fill) or real (signed Jupiter swap, capped)"]
  EX --> EXW["Exit watcher: stop-loss / take-profit / time stop"]
  EXW -->|"closed trades"| LRN["Self-learning: lessons + cooldowns"]
  LRN -->|"scorecard, lessons"| TR
  LRN -->|"cooldown, learned_block (stricter only)"| CAGE
```

| Unit | Job |
|---|---|
| **Spot scout team** | Two workers sharing one candidate stream. *Discovery* polls one lane per minute (see below). *Verify* screens each coin: GT score (liquidity-tiered, see below), mint and freeze authority, honeypot flag, top-10 holder share, and with a pro key also top holders, profitable top traders and recent buy/sell flow. |
| **Tokenized Stocks scout** | Finds tokenized stocks on Solana, prices them on-chain and compares them with CoinGecko's tokenized market price and the underlying price (premium / discount). |
| **Perps scout** | Watch-only and experimental: funding rate, open interest change and basis from CoinGecko `/derivatives`. See [Perps](#perps-watch-only). |
| **HYDRA trader** | Any OpenAI-compatible model. Sees verified candidates with their evidence, open positions, the rails and its own learning record; returns JSON decisions with reasons. Before each entry it reads the coin's 5-minute pool candles (below). |
| **Risk cage** | Deterministic checks: kill switch, daily loss halt, max positions, position size and cash, liquidity, GT score, staleness, chart rails, learning refusals, Jupiter buy route, **price gap between the Jupiter quote and CoinGecko's on-chain price**, sell route and round-trip impact. Every refusal is stored with its code. |
| **Exit watcher** | Marks every open position from CoinGecko prices every 30 s and closes on stop-loss (−15%), take-profit (+30%) or time stop (240 min). Runs even when entries are blocked. |
| **Self-learning** | Mines lessons from closed trades and enforces cooldowns, bounded by the cage (below). |
| **Dashboard** | A separate, read-only, 1-hour-delayed view of the run (below). |

### Spot discovery lanes

Discovery polls one lane per tick (every 60 s), rotating. With a pro (Analyst) key:
**trending pools 5m → Established Coins → new pools → trending pools 1h → megafilter**. A demo key skips the two megafilter lanes.

| Lane | What it finds |
|---|---|
| Trending pools (5m, 1h) | Solana pools trending on CoinGecko onchain. |
| New pools | New Solana pools, with pools under `MIN_LIQUIDITY_USD` ($25k) or with unknown liquidity dropped before they become candidates. |
| Megafilter | Pools with at least $25k liquidity and $25k 24h volume and a good GT score, sorted by 6h trending. |
| **Established Coins** | A megafilter lane for liquid, established Solana coins: liquidity ≥ `LIQUID_TIER_USD` ($250k), 24h volume ≥ $500k, pool at least 24 h old, FDV ≤ $300M, ≥ 2,000 transactions in 24 h, sorted by 24h transaction count. Everything it finds can qualify for the liquid GT tier. |

Every lane skips mints the Tokenized Stocks scout already owns, so tokenized stocks are never re-proposed as spot coins.

### Liquidity-tiered GT gate

One function (`src/cage/gt.ts`, `gtFloor`) sets the GT-score floor for both the verify screen and the cage, so they never disagree.

- Default floor: `MIN_GT_SCORE` = **50**.
- Liquid tier: `MIN_GT_SCORE_LIQUID` = **40**, only when all three hold: liquidity ≥ `LIQUID_TIER_USD` ($250k), last-hour transactions ≥ `LIQUID_TIER_MIN_TX_H1` (100), and 24h volume ≥ `LIQUID_TIER_MIN_TURNOVER` (0.1) × liquidity.
- Any missing number keeps the strict floor. The tier can only lower the floor; set at or above `MIN_GT_SCORE`, it changes nothing.

### Pre-entry candles and chart rails

Before the trader sees a spot or tokenized-stock candidate, it fetches **CoinGecko onchain 5m pool OHLCV** (24 candles, the last 2 h), at most once per candle per coin. The summary (distance from the 2h high and low, 3/6-candle momentum, green share, upper wicks, volume trend) is written onto the candidate as evidence, so the trader cites it, the cage reads it and learning mines it. A new pool with few or no candles is marked as such, never guessed.

The cage then applies hard **spot chart rails** to those same candles (no extra API call), checked in this order:

| Code | Refuses |
|---|---|
| `chart_unseen` | No blind buys: no chart read, candles older than 15 min, fewer than 6 candles, or no candle for 15+ min. |
| `chart_farm` | A bot-made chart: a staircase (18+ candles, at least +4% off the 2h low, 60%+ green, no candle closing more than 0.75% red), or 50+ sampled recent trades averaging under $10. **Sticky:** once a coin is refused as `chart_farm`, it stays refused for the rest of the run, even if its chart later looks clean. |
| `chart_dump` | 25%+ under the 2h high, or 15%+ under it with the last 3 and 6 candles still falling. |
| `chart_bleed` | Last 3 and 6 candles both down, with at most 2 of the last 6 green. |
| `chart_distribution` | Upper wicks averaging 45%+ of the last 3 candles' range on fading volume, or 60%+ on any volume. |

### Cage-bounded self-learning

After every closed trade (and every 30 min) the swarm compares winners with losers on their entry numbers (GT score, top-10 holder share, buy/sell flow, h1 move, liquidity, the candle setup at entry, re-entry timing, prior losses on the coin) and keeps up to `LEARNING_MAX_LESSONS` (8) lessons in SQLite, each citing the trades behind it. The trader sees a scorecard, the lessons and anti-patterns every tick. Bounds:

- **Per market.** Lessons are mined separately for spot, tokenized stocks and perps, each against its own baseline. A lesson only applies to its own market.
- **Coins counted by symbol**, so one token under several mints counts once.
- **Win/loss dominance.** No single coin may hold more than half of a rule's wins or an anti-pattern's losses; such a pattern is dropped as that coin's lesson in disguise.
- **No double counting.** Feature lessons are mined without the trades of coins that already have their own coin lesson.
- **Not too broad.** A feature lesson that would tag more than 60% of the candidates verified in its market over the last 24 h is dropped (checked once a market has at least 10 such candidates).
- **Blocks.** A feature pattern blocks only with 4+ trades, no wins and 3+ distinct coins; a coin blocks at a win rate of 20% or less over 4+ trades. The cage refuses a match with `learned_block`.
- **Cooldowns.** A coin just exited sits out 30 min, 2 h after a loss, 6 h after two losses in a row (`cooldown`).
- **Stricter only.** The learning gate runs after every rail and can only add a refusal; it never approves, resizes, or reads or changes a rail. A test over 80 random states checks this. `LEARNING_GATE=false` turns the gate off; lessons are still shown to the trader.

### Trader guard

Plain code checks every decision before the cage sees it:

- A decision whose reason cites no numbers is dropped.
- An exit whose own reason argues for holding (for example "keep the position open" or "thesis intact") is dropped and logged, never executed.

### Missed-runner tracker

Every spot coin the swarm said no to (rejected by verify, skipped by the trader or refused by the cage) is tracked once per coin per 2 h. Right after the skip, the tracker reads its CoinGecko onchain price, then again about 1 h and 2 h later. Each row gets exactly one outcome:

- **Missed runner**: a sustained winner. Both checks priced, still up 25% or more at +2h, never down 25% at a check, a pool reserve of at least $25k at +2h (read with the price via `include_total_reserve_in_usd`), a price that actually moved between checks, and no check above +1,000%.
- **Dodged dump** (a good skip): down 25% or more at any check, including a pump that dumped afterwards.
- **Bad data**: a move that cannot be trusted (a jump over +1,000%, a frozen price, a drained or thin pool, no reserve read). Counted, never listed and never a runner.
- **Flat or faded**, **awaiting +2h**, **unpriced** and **entered** cover the rest.

Results live in SQLite (`missed_runners`) with the stage, reason code and detail that caused the skip. Every reader re-classifies rows with the same function, so a rule change applies to old rows too.

- **Lowest priority on the rate budget.** Re-checks batch up to 30 mints per `token_price` call on their own lane, behind exits, cage, candles, discovery, stocks and perps. They are skipped entirely while any other call waits. At most 90 mints are priced per minute.
- **Honest sampling.** The move is measured from the price read at skip time, at the +1h and +2h checks only (not a candle high). A check that cannot be taken within 15 min of its due time is recorded as missed, never filled in late. A coin the swarm entered anyway is not counted.
- **Hindsight, not a rule.** The summary (runners, dodged dumps, bad data, which skip reasons caused them) goes into each learning run, the trader's memory, `pnpm report` and the dashboard. The cage and the learning gate never read it; a test pins that verdicts are identical with or without missed-runner data. Tests also pin that a dump, a pump-and-dump, a drained pool, an implausible jump, a thin pool and a frozen price are never classified as missed runners, and that the trader's memory only ever names sustained runners.

### Dashboard

`pnpm dashboard` runs the dashboard as its own process beside the swarm. It opens the swarm's database **read-only** and keeps its own price marks and API-call snapshots in `data/dashboard.db`.

- Everything is shown **1 hour delayed** (`DASHBOARD_DELAY_MIN`, default 60): equity curve, realized and marked P&L, wins and losses, active lessons and win-rate progression, spot / stocks / perps funnels, open and closed positions with Solscan and DexScreener links, missed runners and dodged dumps as separate tables (with why each was skipped), every proposal next to its cage verdict, and CoinGecko call counts per endpoint.
- **Private by default**: HTTP Basic with `DASHBOARD_USER` / `DASHBOARD_PASSWORD`. With no password and not public, it answers 401 to everyone. A signed-in owner of a private dashboard can switch to a live view.
- `DASHBOARD_PUBLIC=true` opens it as a public showcase; the live view is then disabled for everyone.

## Run it

Requires Node.js >= 22.13 (uses the built-in `node:sqlite`) and pnpm.

```bash
git clone https://github.com/needsmorergb/hydra-lite && cd hydra-lite
pnpm install
cp .env.example .env     # add COINGECKO_API_KEY and LLM_API_KEY
pnpm test                # unit tests (no network, no keys)
pnpm start               # swarm + dashboard at http://127.0.0.1:8787
pnpm dashboard           # standalone read-only dashboard at http://127.0.0.1:8788, 1h delayed
pnpm report              # capped 24h results -> data/reports/24h-report.md and .json
pnpm report --backup     # also takes an online-safe SQLite backup into data/backups/
```

All settings are in `.env.example` and `src/config.ts`. State lives in one SQLite file (`data/hydra-lite.db`); open positions and history survive a restart. Delete it to start fresh.

## How CoinGecko API is used

CoinGecko is the only market-data source. Every call goes through one client (`src/coingecko/client.ts`) with one rate budget shared by all units; exits are served first, so open positions are never starved by scouting.

| Endpoint | Used by | For |
|---|---|---|
| `/onchain/networks/solana/trending_pools`, `/new_pools` | spot discovery | finding candidates |
| `/onchain/pools/megafilter` | spot discovery | megafilter and Established Coins lanes |
| `/onchain/networks/solana/tokens/{mint}/info` | spot verify | GT score, mint/freeze authority, holder split, honeypot flag |
| `/onchain/networks/solana/tokens/{mint}/top_holders`, `/top_traders` | spot verify | concentration, profitable wallets in the coin |
| `/onchain/networks/solana/pools/{pool}/trades` | spot verify | recent buy/sell flow |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=24` | trader (pre-entry) | 5m candle structure for spot and stock candidates, at most once per candle per coin; the cage's chart rails read the same rows |
| `/rwas/list`, `/rwas/{id}` | Tokenized Stocks scout | stock → Solana token address |
| `/onchain/networks/solana/tokens/multi/{mints}` | Tokenized Stocks scout | on-chain price, top pool, liquidity, volume |
| `/rwas/markets` | Tokenized Stocks scout | tokenized market price |
| `/derivatives` | perps scout, stocks scout, executor, exits | funding, open interest, basis, perp marks, underlying stock price |
| `/derivatives/exchanges/list` | perps scout | which venues are Solana venues (once a day) |
| `/onchain/simple/networks/solana/token_price/{mints}` | cage, exits, missed-runner tracker | reference price for the price-gap check; position marks; +1h/+2h re-checks of skipped coins (lowest priority) |
| `/onchain/networks/solana/tokens/{mint}` | executor, cage | token decimals |

The dashboard shows each endpoint's call count for the day (as of its 1h-delayed watermark). Powered by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

- Every spot and stock candidate is a Solana token (mint address); every coin shown links its full mint to Solscan.
- Paper fills are priced from **live Jupiter quotes** (USDC ⇄ token), and the cage refuses a buy with no sell route back to USDC.
- With `REAL_TRADING=true`, cage-approved spot entries and exits are real Jupiter swaps signed by a local keypair: the transaction's fee payer must be our key and every instruction's program must be on an allowlist before it is signed. Caps: `REAL_MAX_TRADE_USD` (≤ $100) per trade, `REAL_DAILY_CAP_USD` per day. Use a fresh wallet holding only what you are willing to lose.

## Perps (watch-only)

Perps are experimental and paper-only; the cage refuses any perp in real mode. The perps scout reads CoinGecko `/derivatives` (funding, open interest, basis) for a fixed list of Solana-ecosystem coins and prefers a Solana venue when one lists the coin. Paper perps would fill at the `/derivatives` price, and paper perp P&L does not accrue funding.

During the 24h run the scout surfaced one candidate (the SOL perp, with a low scout score and not on a Solana venue), and the trader never found an edge to enter: **0 perp trades**.

## 24-Hour Paper Run & Disclosures

- **Window:** 2026-12-14 06:06:29 UTC to 2026-12-15 06:06:29 UTC.
- **Account:** $1,000 paper account. Paper only (`REAL_TRADING` off).
- **Source:** every figure below comes from `pnpm report`, which caps everything at the 24h mark.

| Metric | All trades | Excluding manual exits |
|---|---|---|
| Equity at 24h | **$1,006.62 (+0.66%)** | $1,004.63 (+0.46%) |
| Realized P&L | +$6.63 | +$4.64 |
| Wins / losses | 16 / 28 (44 closed) | 14 / 27 (41 closed) |
| Win rate | 36.4% | 34.2% |
| Profit factor | 1.27 | 1.19 |
| Expectancy per trade | +$0.151 | +$0.113 |
| Max realized drawdown | $9.84 (0.98%) | $9.84 (0.98%) |
| Closed trades: spot / tokenized stocks / perps | 37 / 7 / 0 | 34 / 7 / 0 |

- **At the 24h mark:** cash $927.63, five positions open at a $79 cost (four spot, one tokenized stock, NVDAx) with −$0.01 unrealized at the dashboard marks. Positions still open at the cutoff are valued, not closed.
- **By market (realized):** spot +$7.42 (12W / 25L), tokenized stocks −$0.78 (4W / 3L), perps watch-only.
- **By exit:** take-profit 2 of 2 won (+$12.19), time-stop 4 of 4 won (+$4.01), stop-loss 0 of 2 (−$5.66), trader-chosen exits 8 of 33 won (−$5.90).
- **Cage:** 96 proposals, 49 entries and 33 exits allowed, 14 refused (`chart_farm` 4, `max_positions` 4, `chart_bleed` 3, `stale_candidate` 2, `already_open` 1).
- **CoinGecko:** 27,230 API calls in the window, the only market-data source (Jupiter quotes are used for paper fills only).
- The missed-runner tracker was added after the window and went live at the post-run restart, so it has no data in this run.

### Disclosures

- **Manual exits.** 3 positions, all UGR spot, were closed by the operator and are tagged `manual_farm_cleanup`: two at 19:05 UTC (+$1.563, +$0.477) and one at 20:55 UTC (−$0.045), net +$1.995. They were closed by hand after the `chart_farm` rail showed UGR's chart matched a bot-made staircase. The report shows every result with and without them.
- **Code changes and restarts.** The code was updated during the run, and the paper process restarted 7 times (17:05, 17:07, 18:40, 20:55, 21:21 and 21:36 UTC on Dec 14, 01:10 UTC on Dec 15). Open positions and history persist in SQLite across restarts. The host was down from 20:45:58 to 20:55:05 UTC (about 9 min, no trading or exit checks in that gap). The full change history is in git.
- **Paper fill assumptions.** Spot and stock fills are at the live Jupiter quote (USDC ⇄ token, which includes route price impact). No Solana network or priority fees and no execution slippage beyond the quote are charged. Perps fill at the CoinGecko `/derivatives` price with no funding. Real-mode code exists but was off.
- **Small sample.** One 24h run and dozens of trades. It is not evidence of future performance.

## Safety notes

- The LLM never holds keys and never sets rails; rails are env settings read by plain code.
- Self-learning can only make entries stricter (see above). It never reads or changes a rail, the daily loss halt or the program allowlist.
- Exits are never blocked by the kill switch, the daily loss halt or learning.
- No key is ever committed: `.env` and keypair files are git-ignored.
- This is experimental software, not financial advice.

## Built during the hackathon

Everything in this repository was written from 2026-12-06 onward for Long Tail. It is a new, separate codebase inspired by the design of HYDRA, the author's hosted trading agent; no code from that product is included.

## License

MIT
