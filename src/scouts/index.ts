// Scouts: propose-only. They write candidates through ctx.store; they never trade or sign.
export { spotDiscoveryTick, spotVerifyTick } from './spot.js';
export { stocksTick } from './stocks.js';
export { perpsTick } from './perps.js';
export { refreshCandles } from './candles.js';
export const SCOUT_INTERVALS_SEC = { spotDiscovery: 60, spotVerify: 20, stocks: 300, perps: 180 } as const;
