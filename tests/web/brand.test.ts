import { describe, expect, it } from 'vitest';
import { ATTRIBUTION, ATTRIBUTION_URL } from '../../src/coingecko/client.js';
import { Store } from '../../src/db.js';
import { MarkBook } from '../../src/web/markbook.js';
import { CREST_MARK_PNG, FAVICON_PNG } from '../../src/web/brand-assets.js';
import { page } from '../../src/web/page.js';
import { dashboardView, REPO_URL } from '../../src/web/view.js';
import { makeCfg } from '../trader/helpers.js';
import { renderPage } from './render.js';

const NOW = Date.parse('2026-12-14T18:00:00Z');
const PUBLIC = page(false);
const FOUNDER = page(true);
const meta = (html: string, attr: 'name' | 'property', key: string) =>
  html.match(new RegExp(`<meta ${attr}="${key.replace(/[.:]/g, '\\$&')}" content="([^"]*)">`))?.[1];
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
const footer = (html: string) => html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
/** Width and height of a PNG data URI, read from its IHDR chunk. */
const pngSize = (uri: string) => {
  const b = Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64');
  expect(b.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};
const emptyView = () => dashboardView({ cfg: makeCfg({}), store: new Store(':memory:'), book: new MarkBook(':memory:') }, NOW);

describe('dashboard brand: head metadata', () => {
  it('title, description and theme colour', () => {
    expect(PUBLIC).toContain('<title>HYDRA-Lite · Solana Autonomous Swarm (paper) · 1h delayed</title>');
    expect(meta(PUBLIC, 'name', 'description')).toMatch(/CoinGecko API/);
    expect(meta(PUBLIC, 'name', 'theme-color')).toBe('#020205');
  });

  it('the favicon is the official HYDRA favicon, inline as a PNG data URI (no image file)', () => {
    const href = PUBLIC.match(/<link rel="icon" type="image\/png" sizes="32x32" href="([^"]+)">/)?.[1] ?? '';
    expect(href).toBe(FAVICON_PNG);
    expect(pngSize(href)).toEqual([32, 32]);
    expect(PUBLIC).not.toMatch(/\.(png|jpe?g|ico|webp|gif|svg)\b/i);
  });

  it('Open Graph and Twitter tags, with site name HYDRA and no og:url or private host', () => {
    const title = 'HYDRA-Lite · Solana Autonomous Swarm (paper) · 1h delayed';
    expect(meta(PUBLIC, 'property', 'og:title')).toBe(title);
    expect(meta(PUBLIC, 'property', 'og:type')).toBe('website');
    expect(meta(PUBLIC, 'property', 'og:site_name')).toBe('HYDRA');
    expect(meta(PUBLIC, 'property', 'og:description')).toBe(meta(PUBLIC, 'name', 'description'));
    expect(meta(PUBLIC, 'name', 'twitter:card')).toBe('summary');
    expect(meta(PUBLIC, 'name', 'twitter:title')).toBe(title);
    expect(meta(PUBLIC, 'name', 'twitter:description')).toBe(meta(PUBLIC, 'name', 'description'));
    expect(PUBLIC).not.toContain('og:url');
    expect(PUBLIC).not.toContain('og:image');
  });
});

describe('dashboard status badge', () => {
  const MIN = 60_000;
  /** A 24h run started `hoursAgo` before the watermark, whose newest event is `silentMin` older than the watermark. */
  const viewOf = (hoursAgo: number, silentMin: number, extraAt?: number) => {
    const asOf = NOW - 60 * MIN;
    const store = new Store(':memory:');
    const add = (at: number) => store.db.prepare("INSERT INTO events (at, unit, kind, body) VALUES (?, 'trader', 'skip', '{}')").run(at);
    add(asOf - silentMin * MIN);
    if (extraAt !== undefined) add(extraAt);
    const cfg = makeCfg({ RUN_STARTED_AT: new Date(asOf - hoursAgo * 60 * MIN).toISOString(), RUN_HOURS: '24' });
    return dashboardView({ cfg, store, book: new MarkBook(':memory:') }, NOW);
  };

  it('says running while the swarm is active, inside the run window and after it', async () => {
    for (const hours of [5, 125]) {
      const v = viewOf(hours, 1);
      expect(v.run).toMatchObject({ ended: hours > 24, active: true });
      const r = await renderPage(v);
      expect(r.text('fresh')).toBe('running');
      expect(r.text('runtxt')).not.toMatch(/complete/i);
      expect(r.text('runline')).not.toMatch(/complete/i);
    }
  });

  it('says run finished once the window is over and the swarm has gone silent', async () => {
    expect(viewOf(125, 10).run.active).toBe(true);
    const v = viewOf(125, 11);
    expect(v.run).toMatchObject({ ended: true, active: false });
    expect((await renderPage(v)).text('fresh')).toBe('run finished');
  });

  it('judges activity at the delayed watermark: a later event does not count', () => {
    expect(viewOf(125, 30, NOW - 5 * MIN).run.active).toBe(false);
  });
});

describe('dashboard brand: lockup and footer', () => {
  it('header: inline SVG HYDRA mark, HYDRA-LITE wordmark and the subtitle', () => {
    const header = PUBLIC.slice(PUBLIC.indexOf('<header'), PUBLIC.indexOf('</header>'));
    expect(header).toContain('<span class="brand"><span class="mark" aria-hidden="true"></span>');
    expect(header).toContain('<span class="word">HYDRA-LITE</span>');
    expect(text(header)).toContain('// by HYDRA · Solana Autonomous Swarm');
    expect(header).toContain('Paper · no real money');
    expect(header).toContain('id="delaytxt"');
    expect(header).toContain('id="asof"');
    expect(PUBLIC).not.toContain('<img');
  });

  it('the mark is the official HYDRA crest, inlined once as a PNG data URI', () => {
    expect(pngSize(CREST_MARK_PNG)).toEqual([96, 96]);
    for (const html of [PUBLIC, FOUNDER]) {
      expect(html).toContain(`.mark{width:32px;height:32px;flex:none;background:url(${CREST_MARK_PNG}) center/contain no-repeat;`);
      expect(html.split(CREST_MARK_PNG).length - 1).toBe(1);
      expect(html).not.toContain('<polygon');
    }
  });

  it('footer: mark, HYDRA-Lite, open-source link, disclaimer', () => {
    const f = footer(PUBLIC);
    expect(f).toContain('<span class="mark" aria-hidden="true"></span>');
    expect(f).toContain('HYDRA-LITE');
    expect(f).toContain('<span>HYDRA-Lite</span>');
    expect(f).toContain(`<a class="repo" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">Open source (MIT)</a>`);
    expect(REPO_URL).toBe('https://github.com/needsmorergb/HYDRA-Lite');
    expect(text(f)).toContain('Paper trading only. No real funds. Not financial advice. Shown 1 hour delayed.');
  });

  it('CoinGecko credit: prominent in the header and the footer, linking to the API page', () => {
    expect(ATTRIBUTION).toBe('Powered by CoinGecko API');
    expect(ATTRIBUTION_URL).toBe('https://www.coingecko.com/en/api');
    const links = PUBLIC.match(/<a class="(credit|cgcard)" href="https:\/\/www\.coingecko\.com\/en\/api" target="_blank" rel="noopener noreferrer">/g) ?? [];
    expect(links).toHaveLength(2);
    expect(footer(PUBLIC)).toMatch(/<a class="cgcard" href="https:\/\/www\.coingecko\.com\/en\/api"[^>]*>.*Powered by CoinGecko API ↗/);
    expect(footer(PUBLIC)).toContain('Data source');
    // attribution guide: no wording that implies a partnership or endorsement
    for (const html of [PUBLIC, FOUNDER]) expect(html).not.toMatch(/partner|official data/i);
  });

  it('pitch strip: one-line pitch and headline numbers from the payload', async () => {
    expect(PUBLIC).toContain('<h1 id="h-pitch">A small autonomous Solana trading swarm on CoinGecko data.</h1>');
    const r = await renderPage(emptyView());
    const stats = r.html('stats');
    for (const k of ['Candidates found', 'Trader proposals', 'Paper entries', 'CoinGecko API calls']) expect(stats).toContain(k);
    expect(stats.match(/class="kpi"/g)).toHaveLength(4);
  });

  it('the rails show the stepped spot floor and the green-exit minimum, from the config in force', async () => {
    const rails = (await renderPage(emptyView())).html('rails');
    expect(rails).toContain('+5% → +1%, +8% → +3%, +15% → +10%, +25% → +20%, then trails 5–7 points under the peak');
    expect(rails).toContain('from +3%, trails 8% under the peak');
    expect(rails).toContain('from +10%; earlier only on a hard thesis break');
  });

  it('the rails and the cage step show the spot buy/sell minimum from the config in force', async () => {
    const r = await renderPage(emptyView());
    expect(r.html('rails')).toContain('<td>Spot 1h buy/sell ratio</td><td class="n num">at least 1.3 (unknown or zero sells: refused)</td>');
    expect(r.text('flowline')).toBe('1h buy/sell ratio under 1.3');
    for (const code of ['weak_buy_flow', 'buy_flow_unknown']) expect(PUBLIC).toContain(code + ":'");
  });

  it('every empty card uses the one empty state', async () => {
    const r = await renderPage(emptyView());
    for (const id of ['open', 'decisions', 'closed', 'api']) expect(r.html(id)).toContain('<div class="empty">');
    expect(r.html('doh')).toContain('<div class="empty">No trader decisions before the watermark yet.</div>');
  });
});

describe('dashboard: bounded scroll panels', () => {
  it('every long list or table scrolls inside its card, with sticky table headers', () => {
    for (const id of ['open', 'decisions', 'closed', 'api']) {
      expect(PUBLIC).toMatch(new RegExp(`<div class="[^"]*\\bscroll\\b[^"]*" id="${id}"[^>]* tabindex="0" aria-label="[^"]+"`));
    }
    expect(PUBLIC).toContain('.scroll{max-height:360px;overflow-y:auto;overscroll-behavior:contain}');
    expect(PUBLIC).toContain('.scroll{max-height:320px}');
    // Open positions and latest decisions are the compact pair: shorter box, sized to their content.
    expect(PUBLIC).toMatch(/<section class="card c7 tight" aria-labelledby="h-open">/);
    expect(PUBLIC).toMatch(/<section class="card c5 tight" aria-labelledby="h-dec">/);
    expect(PUBLIC).toContain('.tight .scroll{max-height:270px}');
    expect(PUBLIC).toContain('.tight .scroll{max-height:260px}');
    expect(PUBLIC).toMatch(/\.scroll thead th\{position:sticky;top:0;/);
    // Nothing hides rows behind a "show more" button any more.
    expect(PUBLIC).not.toContain('data-more');
    expect(PUBLIC).not.toContain('showAll');
  });

  it('themed scrollbars: webkit pseudo-elements, and the standard thin pair only where webkit is missing', () => {
    expect(PUBLIC).toContain('::-webkit-scrollbar{width:8px;height:8px}');
    expect(PUBLIC).toMatch(/::-webkit-scrollbar-thumb\{background:rgba\(150,170,255,\.16\);[^}]*border-radius:8px/);
    expect(PUBLIC).toMatch(/::-webkit-scrollbar-thumb:hover\{[^}]*box-shadow:0 0 10px rgba\(0,255,157,\.45\)\}/);
    expect(PUBLIC).toMatch(/@supports not selector\(::-webkit-scrollbar\)\{\*\{scrollbar-width:thin;scrollbar-color:[^}]+\}/);
    // Blink ignores the webkit styling once scrollbar-color applies, so it must never be set unconditionally.
    expect(PUBLIC.replace(/\/\*.*?\*\//gs, '').replace(/@supports not selector\(::-webkit-scrollbar\)\{.*?\}\}/s, '')).not.toMatch(/scrollbar-(color|width)/);
  });
});

describe('dashboard: public page has no live control', () => {
  it('the public page carries no live toggle, link, query or request code', () => {
    for (const s of ['?live', 'live=1', 'data-live', 'Live (Founder)', 'id="seg"', 'Founder live', 'livebadge', 'URLSearchParams', 'replaceState']) {
      expect(PUBLIC).not.toContain(s);
    }
  });

  it('the founder page keeps the toggle', () => {
    for (const s of ['id="seg"', 'data-live="1"', 'Live (Founder)', 'Founder live · 0m delay', "'?live=1'"]) expect(FOUNDER).toContain(s);
  });

  it('a ?live=1 in the address bar of the public page still requests the delayed view', async () => {
    const r = await renderPage(emptyView(), { pathname: '/lite', search: '?live=1' });
    expect(r.resolved).toEqual(['/lite/api/state']);
  });
});

describe('dashboard: sub-path safety and no private strings', () => {
  it('fetches its API relative to the mount path: /, /lite and /lite/', async () => {
    for (const [pathname, want] of [['/', '/api/state'], ['/lite', '/lite/api/state'], ['/lite/', '/lite/api/state'], ['/a/b', '/a/b/api/state']]) {
      const r = await renderPage(emptyView(), { pathname });
      expect(r.resolved).toEqual([want]);
    }
    const f = await renderPage(emptyView(), { founder: true, pathname: '/lite', search: '?live=1' });
    expect(f.resolved).toEqual(['/lite/api/state?live=1']);
  });

  it('every URL is relative or an allowed external https link; nothing is root-absolute', () => {
    const allowed = new Set(['www.coingecko.com', 'github.com', 'dexscreener.com', 'solscan.io']);
    for (const html of [PUBLIC, FOUNDER]) {
      expect(html).not.toMatch(/(href|src|action)="\//);
      expect(html).not.toMatch(/fetch\(\s*['"`]\//);
      expect(html).not.toContain('http://');
      expect(html).not.toMatch(/url\((?!#|data:image\/png;base64,)/);
      const attrs = [...html.matchAll(/(?:href|src|action)="([^"]*)"/g)].map((m) => m[1]!);
      for (const u of attrs) expect(u.startsWith('data:image/png;base64,') || u.startsWith('https://') || u.startsWith('#')).toBe(true);
      for (const [u] of html.matchAll(/https:\/\/[^\s"'<>()]+/g)) expect(allowed.has(new URL(u).hostname)).toBe(true);
    }
  });

  it('carries no private hostname, address, path or infra name', () => {
    for (const html of [PUBLIC, FOUNDER]) {
      for (const s of ['hydraswarm', 'ts.net', '/home/', '10.77.', 'localhost', '127.0.0.1', 'hydra-prod', 'HYDRA-INFRA', 'E11', 'process.env']) {
        expect(html).not.toContain(s);
      }
    }
  });
});
