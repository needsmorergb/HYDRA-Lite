import type { Ctx } from '../context.js';
// OWNER: scouts worker. Each function runs one tick and writes candidates through ctx.store.
export async function spotDiscoveryTick(_ctx: Ctx): Promise<void> {}
export async function spotVerifyTick(_ctx: Ctx): Promise<void> {}
export async function stocksTick(_ctx: Ctx): Promise<void> {}
export async function perpsTick(_ctx: Ctx): Promise<void> {}
export const SCOUT_INTERVALS_SEC = { spotDiscovery: 60, spotVerify: 20, stocks: 300, perps: 180 } as const;
