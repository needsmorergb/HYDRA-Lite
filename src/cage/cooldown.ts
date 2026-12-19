import type { Config } from '../config.js';
import type { Store } from '../db.js';
import { round } from '../scouts/util.js';
import { streakOf } from '../stats.js';
import type { Candidate, Position } from '../types.js';

/**
 * Static entry waits: fixed rules from config, the same for every coin. They can refuse an entry, never approve one and
 * never change a size.
 */
export type CooldownCfg = Pick<
  Config,
  | 'COOLDOWN_MIN' | 'COOLDOWN_AFTER_LOSS_MIN' | 'COOLDOWN_LOSS_STREAK_MIN' | 'COIN_MAX_LOSSES_24H'
  | 'SPOT_MAX_ENTRIES_48H' | 'SPOT_LOSS_STREAK' | 'SPOT_LOSS_PAUSE_MIN'
>;

type Closed = Pick<Position, 'candidateId' | 'closedAt' | 'pnlUsd'>;

/** Earlier exits on the same coin, newest first, as known at `at`. */
function priorOn<T extends Closed>(closed: T[], candidateId: string, at: number): T[] {
  return closed
    .filter((p) => p.candidateId === candidateId && p.closedAt != null && p.closedAt <= at)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}

/** The window the per-coin loss cap counts losing exits in. */
export const COIN_LOSS_WINDOW_MS = 24 * 60 * 60_000;

/** The window the per-coin spot entry cap counts entries in. */
export const SPOT_ENTRY_WINDOW_MS = 48 * 60 * 60_000;

export type CooldownRule = 'after_exit' | 'after_loss' | 'loss_streak' | 'coin_loss_cap' | 'coin_entry_cap' | 'spot_loss_pause';

export interface Cooldown {
  untilMs: number;
  minutesLeft: number;
  rule: CooldownRule;
  /** Last P&L on this coin; null when the coin was never traded (a spot_loss_pause holds every spot coin). */
  lastPnlUsd: number | null;
  lossesIn24h: number;
  entriesIn48h: number;
}

/**
 * Why a coin may not be entered right now, or null. One function for every wait; the rule that ends latest wins.
 *
 * Every market: no revenge re-entry. `COOLDOWN_MIN` after any exit, longer after a losing exit, longest after two losses in
 * a row on the coin, and once a coin has `COIN_MAX_LOSSES_24H` losing exits within 24 h it waits until the oldest of those
 * losses leaves the window, whatever won in between.
 *
 * Spot only: at most `SPOT_MAX_ENTRIES_48H` entries per coin per 48 h, win or lose (`coin_entry_cap`; a position still open
 * on the coin is already refused as already_open), and no new spot entry for `SPOT_LOSS_PAUSE_MIN` after
 * `SPOT_LOSS_STREAK` spot closes in a row lost (`spot_loss_pause`).
 */
export function cooldownFor(
  closed: (Closed & Pick<Position, 'kind' | 'openedAt'>)[],
  c: Pick<Candidate, 'id' | 'kind'>,
  now: number,
  cfg: CooldownCfg,
): Cooldown | null {
  const prior = priorOn(closed, c.id, now);
  const last = prior[0];
  const lastPnl = last ? (last.pnlUsd ?? 0) : null;
  const losses = prior.filter((p) => (p.pnlUsd ?? 0) < 0 && p.closedAt! > now - COIN_LOSS_WINDOW_MS);
  const entries = prior.map((p) => p.openedAt).filter((at) => at > now - SPOT_ENTRY_WINDOW_MS).sort((a, b) => b - a);

  const waits: { rule: CooldownRule; untilMs: number }[] = [];
  if (last) {
    const streak = prior.length >= 2 && prior.slice(0, 2).every((p) => (p.pnlUsd ?? 0) < 0);
    const [rule, mins]: [CooldownRule, number] = streak
      ? ['loss_streak', cfg.COOLDOWN_LOSS_STREAK_MIN]
      : lastPnl! < 0
        ? ['after_loss', cfg.COOLDOWN_AFTER_LOSS_MIN]
        : ['after_exit', cfg.COOLDOWN_MIN];
    waits.push({ rule, untilMs: last.closedAt! + mins * 60_000 });
    // Losses in the window, newest first: the cap holds until the cap-th newest of them is 24 h old.
    const nth = losses[cfg.COIN_MAX_LOSSES_24H - 1];
    if (nth) waits.push({ rule: 'coin_loss_cap', untilMs: nth.closedAt! + COIN_LOSS_WINDOW_MS });
  }
  if (c.kind === 'spot') {
    // Same shape as the loss cap: the coin waits until the cap-th newest entry is 48 h old.
    const nth = entries[cfg.SPOT_MAX_ENTRIES_48H - 1];
    if (nth !== undefined) waits.push({ rule: 'coin_entry_cap', untilMs: nth + SPOT_ENTRY_WINDOW_MS });
    const spot = closed.filter((p) => p.kind === 'spot' && p.closedAt != null && p.closedAt <= now).sort((a, b) => a.closedAt! - b.closedAt!);
    const run = streakOf(spot);
    if (run.result === 'loss' && run.n >= cfg.SPOT_LOSS_STREAK) {
      waits.push({ rule: 'spot_loss_pause', untilMs: spot.at(-1)!.closedAt! + cfg.SPOT_LOSS_PAUSE_MIN * 60_000 });
    }
  }

  const wait = waits.reduce<(typeof waits)[number] | null>((a, b) => (a && a.untilMs >= b.untilMs ? a : b), null);
  if (!wait || now >= wait.untilMs) return null;
  return {
    ...wait,
    minutesLeft: Math.ceil((wait.untilMs - now) / 60_000),
    lastPnlUsd: lastPnl === null ? null : round(lastPnl, 2),
    lossesIn24h: losses.length,
    entriesIn48h: entries.length,
  };
}

/** The cage's form of `cooldownFor`: a refusal code and a readable reason, or null. */
export function cooldownCheck(store: Store, cfg: CooldownCfg, c: Candidate, now = Date.now()): { code: 'cooldown' | 'coin_entry_cap' | 'loss_pause'; detail: string } | null {
  const cd = cooldownFor(store.listPositions('closed', 10_000), c, now, cfg);
  return cd && cooldownRefusal(c, cd, cfg);
}

function cooldownRefusal(c: Candidate, cd: Cooldown, cfg: CooldownCfg): { code: 'cooldown' | 'coin_entry_cap' | 'loss_pause'; detail: string } {
  const wait = `in ${cd.minutesLeft} min`;
  switch (cd.rule) {
    case 'coin_entry_cap':
      return { code: 'coin_entry_cap', detail: `${c.symbol} was entered ${cd.entriesIn48h} times in 48 h (max ${cfg.SPOT_MAX_ENTRIES_48H}, win or lose); re-entry allowed ${wait}` };
    case 'spot_loss_pause':
      return { code: 'loss_pause', detail: `${cfg.SPOT_LOSS_STREAK}+ spot trades in a row lost; new spot entries resume ${wait}` };
    case 'coin_loss_cap':
      return { code: 'cooldown', detail: `${c.symbol} lost ${cd.lossesIn24h} times in 24 h (coin_loss_cap, max ${cfg.COIN_MAX_LOSSES_24H}); re-entry allowed ${wait}` };
    default:
      return {
        code: 'cooldown',
        detail: `${c.symbol} exited ${(cd.lastPnlUsd ?? 0) < 0 ? 'at a loss' : 'recently'} (${cd.rule}, last P&L ${cd.lastPnlUsd} USD); re-entry allowed ${wait}`,
      };
  }
}
