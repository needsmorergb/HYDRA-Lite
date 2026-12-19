# HYDRA-lite

A small autonomous trading swarm for Solana, driven by CoinGecko API data.
**Scouts propose, an LLM trader (HYDRA) decides, and a deterministic risk cage gates every entry.** Exits always run.

**Live showcase (public, 1 hour delayed): [hydraswarm.si/lite](https://hydraswarm.si/lite)** · **Demo video: [Loom](https://www.loom.com/share/2926ec9c20e0453a84b1ef023491a253)**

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
  EX --> EXW["Exit watcher: stop-loss / take-profit / profit floor / time stop"]
```

| Unit | Job |
|---|---|
| **Spot scout team** | Two workers sharing one candidate stream. *Discovery* polls one lane per minute (see below). *Verify* screens each coin: GT score (liquidity-tiered, see below), mint and freeze authority, honeypot flag, top-10 holder share, and with a pro key also top holders, profitable top traders and recent buy/sell flow. |
| **Tokenized Stocks scout** | Finds tokenized stocks on Solana, prices them on-chain and compares them with CoinGecko's tokenized market price and the underlying price (premium / discount). |
| **Perps scout** | Watch-only and experimental: funding rate, open interest change and basis from CoinGecko `/derivatives`. See [Perps](#perps-watch-only). |
| **HYDRA trader** | Any OpenAI-compatible model. Sees verified candidates with their evidence, open positions, the rails and the coins cooling down; returns JSON decisions with reasons. Before each entry it reads the coin's 5-minute pool candles (below). |
| **Risk cage** | Deterministic checks: kill switch, daily loss halt ($20, 2% of the $1,000 paper account), at most 2 entries per spot coin per 48 h, a 1 h pause on spot entries after 3 spot losses in a row, max positions (separate spot and stock budgets), max equity deployed, position size and cash, liquidity, GT score, staleness, chart rails, a 1h buy/sell ratio of at least 1.3 on spot, re-entry cooldowns, Jupiter buy route, **price gap between the Jupiter quote and CoinGecko's on-chain price**, sell route and round-trip impact. Every refusal is stored with its code. |
| **Exit watcher** | Marks every open position from CoinGecko prices every 30 s and closes on stop-loss (−7% spot, −15% stocks and perps), take-profit (+30%), the profit floor or time stop (240 min). Profit floor (`trail_stop`), stepped for spot by the best mark (`peakPrice`): a +5% peak locks in +1% (break-even after costs), +8% locks +3%, +15% locks +10%, +25% locks +20%, and from +8% the floor trails 5 points under the peak (7 from +25%) when that is higher. A higher peak never lowers the floor. Stocks and perps arm at +3% and trail 8% under the peak. No floor sits under break-even plus the full execution cost and a 0.1% margin (never under +0.5%), so a protected winner does not round-trip into a loss. While a position is above its armed floor, the trader's own exit is dropped unless it states a hard thesis break (see below), so winners trail. Runs even when entries are blocked. |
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

Before the trader sees a spot or tokenized-stock candidate, it fetches **CoinGecko onchain 5m pool OHLCV** (24 candles, the last 2 h), at most once per candle per coin. The summary (distance from the 2h high and low, 3/6-candle momentum, green share, upper wicks, volume trend) is written onto the candidate as evidence, so the trader cites it and the cage reads it. A new pool with few or no candles is marked as such, never guessed.

The cage then applies hard **spot chart rails** to those same candles (no extra API call), checked in this order:

| Code | Refuses |
|---|---|
| `chart_unseen` | No blind buys: no chart read, candles older than 15 min, fewer than 6 candles, or no candle for 15+ min. |
| `chart_farm` | A bot-made chart: a staircase (18+ candles, at least +4% off the 2h low, 60%+ green, no candle closing more than 0.75% red), or 50+ sampled recent trades averaging under $10. **Sticky:** once a coin is refused as `chart_farm`, it stays refused for 24 h (`farm_quarantine`), even if its chart later looks clean. |
| `chart_dump` | 25%+ under the 2h high, or 15%+ under it with the last 3 and 6 candles still falling. |
| `chart_bleed` | Last 3 and 6 candles both down, with at most 2 of the last 6 green. |
| `chart_distribution` | Upper wicks averaging 45%+ of the last 3 candles' range on fading volume, or 60%+ on any volume. |

After the chart rails, two **bundle and farm rails** run on every spot entry (`src/scouts/farm.ts`):

| Code | Refuses |
|---|---|
| `farm_quarantine` | A coin that verify or the cage refused in the last 24 h as a proven farm, bundle or unsafe token (`chart_farm`, `thin_holders`, `wash_volume`, `top10_concentrated`, an active mint or freeze authority, `honeypot`). This stops a coin from flip-flopping around a line, for example top-10 holders at 61%, then 59%, then 62%. |
| `thin_holders` | Fewer than 500 token holders, meaning a few wallets (a bundle) hold the float. |
| `wash_volume` | 24 h volume at 50x or more of the pool's liquidity: the same money churned by bots. |

The trader is not shown these coins at all.

Last, the **buy-flow rail** (`src/cage/flow.ts`) wants buyers in the lead. It reads the last-hour buy and sell counts already on the candidate and fails closed:

| Code | Refuses |
|---|---|
| `weak_buy_flow` | Last-hour buys ÷ sells under `SPOT_MIN_H1_BUY_SELL_RATIO` (1.3). |
| `buy_flow_unknown` | Buy or sell count missing, or zero sells in the hour, so there is no ratio to read. |

The trader sees the minimum as `rails.spotMinH1BuySellRatio`. Stocks and perps are not affected, and exits are never blocked. The 1.3 line was picked from this swarm's own 98 closed paper spot trades, so it is fitted to that sample and not proof of future results.

### Cooldowns and entry limits

Fixed rules in plain code (`src/cage/cooldown.ts`), read from the swarm's own closed trades. They only refuse entries; exits are never blocked.

- **Cooldowns.** A coin just exited sits out 30 min, 2 h after a loss, 6 h after two losses in a row (`cooldown`). A coin that lost twice within 24 h, wins in between or not, sits out until the older of those losses is 24 h old (`COIN_MAX_LOSSES_24H`, rule `coin_loss_cap`).
- **Spot entry cap.** A spot coin gets at most 2 entries per rolling 48 h, win or lose (`SPOT_MAX_ENTRIES_48H`, code `coin_entry_cap`).
- **Spot loss pause.** After 3 spot losses in a row no new spot entry opens for 60 min, and each further loss in the run starts the hour again (`SPOT_LOSS_STREAK`, `SPOT_LOSS_PAUSE_MIN`, code `loss_pause`). Stocks and perps are not affected by the two spot rules.

### Slot budgets, stops and paper costs

- **Two slot budgets.** Spot (and perps) use `MAX_OPEN_POSITIONS` (5). Tokenized stocks have their own, `MAX_STOCK_POSITIONS` (2), refused as `max_stock_positions`. An open stock never takes a spot slot. Both budgets share the one `MAX_DEPLOYED_PCT` (75%) cap on equity deployed. The trader sees `rails.slots.spot` and `rails.slots.stock`; `/api/state` and the dashboard show both.
- **Stops per market.** Spot stops at −7% (`SPOT_STOP_LOSS_PCT`); stocks and perps keep −15% (`STOP_LOSS_PCT`).
- **Stops are fixed:** −7% spot, −15% stocks and perps. The trader sees each position's own `stopLossPct`.
- **Paper execution cost.** When the cage measured a live Jupiter round trip at entry, the paper fills already carry the pool fee and the quoted impact, so a close is charged only the friction left: a slippage buffer (`PAPER_SLIPPAGE_BUFFER_BPS`, 15 bps of size) plus a transaction fee per swap (`PAPER_TX_FEE_USD`, $0.005, two swaps). With no quote the full fallback applies: 1.0% for spot and perps, 0.3% for stocks (`PAPER_COST_FALLBACK_SPOT_BPS`, `PAPER_COST_FALLBACK_STOCK_BPS`). Each closed trade stores `grossPnlUsd`, `feeUsd` and the net `pnlUsd`; cash and all trade statistics use the net figure. Trades closed before this change keep their original figures.
- **Telemetry.** Every open position records its best and worst mark with times (`peakPrice`/`peakAt`, `troughPrice`/`troughAt`, so MAE is measured) and its last mark time. Each close records the mark that triggered it, the slippage against that mark, how far a stop filled past its trigger, the lane and the pool liquidity at entry.

### Trader guard

Plain code checks every decision before the cage sees it:

- A decision whose reason cites no numbers is dropped.
- An exit whose own reason argues for holding (for example "keep the position open", "thesis not broken" or "…; holding.") is dropped and logged, never executed.
- An exit of a winner that is above its armed profit floor is dropped and logged, so the floor can trail. So is an exit of a green spot position under +10% (`SPOT_MIN_GREEN_EXIT_PCT`): no small scalps. Exits at or below break-even always pass. A held-back exit passes only when the reason states a hard thesis break: the pool was drained or the liquidity pulled, the token turned unsafe (honeypot, mint or freeze authority active), or the thesis is broken outright with no profit-taking in the same reason (`src/trader/exit-reason.ts`). Stop-loss, take-profit, floor and time stop are code exits and are never held back.

### Dashboard

`pnpm dashboard` runs the dashboard as its own process beside the swarm. It opens the swarm's database **read-only** and keeps its own price marks and API-call snapshots in `data/dashboard.db`.

- Everything is shown **1 hour delayed** (`DASHBOARD_DELAY_MIN`, default 60): equity curve, realized and marked P&L, wins and losses, spot / stocks / perps funnels, open and closed positions with Solscan and DexScreener links, every proposal next to its cage verdict, and CoinGecko call counts per endpoint.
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
| `/onchain/networks/solana/tokens/{mint}/info` | spot verify | GT score, mint/freeze authority, holder count and split, honeypot flag |
| `/onchain/networks/solana/tokens/{mint}/top_holders`, `/top_traders` | spot verify | concentration, profitable wallets in the coin |
| `/onchain/networks/solana/pools/{pool}/trades` | spot verify (Pro) | recent buy/sell flow; average trade size for the farm check |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=24` | trader (pre-entry) | 5m candle structure for spot and stock candidates, at most once per candle per coin; the cage's chart rails read the same rows |
| `/rwas/list`, `/rwas/{id}` | Tokenized Stocks scout | stock → Solana token address |
| `/onchain/networks/solana/tokens/multi/{mints}` | Tokenized Stocks scout | on-chain price, top pool, liquidity, volume |
| `/rwas/markets` | Tokenized Stocks scout | tokenized market price |
| `/derivatives` | perps scout, stocks scout, executor, exits | funding, open interest, basis, perp marks, underlying stock price |
| `/derivatives/exchanges/list` | perps scout | which venues are Solana venues (once a day) |
| `/onchain/simple/networks/solana/token_price/{mints}` | cage, exits | reference price for the price-gap check; position marks |
| `/onchain/networks/solana/tokens/{mint}` | executor, cage | token decimals |

The dashboard shows each endpoint's call count for the day (as of its 1h-delayed watermark). Powered by [CoinGecko API](https://www.coingecko.com/en/api).

## How Solana is used

- Every spot and stock candidate is a Solana token (mint address); every coin shown links its full mint to Solscan.
- Paper fills are priced from **live Jupiter quotes** (USDC ⇄ token), and the cage refuses a buy with no sell route back to USDC.
- With `REAL_TRADING=true`, cage-approved spot entries and exits are real Jupiter swaps signed by a local keypair: the transaction's fee payer must be our key and every instruction's program must be on an allowlist before it is signed. Caps: `REAL_MAX_TRADE_USD` (≤ $100) per trade, `REAL_DAILY_CAP_USD` per day. Use a fresh wallet holding only what you are willing to lose.

## Standalone vs. Hydra Hosted

This repo is the open, self-contained HYDRA-Lite. It runs on a CoinGecko Pro key alone. The hosted version at [hydraswarm.si](https://hydraswarm.si) adds managed data and execution that are not part of this repo.

| | HYDRA-Lite (public, standalone: this repo) | Hydra Hosted ([hydraswarm.si](https://hydraswarm.si)) |
|---|---|---|
| Market intelligence | CoinGecko Pro API (discovery, verify, candles, prices) | Same |
| Executable pricing | Jupiter Quote & Swap API | Same |
| Chain reads | Solana RPC | Managed real-time Solana Yellowstone gRPC pool and graduation streams |
| Flow | CoinGecko pool trades | Wallet-attributed swap flow |
| Wallet signal | CoinGecko top traders | 24h-lagged, non-sniper smart-wallet track-record confluence |
| Filters and risk | Safety and farm filters, hard risk cage | Same |
| Execution | Paper by default; optional capped real swaps from a local keypair | 24/7 multi-account Hermes trading, custodial execution |

The hosted-only features are a managed service. They are not included in this repo and are not self-hostable.

## Market Microstructure & Research Sources

HYDRA-Lite does not try to win the first second after a launch. It reads flow and structure, prices every entry and exit with an executable Jupiter quote, and relies on the risk cage and exit discipline. The public research below is why.

- **Most Pump.fun traders lose money.** In most months of 2024–2025, 50% or fewer of Pump.fun traders were profitable; the low was 30.1% in June 2025.
  [CoinGecko Research](https://www.coingecko.com/research/publications/pump-fun-traders-are-making-a-comeback) · [Decrypt](https://decrypt.co/300403/pump-fun-traders-millionaires?amp=1) · [Cointelegraph / Dune](https://cointelegraph.com/news/pump-fun-crypto-traders-majority-do-not-realize-profits-dune-data)
- **Copying top wallets mostly does not work.** Only 26% of $752.5M in top-wallet gains could be replicated by ordinary trading; the rest came from sniping, bundling, insiders and sandwiching.
  [CryptoSlate / Bitquery](https://cryptoslate.com/pump-funs-biggest-winners-may-be-impossible-to-copy-as-752-million-study-exposes-hidden-trading-gap/)
- **Sandwich MEV and snipers own the first blocks.** 96% of Solana sandwich activity hits the Pump curve and PumpSwap, and snipers dominate fresh Pump.fun launches.
  [CryptoSlate / Bitquery](https://cryptoslate.com/solana-sandwich-bots-took-29-7-million-before-costs-bitquery-estimates/) · [arXiv 2612.13805](https://arxiv.org/pdf/2612.13805) · [SBFC 2025 paper](https://sbfc.sydney.edu.au/2025/papers/SBFC2025_4G3_P154.pdf)
- **Graduation changes the market.** A Pump.fun coin graduates to PumpSwap at about 85 SOL, and BOOST adds post-migration auto-buys, so liquidity and flow after graduation differ from the bonding curve.
  [arXiv 2602.14860](https://arxiv.org/html/2602.14860v1) · [The Block (PumpSwap)](https://www.theblock.co/post/347360/pump-fun-launches-dex-called-pumpswap-to-instantly-migrate-graduated-tokens) · [The Block (BOOST)](https://theblock.co/post/409815/pump-fun-token-graduation-rate-jumps-boost-changes-launch-incentives) · [DEXTools 2026 guide](https://www.dextools.io/tutorials/what-is-pump-fun-solana-memecoin-launchpad-2026)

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

### Disclosures

- **Manual exits.** 3 positions, all UGR spot, were closed by the operator and are tagged `manual_farm_cleanup`: two at 19:05 UTC (+$1.563, +$0.477) and one at 20:55 UTC (−$0.045), net +$1.995. They were closed by hand after the `chart_farm` rail showed UGR's chart matched a bot-made staircase. The report shows every result with and without them.
- **Code changes and restarts.** The code was updated during the run, and the paper process restarted 7 times (17:05, 17:07, 18:40, 20:55, 21:21 and 21:36 UTC on Dec 14, 01:10 UTC on Dec 15). Open positions and history persist in SQLite across restarts. The host was down from 20:45:58 to 20:55:05 UTC (about 9 min, no trading or exit checks in that gap). The full change history is in git. The code has also changed since this run, and some parts that were active then have been removed, so the current version is not the exact code behind these figures.
- **Paper fill assumptions.** Spot and stock fills are at the live Jupiter quote (USDC ⇄ token, which includes route price impact). No Solana network or priority fees and no execution slippage beyond the quote are charged. Perps fill at the CoinGecko `/derivatives` price with no funding. Real-mode code exists but was off.
- **Small sample.** One 24h run and dozens of trades. It is not evidence of future performance.

## Safety notes

- The LLM never holds keys and never sets rails; rails are env settings read by plain code.
- No rail changes itself: limits, stops and cooldowns stay at their configured values while the swarm runs.
- Code exits are never blocked, and the trader's exits are never blocked by the kill switch, the daily loss halt, cooldowns or the spot entry limits.
- No key is ever committed: `.env` and keypair files are git-ignored.
- This is experimental software, not financial advice.

## Built during the hackathon

Everything in this repository was written from 2026-12-06 onward for Long Tail. It is a new, separate codebase inspired by the design of HYDRA, the author's hosted trading agent; no code from that product is included.

## License

MIT
