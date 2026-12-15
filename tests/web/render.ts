import { runInNewContext } from 'node:vm';
import { page } from '../../src/web/page.js';
import type { DashboardView } from '../../src/web/view.js';

export interface Rendered {
  /** innerHTML / textContent written into the element with this id ('' when untouched). */
  html: (id: string) => string;
  text: (id: string) => string;
  /** Every URL the page fetched, as passed to fetch(). */
  fetches: string[];
  /** The same URLs resolved against the page's location, the way a browser would. */
  resolved: string[];
}

/**
 * Runs the dashboard page's own script against `view` with a stub DOM, at `pathname` (the mount path, e.g. /lite),
 * and returns what it rendered and requested. Every element is a permissive stub (any property or call works); ids keep
 * their element so innerHTML can be read back.
 */
export async function renderPage(
  view: DashboardView,
  { founder = false, pathname = '/', search = '' }: { founder?: boolean; pathname?: string; search?: string } = {},
): Promise<Rendered> {
  const stub = (): unknown => {
    const props: Record<string | symbol, unknown> = { textContent: '', innerHTML: '', dataset: {}, hidden: false, open: false };
    return new Proxy(function () {}, {
      get: (_t, p) => (p === Symbol.toPrimitive ? () => '' : p in props ? props[p] : (props[p] = stub())),
      set: (_t, p, v) => ((props[p] = v), true),
      apply: () => stub(),
    });
  };
  const els = new Map<string, { innerHTML: string; textContent: string }>();
  const document = {
    hidden: false,
    body: stub(),
    getElementById: (id: string) => els.get(id) ?? (els.set(id, stub() as never), els.get(id)),
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => stub(),
  };
  const html = page(founder);
  const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
  const payload = JSON.parse(JSON.stringify(view));
  const fetches: string[] = [];
  const errors: unknown[] = [];
  runInNewContext(script, {
    document,
    location: { search, pathname },
    history: { replaceState: () => {} },
    navigator: {},
    URLSearchParams,
    matchMedia: () => ({ matches: false }),
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: async (url: string) => (fetches.push(url), { ok: true, json: async () => payload }),
    console: { ...console, error: (e: unknown) => errors.push(e) },
  });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  if (!els.get('missed')?.innerHTML) throw new Error(`the page did not render (render threw?) ${errors.join(' ')}`);
  const base = `https://example.test${pathname}${search}`;
  return {
    html: (id) => els.get(id)?.innerHTML ?? '',
    text: (id) => els.get(id)?.textContent ?? '',
    fetches,
    resolved: fetches.map((u) => new URL(u, base).pathname + new URL(u, base).search),
  };
}
