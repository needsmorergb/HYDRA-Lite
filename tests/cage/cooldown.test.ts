import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkProposal } from '../../src/cage/index.js';
import { cooldownFor } from '../../src/cage/cooldown.js';
import { traderTick } from '../../src/trader/index.js';
import type { Candidate, Position, Proposal } from '../../src/types.js';
import { cand, makeCfg, MINT, pos, setup } from '../trader/helpers.js';

afterEach(() => vi.unstubAllGlobals());

const MIN = 60_000;
const H = 60 * MIN;
const now = Date.now();
const prop = (c: Candidate, sizeUsd = 18): Proposal => ({
  id: 'prop-1', candidateId: c.id, action: 'enter', side: 'long', sizeUsd, reason: 'liq 100000', positionId: null, createdAt: Date.now(),
});
/** A closed trade opened `openAgo` ms ago and closed `closeAgo` ms ago. */
const trade = (candidateId: string, openAgo: number, closeAgo: number, pnlUsd: number, kind: Position['kind'] = 'spot') =>
  pos({ id: `${candidateId}-${openAgo}`, candidateId, kind, status: 'closed', pnlUsd, exitPrice: 1 + pnlUsd / 50, openedAt: now - openAgo, closedAt: now - closeAgo });
const X = { id: 'spot:X', kind: 'spot' as const };

describe('coin_entry_cap: at most 2 entries per spot coin per 48 h, win or lose', () => {
  const cfg = makeCfg();

  it('a third entry waits until the second newest entry is 48 h old, even after two wins', () => {
    const two = [trade('spot:X', 30 * H, 29 * H, 4), trade('spot:X', 10 * H, 9 * H, 5)];
    expect(cooldownFor(two, X, now, cfg)).toMatchObject({ rule: 'coin_entry_cap', entriesIn48h: 2, minutesLeft: 18 * 60, lastPnlUsd: 5 });
    expect(cooldownFor(two, X, now + 18 * H, cfg)).toBeNull();
    expect(cooldownFor(two.slice(1), X, now, cfg)).toBeNull(); // one entry: the second is allowed
  });

  it('counts by entry time, per coin, and an older entry does not count', () => {
    const rows = [trade('spot:X', 49 * H, 47 * H, 4), trade('spot:X', 10 * H, 9 * H, 5), trade('spot:Y', 8 * H, 7 * H, 5)];
    expect(cooldownFor(rows, X, now, cfg)).toBeNull();
  });

  it('counts every entry in the window, not only the newest two', () => {
    const rows = [40, 20, 10].map((h) => trade('spot:X', h * H, (h - 1) * H, 1));
    expect(cooldownFor(rows, X, now, cfg)).toMatchObject({ rule: 'coin_entry_cap', entriesIn48h: 3, minutesLeft: 28 * 60 });
  });

  it('spot only: perps and stocks are not capped', () => {
    for (const kind of ['perp', 'stock'] as const) {
      const id = `${kind}:X`;
      const rows = [trade(id, 30 * H, 29 * H, 4, kind), trade(id, 10 * H, 9 * H, 5, kind)];
      expect(cooldownFor(rows, { id, kind }, now, cfg)).toBeNull();
    }
  });

  it('the cage refuses the third entry with its own code', async () => {
    const { ctx, store } = setup();
    const c = cand();
    store.savePosition(trade(c.id, 30 * H, 29 * H, 4));
    expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true });
    store.savePosition(trade(c.id, 10 * H, 9 * H, 5));
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'coin_entry_cap', sizeUsd: 0 });
    expect(v.detail).toMatch(/^WSOL was entered 2 times in 48 h \(max 2, win or lose\); re-entry allowed in \d+ min$/);
  });
});

describe('spot_loss_pause: 1 h without new spot entries after 3 spot losses in a row', () => {
  const cfg = makeCfg();
  const losses = [trade('spot:A', 5 * H, 4 * H, -1), trade('spot:B', 3 * H, 2 * H, -1), trade('spot:C', H, 20 * MIN, -1)];

  it('pauses every spot coin for 60 min from the last loss, also one never traded', () => {
    expect(cooldownFor(losses, X, now, cfg)).toMatchObject({ rule: 'spot_loss_pause', minutesLeft: 40, lastPnlUsd: null });
    expect(cooldownFor(losses, X, now + 40 * MIN, cfg)).toBeNull();
    expect(cooldownFor(losses.slice(1), X, now, cfg)).toBeNull(); // two losses
  });

  it('a win in between resets the count; a fourth loss pauses again', () => {
    expect(cooldownFor([...losses, trade('spot:W', 2 * H, H, 2)], X, now, cfg)).toBeNull();
    const fourth = trade('spot:D', 15 * MIN, 5 * MIN, -1);
    expect(cooldownFor([...losses, fourth], X, now, cfg)).toMatchObject({ rule: 'spot_loss_pause', minutesLeft: 55 });
  });

  it('only spot closes count, and only spot entries pause', () => {
    const mixed = [...losses.slice(1), trade('stock:S', 50 * MIN, 10 * MIN, -1, 'stock')];
    expect(cooldownFor(mixed, X, now, cfg)).toBeNull();
    // A stock win does not break a spot streak.
    expect(cooldownFor([...losses, trade('stock:S', 50 * MIN, 10 * MIN, 3, 'stock')], X, now, cfg)).toMatchObject({ rule: 'spot_loss_pause' });
    for (const kind of ['perp', 'stock'] as const) expect(cooldownFor(losses, { id: `${kind}:X`, kind }, now, cfg)).toBeNull();
  });

  it('the cage refuses with code loss_pause; exits still pass', async () => {
    const { ctx, store } = setup();
    for (const l of losses) store.savePosition(l);
    const c = cand();
    expect(c.id).toBe(`spot:${MINT}`);
    const v = await checkProposal(ctx, prop(c), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'loss_pause' });
    expect(v.detail).toMatch(/spot trades in a row lost; new spot entries resume in (39|40) min/);
    store.savePosition(pos({ id: 'open' }));
    const exit = await checkProposal(ctx, { ...prop(c), action: 'exit', positionId: 'open' }, null, 'paper');
    expect(exit.allowed).toBe(true);
  });
});

describe('daily loss limit: 20 USD', () => {
  it('entries stop once 20 USD is lost today, not before', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2, 12), toFake: ['Date'] });
    try {
      const t = Date.now();
      const { ctx, store } = setup();
      const c = cand();
      const lose = (id: string, pnlUsd: number) =>
        store.savePosition(pos({ id, candidateId: `spot:${id}`, status: 'closed', pnlUsd, exitPrice: 0.9, openedAt: t - 4 * H, closedAt: t - 3 * H }));
      lose('a', -19.9);
      expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: true });
      lose('b', -0.1);
      expect(await checkProposal(ctx, prop(c), c, 'paper')).toMatchObject({ allowed: false, code: 'daily_loss' });
    } finally {
      vi.useRealTimers();
    }
  });
});

/** A closed $50 paper trade on the default coin (spot:MINT), closed `hoursAgo`. */
const closedAgo = (id: string, hoursAgo: number, pnlUsd: number) =>
  pos({ id, status: 'closed', pnlUsd, exitPrice: 1 + pnlUsd / 50, openedAt: Date.now() - hoursAgo * H - 20 * 60_000, closedAt: Date.now() - hoursAgo * H });

describe('repeat losing entries: at most 2 losses per coin per 24 h', () => {
  const LOOSE = { SPOT_MAX_ENTRIES_48H: '9' }; // isolates the loss cap from the 48 h entry cap

  it('two losses in 24 h (a win between them) keep the coin out until the older loss is 24 h old', async () => {
    const { ctx, store } = setup(LOOSE);
    expect(ctx.cfg.COIN_MAX_LOSSES_24H).toBe(2);
    store.savePosition(closedAgo('l1', 10, -2));
    store.savePosition(closedAgo('w1', 9, 3)); // the win breaks the streak but not the 24 h count
    store.savePosition(closedAgo('l2', 8, -2)); // 8 h ago: past the 2 h after-loss cooldown
    const c = cand({ liquidityUsd: 800_000 });
    const v = await checkProposal(ctx, prop(c, 40), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'cooldown' });
    expect(v.detail).toMatch(/WSOL lost 2 times in 24 h \(coin_loss_cap, max 2\); re-entry allowed in 8[34]\d min/);
  });

  it('once the older loss is past 24 h, the coin may enter again', async () => {
    const { ctx, store } = setup(LOOSE);
    store.savePosition(closedAgo('l1', 25, -2));
    store.savePosition(closedAgo('w1', 9, 3));
    store.savePosition(closedAgo('l2', 8, -2));
    const c = cand({ liquidityUsd: 800_000 });
    expect(await checkProposal(ctx, prop(c, 40), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('a raised cap lets the second loss through', async () => {
    const { ctx, store } = setup({ ...LOOSE, COIN_MAX_LOSSES_24H: '3' });
    store.savePosition(closedAgo('l1', 10, -2));
    store.savePosition(closedAgo('w1', 9, 3));
    store.savePosition(closedAgo('l2', 8, -2));
    const c = cand({ liquidityUsd: 800_000 });
    expect(await checkProposal(ctx, prop(c, 40), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });
});

describe('post-exit mint cooldown', () => {
  const cfg = makeCfg({ SPOT_MAX_ENTRIES_48H: '9' }); // isolates the waits from the 48 h entry cap
  // 30 min after any exit, 120 after a loss, 360 after two losses in a row
  const now = Date.now();
  const closed = (pnlUsd: number, minAgo: number, id = 'spot:X') => ({ candidateId: id, kind: 'spot' as const, openedAt: now - (minAgo + 20) * MIN, closedAt: now - minAgo * MIN, pnlUsd });
  const X = { id: 'spot:X', kind: 'spot' as const };

  it('30 min after a win, 120 after a loss, 360 after two losses in a row (24 h once 2 losses land in 24 h); none for other coins', () => {
    expect(cooldownFor([closed(5, 10)], X, now, cfg)).toMatchObject({ rule: 'after_exit', minutesLeft: 20 });
    expect(cooldownFor([closed(5, 31)], X, now, cfg)).toBeNull();
    expect(cooldownFor([closed(-1, 100)], X, now, cfg)).toMatchObject({ rule: 'after_loss', minutesLeft: 20, lastPnlUsd: -1 });
    expect(cooldownFor([closed(-1, 121)], X, now, cfg)).toBeNull();
    // Two losses in 24 h now trip the per-coin loss cap (out until the older loss is 24 h old); with a cap of 3 the streak rule shows.
    expect(cooldownFor([closed(-1, 200), closed(-1, 300)], X, now, cfg)).toMatchObject({ rule: 'coin_loss_cap', minutesLeft: 24 * 60 - 300, lossesIn24h: 2 });
    expect(cooldownFor([closed(-1, 200), closed(-1, 300)], X, now, { ...cfg, COIN_MAX_LOSSES_24H: 3 })).toMatchObject({ rule: 'loss_streak', minutesLeft: 160 });
    expect(cooldownFor([closed(-1, 200), closed(3, 300)], X, now, cfg)).toBeNull(); // last loss 200 min ago > 120
    expect(cooldownFor([closed(-1, 10, 'spot:Y')], X, now, cfg)).toBeNull();
    expect(cooldownFor([], X, now, cfg)).toBeNull();
  });

  it('the cage refuses a re-entry inside the cooldown with code cooldown, and allows it after', async () => {
    const { ctx, store } = setup();
    const c = cand();
    store.savePosition(pos({ id: 'lost', status: 'closed', pnlUsd: -2, exitPrice: 0.96, openedAt: Date.now() - 50 * MIN, closedAt: Date.now() - 10 * MIN }));
    const v = await checkProposal(ctx, prop(c, 40), c, 'paper');
    expect(v).toMatchObject({ allowed: false, code: 'cooldown' });
    expect(v.detail).toMatch(/after_loss.*110 min/);

    const { ctx: ctx2, store: store2 } = setup();
    store2.savePosition(pos({ id: 'lost', status: 'closed', pnlUsd: -2, exitPrice: 0.96, openedAt: Date.now() - 200 * MIN, closedAt: Date.now() - 121 * MIN }));
    expect(await checkProposal(ctx2, prop(c, 40), c, 'paper')).toMatchObject({ allowed: true, code: 'ok' });
  });

  it('the trader never sees a coin that is cooling down', async () => {
    const { ctx, store, market } = setup();
    store.upsertCandidate(cand());
    store.savePosition(pos({ id: 'won', status: 'closed', pnlUsd: 2, exitPrice: 1.04, openedAt: Date.now() - 30 * MIN, closedAt: Date.now() - 5 * MIN }));
    market.llmContent = JSON.stringify({ decisions: [] });
    await traderTick(ctx);
    expect(market.llmCalls).toBe(0); // the only candidate is hidden and nothing is open
  });
});
