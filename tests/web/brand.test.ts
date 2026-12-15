import { describe, expect, it } from 'vitest';
import { ATTRIBUTION, ATTRIBUTION_URL } from '../../src/coingecko/client.js';
import { Store } from '../../src/db.js';
import { MarkBook } from '../../src/web/markbook.js';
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
const emptyView = () => dashboardView({ cfg: makeCfg({}), store: new Store(':memory:'), book: new MarkBook(':memory:') }, NOW);

describe('dashboard brand: head metadata', () => {
  it('title, description and theme colour', () => {
    expect(PUBLIC).toContain('<title>HYDRA-Lite · Solana Autonomous Swarm (paper) · 1h delayed</title>');
    expect(meta(PUBLIC, 'name', 'description')).toMatch(/CoinGecko API/);
    expect(meta(PUBLIC, 'name', 'theme-color')).toBe('#020205');
  });

  it('the favicon is the HYDRA hex mark, inline as an SVG data URI (no image file)', () => {
    const href = PUBLIC.match(/<link rel="icon" type="image\/svg\+xml" href="([^"]+)">/)?.[1] ?? '';
    expect(href.startsWith('data:image/svg+xml,')).toBe(true);
    const svg = decodeURIComponent(href.slice('data:image/svg+xml,'.length));
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64"/);
    expect(svg).toContain('points="32,3 57,17.5 57,46.5 32,61 7,46.5 7,17.5"');
    expect(svg).toContain('#4BA1E4');
    expect(PUBLIC).not.toMatch(/\.(png|jpe?g|ico|webp|gif)\b/i);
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

describe('dashboard brand: lockup and footer', () => {
  it('header: inline SVG HYDRA mark, HYDRA-LITE wordmark and the subtitle', () => {
    const header = PUBLIC.slice(PUBLIC.indexOf('<header'), PUBLIC.indexOf('</header>'));
    expect(header).toMatch(/<svg class="mark" viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false"><polygon points="32,3 /);
    expect(header).toContain('<span class="word">HYDRA-LITE</span>');
    expect(text(header)).toContain('// by HYDRA · Solana Autonomous Swarm');
    expect(header).toContain('Paper · no real money');
    expect(header).toContain('id="delaytxt"');
    expect(header).toContain('id="asof"');
    expect(PUBLIC).not.toContain('<img');
  });

  it('footer: mark, HYDRA-Lite, open-source link, disclaimer', () => {
    const f = footer(PUBLIC);
    expect(f).toContain('<svg class="mark"');
    expect(f).toContain('HYDRA-LITE');
    expect(f).toContain('<span>HYDRA-Lite</span>');
    expect(f).toContain(`<a class="repo" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">Open source (MIT)</a>`);
    expect(REPO_URL).toBe('https://github.com/needsmorergb/HYDRA-Lite');
    expect(text(f)).toContain('Paper trading only. No real funds. Not financial advice. Shown 1 hour delayed.');
  });

  it('CoinGecko credit: prominent in the header and the footer, linking to the API page', () => {
    expect(ATTRIBUTION).toBe('Data by CoinGecko API');
    expect(ATTRIBUTION_URL).toBe('https://www.coingecko.com/en/api');
    const links = PUBLIC.match(/<a class="(credit|cgcard)" href="https:\/\/www\.coingecko\.com\/en\/api" target="_blank" rel="noopener noreferrer">/g) ?? [];
    expect(links).toHaveLength(2);
    expect(footer(PUBLIC)).toMatch(/<a class="cgcard" href="https:\/\/www\.coingecko\.com\/en\/api"[^>]*>.*Data by CoinGecko API ↗/);
  });

  it('pitch strip: one-line pitch and headline numbers from the payload', async () => {
    expect(PUBLIC).toContain('<h1 id="h-pitch">A small autonomous Solana trading swarm on CoinGecko data.</h1>');
    const r = await renderPage(emptyView());
    const stats = r.html('stats');
    for (const k of ['Candidates found', 'Trader proposals', 'Paper entries', 'CoinGecko API calls']) expect(stats).toContain(k);
    expect(stats.match(/class="kpi"/g)).toHaveLength(4);
  });

  it('every empty card uses the one empty state', async () => {
    const r = await renderPage(emptyView());
    for (const id of ['open', 'decisions', 'closed', 'api', 'missed', 'learnkpis']) expect(r.html(id)).toContain('<div class="empty">');
    expect(r.html('doh')).toContain('<div class="empty">No trader decisions before the watermark yet.</div>');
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
      expect(html).not.toMatch(/url\((?!#)/);
      const attrs = [...html.matchAll(/(?:href|src|action)="([^"]*)"/g)].map((m) => m[1]!);
      for (const u of attrs) expect(u.startsWith('data:image/svg+xml,') || u.startsWith('https://') || u.startsWith('#')).toBe(true);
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
