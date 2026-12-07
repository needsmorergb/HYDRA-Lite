import type { Ctx } from '../context.js';
// OWNER: trader worker. One tick: mark every open position, close on stop / take-profit / time stop.
export async function exitTick(_ctx: Ctx): Promise<void> {}
