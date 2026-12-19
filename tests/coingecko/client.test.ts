import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { CoinGecko, statusClass } from '../../src/coingecko/client.js';
import { Store } from '../../src/db.js';

describe('CoinGecko call status classes', () => {
  it('maps HTTP statuses to ok / 404 / 429 / 5xx / 4xx', () => {
    expect([200, 204, 404, 429, 500, 503, 400, 401].map(statusClass)).toEqual(['ok', 'ok', '404', '429', '5xx', '5xx', '4xx', '4xx']);
  });

  it('counts every call outcome per endpoint per day, including network errors', async () => {
    const cfg = loadConfig({ COINGECKO_API_KEY: 'k', COINGECKO_CALLS_PER_MIN: '60000', LLM_API_KEY: 't' });
    const store = new Store(':memory:');
    const answers: (number | 'throw')[] = [200, 404, 429, 502, 'throw', 200];
    const f = (async () => {
      const a = answers.shift()!;
      if (a === 'throw') throw new TypeError('fetch failed');
      return new Response(a === 200 ? '{}' : 'x', { status: a });
    }) as typeof fetch;
    const cg = new CoinGecko(cfg, store, f);
    for (let i = 0; i < 6; i++) await cg.get('/onchain/networks/solana/trending_pools', {}, 'discovery').catch(() => undefined);
    expect(store.callStatusOn()).toEqual({ ok: 2, '404': 1, '429': 1, '5xx': 1, net_err: 1 });
    // The plain call counter still counts every attempt, network errors included.
    const day = new Date().toISOString().slice(0, 10);
    const total = (store.db.prepare('SELECT SUM(calls) AS n FROM api_calls WHERE day = ?').get(day) as { n: number }).n;
    expect(total).toBe(6);
  });
});
