import type { Ctx } from '../context.js';
// OWNER: trader worker. One tick: read candidates + positions, ask the LLM, write proposals, cage, execute.
export async function traderTick(_ctx: Ctx): Promise<void> {}
