import type { Ctx } from './context.js';

/** The one periodic runner: no overlap per unit, errors logged as events, never thrown out of the loop. */
export function every(ctx: Ctx, unit: string, seconds: number, tick: () => Promise<void>): () => void {
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await tick();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.log(unit, `tick failed: ${message}`);
      ctx.store.event(unit, 'error', { message });
    } finally {
      running = false;
    }
  };
  void run();
  const t = setInterval(run, seconds * 1000);
  return () => {
    stopped = true;
    clearInterval(t);
  };
}
