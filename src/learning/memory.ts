import type { Store } from '../db.js';
import type { Candidate } from '../types.js';
import { MISSED_RUNNER_RULE } from './counterfactual.js';
import { cooldownFor, featuresFor, lessonMatches } from './features.js';
import { blockingLesson, farmFlag } from './gate.js';
import type { LearningCfg } from './types.js';

/**
 * The trader's memory for one tick: its scorecard, active lessons, coins cooling down, the last run's missed-runner
 * hindsight, and for each candidate the lesson ids it matches. Small on purpose (lessons are capped), so the prompt never bloats. `hidden` holds the
 * candidates the cage would refuse anyway (cooling down, flagged as a farm, or matching a block lesson): the trader never sees them.
 */
export function traderMemory(store: Store, cfg: LearningCfg, candidates: Candidate[], now = Date.now()) {
  const run = store.lastLearningRun();
  const lessons = store.listLessons('active');
  const closed = store.listPositions('closed', 10_000);
  const cooling = new Map<string, NonNullable<ReturnType<typeof cooldownFor>>>();
  const tags = new Map<string, string[]>();
  const hidden = new Set<string>();
  for (const c of candidates) {
    const cd = cfg.LEARNING_GATE ? cooldownFor(closed, c.id, now, cfg) : null;
    if (cd) cooling.set(c.id, cd);
    const f = featuresFor(c, closed, now);
    const hit = lessons.filter((l) => lessonMatches(l, f));
    if (hit.length) tags.set(c.id, hit.map((l) => l.id));
    if (cd || (cfg.LEARNING_GATE && (farmFlag(store, c) || blockingLesson(hit, c, closed, now)))) hidden.add(c.id);
  }
  const sc = run?.scorecard;
  // A summary built under an older runner rule (which counted dumps and bad prints as runners) is dropped, not shown.
  const mr = run?.missedRunners?.rule === MISSED_RUNNER_RULE ? run.missedRunners : undefined;
  const learning = {
    reflectedAt: run ? new Date(run.at).toISOString() : null,
    scorecard: sc
      ? {
          closedTrades: sc.trades, winRate: sc.winRate, avgWinUsd: sc.avgWinUsd, avgLossUsd: sc.avgLossUsd, avgWinPct: sc.avgWinPct,
          avgLossPct: sc.avgLossPct, expectancyUsd: sc.expectancyUsd, profitFactor: sc.profitFactor, realizedUsd: sc.realizedUsd,
          byMarket: sc.byKind, byExit: sc.byExit, streak: sc.streak, last10: sc.last10,
        }
      : null,
    antiPatterns: lessons.filter((l) => l.kind === 'anti_pattern').map((l) => ({ id: l.id, market: l.market, severity: l.severity, text: l.text })),
    rules: lessons.filter((l) => l.kind === 'rule').map((l) => ({ id: l.id, market: l.market, text: l.text })),
    cooldowns: candidates
      .filter((c) => cooling.has(c.id))
      .map((c) => ({ candidateId: c.id, symbol: c.symbol, minutesLeft: cooling.get(c.id)!.minutesLeft, rule: cooling.get(c.id)!.rule })),
    // Hindsight from the last run, for calibration only: nothing above (hidden, tags, cooldowns) reads it. Runners are
    // sustained, liquid winners only; dodged dumps and bad prints are separate counts and never listed as runners.
    missedRunners: mr
      ? {
          checked: mr.checked, runners: mr.runners, dodged: mr.dodged, badData: mr.badData,
          byReason: mr.byReason.slice(0, 3).map(({ stage, code, checked, runners, dodged }) => ({ stage, code, checked, runners, dodged })),
          top: mr.top
            .filter((x) => x.outcome === 'missed_runner')
            .slice(0, 3)
            .map(({ symbol, stage, code, finalMovePct }) => ({ symbol, stage, code, heldPct: finalMovePct })),
        }
      : null,
  };
  return { learning, hidden, tags };
}
