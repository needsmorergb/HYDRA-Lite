import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import type { Config } from '../config.js';
import { page } from './page.js';
import { dashboardView, type ViewDeps } from './view.js';

type GateCfg = Pick<Config, 'DASHBOARD_PUBLIC' | 'DASHBOARD_USER' | 'DASHBOARD_PASSWORD'>;

const digest = (s: string) => createHash('sha256').update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/**
 * The one access gate. Public: everyone. Otherwise HTTP Basic with DASHBOARD_USER / DASHBOARD_PASSWORD,
 * compared in constant time. No password set and not public: nobody (fail closed).
 */
export function authorized(req: Pick<IncomingMessage, 'headers'>, cfg: GateCfg): boolean {
  if (cfg.DASHBOARD_PUBLIC) return true;
  if (!cfg.DASHBOARD_PASSWORD) return false;
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const decoded = Buffer.from(h.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const userOk = same(decoded.slice(0, i), cfg.DASHBOARD_USER);
  const passOk = same(decoded.slice(i + 1), cfg.DASHBOARD_PASSWORD);
  return userOk && passOk;
}

/**
 * Founder live (0m delay) is possible only on a private, password-gated dashboard, and only for a request that
 * already passed `authorized`. DASHBOARD_PUBLIC=true turns it off for everyone: `?live=1` is then ignored.
 */
export function founderLive(cfg: GateCfg): boolean {
  return !cfg.DASHBOARD_PUBLIC && !!cfg.DASHBOARD_PASSWORD;
}

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** How long a public answer may be reused, by browsers and by this server. */
const PUBLIC_MAX_AGE_S = 15;

/** Request handler: `/` (page), `/api/state` (delayed JSON), `/healthz` (no data). GET only. */
export function dashboardHandler(deps: ViewDeps, now: () => number = Date.now): RequestListener {
  // Public only: every viewer gets the same delayed state, so one build is shared for the max-age it is served with.
  let shared: { at: number; body: string } | null = null;
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, HEADERS).end();
      return;
    }
    if (url.pathname === '/healthz') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/plain' }).end('ok');
      return;
    }
    if (!authorized(req, deps.cfg)) {
      const body = deps.cfg.DASHBOARD_PASSWORD ? 'authentication required' : 'dashboard is private: set DASHBOARD_PASSWORD, or DASHBOARD_PUBLIC=true';
      res.writeHead(401, { ...HEADERS, 'www-authenticate': 'Basic realm="Hydra-lite", charset="UTF-8"', 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    const cache = deps.cfg.DASHBOARD_PUBLIC ? `public, max-age=${PUBLIC_MAX_AGE_S}` : 'private, no-store';
    if (url.pathname === '/api/state') {
      const founder = founderLive(deps.cfg);
      const asked = url.searchParams.getAll('live');
      const live = founder && asked.length === 1 && asked[0] === '1';
      const at = now();
      const fresh = deps.cfg.DASHBOARD_PUBLIC && shared && at - shared.at < PUBLIC_MAX_AGE_S * 1000 ? shared.body : null;
      const body = fresh ?? JSON.stringify(dashboardView(deps, at, { founder, ...(live ? { delayMin: 0 } : {}) }));
      if (deps.cfg.DASHBOARD_PUBLIC && !fresh) shared = { at, body };
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/json', 'cache-control': cache });
      res.end(body);
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'cache-control': cache });
      res.end(page(founderLive(deps.cfg)));
      return;
    }
    res.writeHead(404, HEADERS).end('not found');
  };
}

/** Start the dashboard. A port clash is logged, never thrown, so it can't take the swarm down with it. */
export function startWeb(deps: ViewDeps & { log: (unit: string, msg: string) => void }, host: string, port: number): () => void {
  const server: Server = createServer(dashboardHandler(deps));
  server.on('error', (err) => deps.log('web', `dashboard not started on ${host}:${port}: ${err.message}`));
  server.listen(port, host, () => {
    const gate = deps.cfg.DASHBOARD_PUBLIC ? 'public' : deps.cfg.DASHBOARD_PASSWORD ? 'basic auth' : 'locked (no DASHBOARD_PASSWORD)';
    deps.log('web', `dashboard on http://${host}:${port} (${deps.cfg.DASHBOARD_DELAY_MIN}m delayed, ${gate})`);
  });
  return () => server.close();
}
