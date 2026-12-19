import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePath } from '../../src/coingecko/client.js';
import { Store } from '../../src/db.js';
import { MarkBook } from '../../src/web/markbook.js';
import { dashboardHandler } from '../../src/web/server.js';
import { dashboardView } from '../../src/web/view.js';
import type { Proposal } from '../../src/types.js';
import { cand, makeCfg, MINT, pos } from '../trader/helpers.js';

const NOW = Date.parse('2026-12-14T18:00:00Z');
const MIN = 60_000;
const AS_OF = NOW - 60 * MIN;
const OTHER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2';

/** Run `fn` with Date.now() pinned to `t` (verdicts and events are stamped by the store with Date.now()). */
function at<T>(t: number, fn: () => T): T {
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t);
  try {
    return fn();
  } finally {
    spy.mockRestore();
  }
}

function proposal(id: string, createdAt: number, candidateId = `spot:${MINT}`): Proposal {
  return { id, candidateId, action: 'enter', side: 'long', sizeUsd: 50, reason: `reason ${id}`, positionId: null, createdAt };
}

/** A store and mark book with rows on both sides of the 1h watermark. */
function seeded() {
  const cfg = makeCfg({ PAPER_START_USD: '1000' });
  const store = new Store(':memory:');
  const book = new MarkBook(':memory:');

  // Candidates: one found before the watermark (its row last updated after it), one found after.
  store.upsertCandidate(cand({ pool: POOL, firstSeenAt: AS_OF - 30 * MIN, updatedAt: AS_OF + 5 * MIN }));
  store.upsertCandidate(cand({ id: `spot:${OTHER}`, mint: OTHER, symbol: 'LATE', firstSeenAt: AS_OF + MIN, updatedAt: AS_OF + MIN }));

  // Positions.
  store.savePosition(pos({ id: 'closed-before', openedAt: AS_OF - 30 * MIN, closedAt: AS_OF - 10 * MIN, status: 'closed', exitPrice: 1.1, exitReason: 'take_profit', pnlUsd: 5 }));
  store.savePosition(pos({ id: 'closed-after', openedAt: AS_OF - 20 * MIN, closedAt: AS_OF + 5 * MIN, status: 'closed', exitPrice: 0.9, exitReason: 'stop_loss', pnlUsd: -3 }));
  store.savePosition(pos({ id: 'opened-after', openedAt: AS_OF + MIN, symbol: 'LATE' }));
  store.savePosition(pos({ id: 'opened-at-boundary', openedAt: AS_OF }));

  // Proposals and verdicts.
  store.addProposal(proposal('p-before', AS_OF - 5 * MIN));
  at(AS_OF - 4 * MIN, () => store.addVerdict({ proposalId: 'p-before', allowed: false, code: 'max_positions', detail: '', sizeUsd: 0 }));
  store.addProposal(proposal('p-verdict-after', AS_OF - 2 * MIN));
  at(AS_OF + 2 * MIN, () => store.addVerdict({ proposalId: 'p-verdict-after', allowed: true, code: 'ok', detail: '', sizeUsd: 50 }));
  store.addProposal(proposal('p-after', AS_OF + MIN));
  at(AS_OF + MIN + 1, () => store.addVerdict({ proposalId: 'p-after', allowed: true, code: 'ok', detail: '', sizeUsd: 50 }));

  // Events.
  at(AS_OF - 50 * MIN, () => store.event('spot-verify', 'verified', { mint: MINT }));
  at(AS_OF, () => store.event('spot-verify', 'verified', { mint: MINT }));
  at(AS_OF + 1, () => store.event('spot-verify', 'verified', { mint: OTHER }));
  at(AS_OF + 30 * MIN, () => store.event('trader', 'skip', {}));

  // Mark and call snapshots.
  book.record(AS_OF - MIN, 2, new Map([['closed-after', 1.2], ['opened-at-boundary', 1.0]]), [{ endpoint: '/simple/price', calls: 3 }]);
  book.record(AS_OF + MIN, 3, new Map([['closed-after', 2.0], ['opened-at-boundary', 2.0], ['opened-after', 2.0]]), [{ endpoint: '/simple/price', calls: 10 }]);

  return { cfg, store, book };
}

/** Every timestamp-like field in the payload, with its path. */
function timestamps(v: unknown, path = '$', out: [string, number][] = []): [string, number][] {
  if (Array.isArray(v)) v.forEach((x, i) => timestamps(x, `${path}[${i}]`, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === 'number' && /^(at|t|createdAt|openedAt|closedAt|updatedAt|firstSeenAt|markedAt|firstSnapshotAt|startedAt)$/.test(k)) out.push([`${path}.${k}`, x]);
      else timestamps(x, `${path}.${k}`, out);
    }
  }
  return out;
}

describe('dashboard 1h delay filter', () => {
  it('excludes every row stamped after now - 60m, and the boundary row is shown', () => {
    const v = dashboardView(seeded(), NOW);
    expect(v.asOf).toBe(AS_OF);

    const ids = [...v.open, ...v.closed].map((p) => p.id).sort();
    expect(ids).toEqual(['closed-after', 'closed-before', 'opened-at-boundary']);
    expect(ids).not.toContain('opened-after');

    expect(v.decisions.map((d) => d.proposal.id)).toEqual(['p-verdict-after', 'p-before']);
    expect(v.lanes.spot.found).toBe(1);
    expect(v.lanes.spot.verified).toBe(2); // the one at AS_OF counts, the one at AS_OF+1ms does not
    expect(v.trader.skips).toBe(0);
  });

  it('shows a position closed after the watermark as still open, with no exit data', () => {
    const v = dashboardView(seeded(), NOW);
    const p = v.open.find((x) => x.id === 'closed-after');
    expect(p).toMatchObject({ status: 'open', closedAt: null, exitPrice: null, exitReason: null, pnlUsd: null });
    expect(v.closed.map((x) => x.id)).toEqual(['closed-before']);
    expect(v.account.realizedUsd).toBe(5);
    expect(v.account.wins).toBe(1);
    expect(v.account.losses).toBe(0);
  });

  it('hides a verdict written after the watermark, and evidence last updated after it', () => {
    const v = dashboardView(seeded(), NOW);
    const pending = v.decisions.find((d) => d.proposal.id === 'p-verdict-after');
    expect(pending?.verdict).toBeNull();
    expect(v.decisions.find((d) => d.proposal.id === 'p-before')?.verdict?.code).toBe('max_positions');
    expect(pending?.evidence).toEqual([]);
  });

  it('uses only mark and API snapshots taken at or before the watermark', () => {
    const v = dashboardView(seeded(), NOW);
    expect(v.account.markedAt).toBe(AS_OF - MIN);
    expect(v.open.find((x) => x.id === 'closed-after')?.mark?.price).toBe(1.2);
    expect(v.curve.marked.map((p) => p.t)).toEqual([AS_OF - MIN]);
    expect(v.calls?.total).toBe(3);
    expect(v.calls?.at).toBe(AS_OF - MIN);
  });

  it('every open, closed and decision row carries the full mint and pool, for copy and DexScreener links', () => {
    const v = dashboardView(seeded(), NOW);
    const rows = [...v.open, ...v.closed, ...v.decisions];
    expect(rows.length).toBe(5);
    for (const r of rows) expect(r).toMatchObject({ mint: MINT, pool: POOL });
    expect(MINT.length).toBeGreaterThan(40); // the full address, never shortened
    // The token found after the watermark never leaks through its identity.
    expect(JSON.stringify(v)).not.toContain(OTHER);
  });

  it('carries no timestamp later than the watermark anywhere in the payload', () => {
    const v = dashboardView(seeded(), NOW);
    const late = timestamps(v).filter(([, t]) => t > AS_OF);
    expect(late).toEqual([]);
  });

  it('a later clock reveals the rows once they are an hour old', () => {
    const v = dashboardView(seeded(), NOW + 61 * MIN);
    expect(v.decisions.map((d) => d.proposal.id)).toContain('p-after');
    expect(v.closed.map((p) => p.id)).toContain('closed-after');
    expect(v.calls?.total).toBe(10);
  });
});

describe('dashboard state cost', () => {
  it('reads positions the same number of times however many marks the curve has', () => {
    const { cfg, store, book } = seeded();
    const reads = () => {
      const spy = vi.spyOn(store, 'listPositions');
      const v = dashboardView({ cfg, store, book }, NOW);
      const n = spy.mock.calls.length;
      spy.mockRestore();
      return { n, points: v.curve.marked.length };
    };
    const before = reads();
    for (let i = 1; i <= 50; i++) book.record(AS_OF - 60 * MIN + i * 1000, 0, new Map(), []);
    const after = reads();
    expect(after.points).toBe(before.points + 50);
    expect(after.n).toBe(before.n);
  });

  it('public viewers share one build for 15s; a private dashboard builds every time', async () => {
    for (const [over, builds] of [[{ DASHBOARD_PUBLIC: 'true' }, [1, 1, 2]], [{ DASHBOARD_PASSWORD: 'right-horse-battery' }, [1, 2, 3]]] as const) {
      const { store, book } = seeded();
      const spy = vi.spyOn(book, 'snapshotsUpTo');
      let t = NOW;
      const server = createServer(dashboardHandler({ cfg: makeCfg(over), store, book }, () => t));
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/state`;
      const headers = { authorization: `Basic ${Buffer.from('founder:right-horse-battery').toString('base64')}` };
      const seen: number[] = [];
      const asOf: number[] = [];
      for (const step of [0, 14_000, 1_000]) {
        t += step;
        asOf.push(((await (await fetch(url, { headers })).json()) as { asOf: number }).asOf);
        seen.push(spy.mock.calls.length);
      }
      await new Promise((r) => server.close(r));
      expect(seen).toEqual(builds);
      expect(asOf[2]).toBe(AS_OF + 15_000);
    }
  });
});

describe('dashboard access gate', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  });

  async function serve(over: Record<string, string>): Promise<string> {
    const { store, book } = seeded();
    const cfg = makeCfg(over);
    const server = createServer(dashboardHandler({ cfg, store, book }, () => NOW));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  const basic = (u: string, p: string) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });

  it('401 without credentials, with a Basic challenge, on the page and the API', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    for (const path of ['/', '/api/state']) {
      const r = await fetch(base + path);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toMatch(/^Basic /);
      expect(await r.text()).not.toContain('equity');
    }
  });

  it('401 with a wrong password or user', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    expect((await fetch(`${base}/api/state`, { headers: basic('founder', 'wrong') })).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: basic('someone', 'right-horse-battery') })).status).toBe(401);
  });

  it('200 with the right credentials, and the JSON is the delayed view', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    const r = await fetch(`${base}/api/state`, { headers: basic('founder', 'right-horse-battery') });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    const body = (await r.json()) as { asOf: number; delayMin: number };
    expect(body).toMatchObject({ asOf: AS_OF, delayMin: 60 });
    const page = await fetch(`${base}/`, { headers: basic('founder', 'right-horse-battery') });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Powered by CoinGecko API');
    expect(html).toContain('https://dexscreener.com/solana/');
    expect(html).toContain('Copy CA');
    expect(html).toContain('data-copy=');
    // Every link that opens a new tab drops the opener and the referrer.
    const blank = html.match(/<a [^>]*target="_blank"[^>]*>/g) ?? [];
    expect(blank.length).toBeGreaterThanOrEqual(3);
    for (const a of blank) expect(a).toContain('rel="noopener noreferrer"');
    const open = (body as unknown as { open: { mint: string; pool: string | null }[] }).open;
    expect(open.length).toBeGreaterThan(0);
    for (const p of open) expect(p).toMatchObject({ mint: MINT, pool: POOL });
  });

  it('fails closed when no password is set and the dashboard is not public', async () => {
    const base = await serve({});
    expect((await fetch(`${base}/api/state`, { headers: basic('founder', '') })).status).toBe(401);
  });

  it('DASHBOARD_PUBLIC=true opens it to everyone, still delayed', async () => {
    const base = await serve({ DASHBOARD_PUBLIC: 'true' });
    const r = await fetch(`${base}/api/state`);
    expect(r.status).toBe(200);
    expect(((await r.json()) as { asOf: number }).asOf).toBe(AS_OF);
  });

  type LiveBody = { asOf: number; delayMin: number; live: boolean; founder: boolean; open: { id: string }[] };
  const FOUNDER = basic('founder', 'right-horse-battery');

  it('founder live: private dashboard + founder auth + ?live=1 serves 0m delay, rows newer than 60m included', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    const r = await fetch(`${base}/api/state?live=1`, { headers: FOUNDER });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    const b = (await r.json()) as LiveBody;
    expect(b).toMatchObject({ asOf: NOW, delayMin: 0, live: true, founder: true });
    expect(b.open.map((p) => p.id)).toContain('opened-after');
  });

  it('founder auth without ?live=1 (or any other value) stays 1h delayed, with the toggle offered', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    for (const q of ['', '?live=0', '?live=true', '?live=1&live=0', '?LIVE=1']) {
      const b = (await (await fetch(`${base}/api/state${q}`, { headers: FOUNDER })).json()) as LiveBody;
      expect(b).toMatchObject({ asOf: AS_OF, delayMin: 60, live: false, founder: true });
    }
  });

  it('unauthenticated ?live=1 is still 401 and carries no data', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    for (const h of [{}, basic('founder', 'wrong')]) {
      const r = await fetch(`${base}/api/state?live=1`, { headers: h });
      expect(r.status).toBe(401);
      expect(await r.text()).not.toContain('asOf');
    }
  });

  it('DASHBOARD_PUBLIC=true hard-ignores ?live=1, even with founder credentials: no toggle, no row newer than 60m', async () => {
    const base = await serve({ DASHBOARD_PUBLIC: 'true', DASHBOARD_PASSWORD: 'right-horse-battery' });
    for (const h of [{}, FOUNDER]) {
      const r = await fetch(`${base}/api/state?live=1`, { headers: h });
      expect(r.status).toBe(200);
      const b = (await r.json()) as LiveBody;
      expect(b).toMatchObject({ asOf: AS_OF, delayMin: 60, live: false, founder: false });
      expect(b.open.map((p) => p.id)).not.toContain('opened-after');
      expect(timestamps(b).filter(([, t]) => t > AS_OF)).toEqual([]);
      expect(JSON.stringify(b)).not.toContain(OTHER);
    }
  });

  it('the page offers the toggle only through the payload, and live is asked for, never assumed', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    const html = await (await fetch(`${base}/?live=1`, { headers: FOUNDER })).text();
    expect(html).toContain('id="seg" role="group" aria-label="Data delay" hidden');
    expect(html).toContain('Live (Founder)');
    expect(html).toContain('Founder live · 0m delay');
    expect(html).toContain("$('seg').hidden=!s.founder");
  });

  it('DASHBOARD_PUBLIC=true serves the page without the live toggle, even to founder credentials', async () => {
    const base = await serve({ DASHBOARD_PUBLIC: 'true', DASHBOARD_PASSWORD: 'right-horse-battery' });
    for (const h of [{}, FOUNDER]) {
      const r = await fetch(`${base}/?live=1`, { headers: h });
      expect(r.status).toBe(200);
      const html = await r.text();
      expect(html).toContain('Powered by CoinGecko API');
      for (const s of ['?live', 'data-live', 'Live (Founder)', 'id="seg"', 'Founder live']) expect(html).not.toContain(s);
    }
  });

  it('/healthz is open and carries no data; non-GET is refused', async () => {
    const base = await serve({ DASHBOARD_PASSWORD: 'right-horse-battery' });
    const h = await fetch(`${base}/healthz`);
    expect(h.status).toBe(200);
    expect(await h.text()).toBe('ok');
    expect((await fetch(`${base}/api/state`, { method: 'POST' })).status).toBe(405);
  });
});

describe('CoinGecko endpoint normalizer', () => {
  it('collapses one address or a comma list of addresses into {addr}', () => {
    expect(normalizePath(`/onchain/simple/networks/solana/token_price/${MINT}`)).toBe('/onchain/simple/networks/solana/token_price/{addr}');
    expect(normalizePath(`/onchain/simple/networks/solana/token_price/${MINT},${OTHER}`)).toBe('/onchain/simple/networks/solana/token_price/{addr}');
    expect(normalizePath(`/onchain/networks/solana/tokens/${MINT}/info`)).toBe('/onchain/networks/solana/tokens/{addr}/info');
  });

  it('collapses tokenized-stock ids but keeps the list endpoint', () => {
    expect(normalizePath('/rwas/zscaler')).toBe('/rwas/{id}');
    expect(normalizePath('/rwas/list')).toBe('/rwas/list');
  });
});
