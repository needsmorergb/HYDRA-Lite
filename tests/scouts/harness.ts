import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../src/config.js';
import { CoinGecko } from '../../src/coingecko/client.js';
import type { Ctx } from '../../src/context.js';
import { Store } from '../../src/db.js';

export function fixture<T = any>(name: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}.json`, import.meta.url)), 'utf8')) as T;
}

/** A route returns a JSON body, or a number for an HTTP error status. */
export type Route = (url: URL) => unknown;
export type Routes = Record<string, Route | unknown>;

export interface Harness {
  ctx: Ctx;
  calls: string[]; // pathname (without the /api/v3 prefix) of every request, in order
  logs: string[];
}

/** Serve fixtures by path through the real CoinGecko client (lanes, accounting) with a fake fetch. Longest key prefix wins. */
export function makeHarness(routes: Routes, tier: 'pro' | 'demo' = 'pro', env: Record<string, string> = {}): Harness {
  const cfg = loadConfig({
    COINGECKO_API_KEY: 'test-key',
    COINGECKO_API_TIER: tier,
    COINGECKO_CALLS_PER_MIN: '60000',
    LLM_API_KEY: 'test',
    ...env,
  });
  const calls: string[] = [];
  const logs: string[] = [];
  const keys = Object.keys(routes).sort((a, b) => b.length - a.length);
  const fetchImpl = (async (input: URL | string) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v3/, '');
    calls.push(path);
    const key = keys.find((k) => path === k || path.startsWith(k));
    if (!key) return new Response('not found', { status: 404 });
    const r = routes[key];
    const body = typeof r === 'function' ? (r as Route)(url) : r;
    if (typeof body === 'number') return new Response('err', { status: body });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const store = new Store(':memory:');
  const cg = new CoinGecko(cfg, store, fetchImpl);
  return { ctx: { cfg, store, cg, log: (u, m) => logs.push(`${u}: ${m}`) }, calls, logs };
}

export const AVA = 'DKu9kykSfbN5LBfFXtNNDPaX35o4Fv6vJ9FKk7pZpump';
export const AVA_POOL = 'GjvW8JQSpKG5ogjyD3zozfaeJSShTajS5ZFrexT8L12k';

/** token info fixture with attribute overrides (the real AVA capture has a 77% top-10 share, so tests override it). */
export function info(over: Record<string, unknown> = {}, top10 = 30) {
  const f = fixture('token_info');
  f.data.attributes.holders.distribution_percentage.top_10 = String(top10);
  Object.assign(f.data.attributes, over);
  return f;
}
