import type { Store } from '../db.js';
import type { Candidate } from '../types.js';
import { cooldownFor, featuresFor, matches } from './features.js';
import type { LearningCfg, Lesson } from './types.js';

/**
 * The selectivity gate: the only way learning reaches an order. The cage calls it after its own checks; it can
 * return a refusal, never an approval, and it never changes a size. Refusal codes: cooldown, learned_block.
 */
export function selectivityCheck(
  store: Store,
  cfg: LearningCfg,
  c: Candidate,
  now = Date.now(),
): { code: 'cooldown' | 'learned_block'; detail: string } | null {
  if (!cfg.LEARNING_GATE) return null;
  const closed = store.listPositions('closed', 10_000);
  const cd = cooldownFor(closed, c.id, now, cfg);
  if (cd) {
    return {
      code: 'cooldown',
      detail: `${c.symbol} exited ${cd.lastPnlUsd < 0 ? 'at a loss' : 'recently'} (${cd.rule}, last P&L ${cd.lastPnlUsd} USD); re-entry allowed in ${cd.minutesLeft} min`,
    };
  }
  const block = blockingLesson(store.listLessons('active'), c, closed, now);
  if (block) return { code: 'learned_block', detail: `${block.id}: ${block.text}`.slice(0, 300) };
  return null;
}

export function blockingLesson(lessons: Lesson[], c: Candidate, closed: Parameters<typeof featuresFor>[1], now: number): Lesson | undefined {
  const f = featuresFor(c, closed, now);
  return lessons.find((l) => l.kind === 'anti_pattern' && l.severity === 'block' && matches(l.predicate, f));
}
