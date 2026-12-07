import { createServer } from 'node:http';
import { ATTRIBUTION, ATTRIBUTION_URL } from '../coingecko/client.js';
import type { Ctx } from '../context.js';
import { PAGE } from './page.js';

/** Local dashboard: one HTML page plus one read-only JSON endpoint. Binds to 127.0.0.1 only. */
export function startWeb(ctx: Ctx): () => void {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(snapshot(ctx)));
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    res.writeHead(404).end('not found');
  });
  server.listen(ctx.cfg.PORT, '127.0.0.1', () => ctx.log('web', `dashboard on http://127.0.0.1:${ctx.cfg.PORT}`));
  return () => server.close();
}

// ACCOUNT MATH: switch to src/account.ts (trader worker) at merge; this inline version is temporary.
export function snapshot(ctx: Ctx) {
  const { store, cfg } = ctx;
  const positions = store.listPositions(undefined, 200);
  const open = positions.filter((p) => p.status === 'open');
  const closed = positions.filter((p) => p.status === 'closed');
  const realized = closed.filter((p) => p.mode === 'paper').reduce((s, p) => s + (p.pnlUsd ?? 0), 0);
  const openPaper = open.filter((p) => p.mode === 'paper').reduce((s, p) => s + p.sizeUsd, 0);
  return {
    now: Date.now(),
    mode: cfg.REAL_TRADING ? 'real' : 'paper',
    coingeckoTier: cfg.COINGECKO_API_TIER,
    model: cfg.LLM_MODEL,
    account: {
      startUsd: cfg.PAPER_START_USD,
      realizedUsd: realized,
      cashUsd: cfg.PAPER_START_USD + realized - openPaper,
      openUsd: openPaper,
      wins: closed.filter((p) => (p.pnlUsd ?? 0) > 0).length,
      losses: closed.filter((p) => (p.pnlUsd ?? 0) <= 0).length,
    },
    rails: {
      maxPositionUsd: cfg.MAX_POSITION_USD,
      maxOpenPositions: cfg.MAX_OPEN_POSITIONS,
      dailyLossLimitUsd: cfg.DAILY_LOSS_LIMIT_USD,
      minLiquidityUsd: cfg.MIN_LIQUIDITY_USD,
      minGtScore: cfg.MIN_GT_SCORE,
      maxPriceGapBps: cfg.MAX_PRICE_GAP_BPS,
      stopLossPct: cfg.STOP_LOSS_PCT,
      takeProfitPct: cfg.TAKE_PROFIT_PCT,
      maxHoldMin: cfg.MAX_HOLD_MIN,
      killSwitch: cfg.KILL_SWITCH,
    },
    open,
    closed: closed.slice(0, 50),
    decisions: store.recentDecisions(40),
    candidates: {
      spot: store.listCandidates({ kind: 'spot', limit: 25 }),
      stock: store.listCandidates({ kind: 'stock', limit: 15 }),
      perp: store.listCandidates({ kind: 'perp', limit: 15 }),
    },
    events: store.recentEvents(60),
    coingeckoCallsToday: store.callsToday(),
    attribution: { text: ATTRIBUTION, url: ATTRIBUTION_URL },
  };
}
