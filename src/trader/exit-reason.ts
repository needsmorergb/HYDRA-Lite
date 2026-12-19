/**
 * Reads the reason the LLM gave for an exit. Pure text rules, deterministic: the trader drops an exit whose own reason argues
 * for holding, and an exit of an armed winner or a small green spot position whose reason is not a hard thesis break.
 */

/** Curly quotes to straight ones, so "isn’t" and "isn't" read the same. */
const plain = (reason: string) => reason.replace(/[\u2018\u2019]/g, "'");

/**
 * Phrases that argue for keeping a position open. An exit whose own reason says to hold (the model had no "hold" action and
 * sent an exit) is contradictory: it is dropped, never executed. Narrow on purpose: an exit that says "held 234 min" or
 * "no momentum to justify it" still argues for exiting and passes.
 */
const HOLD_RATIONALE: RegExp[] = [
  /\b(?:keep|keeping|leave|leaving)\s+(?:it|this|the\s+(?:position|trade))\s+open\b/i,
  /\b(?:rather\s+than|instead\s+of)\s+(?:exit|exiting|selling|closing)\b/i,
  /\b(?:keep|keeping|continue|continuing)\s+(?:to\s+)?(?:hold|holding)\b/i,
  /^\s*(?:hold|holding)\b/i,
  // The conclusion of the sentence is "holding": "...so the code manages the exit; holding."
  /(?:[.;:,]\s*|\s[-\u2013\u2014]\s*)(?:so\s+)?(?:(?:i\s+am|i'm|still|just)\s+)?(?:hold|holding)(?:\s+(?:it|on|this|the\s+position|for\s+now))*\s*[.!]*\s*$/i,
  /\bno\s+(?:sign\s+of\s+(?:a\s+)?)?thesis\s+break/i,
  /\bthesis\s+(?:is\s+|remains\s+|still\s+)*(?:intact|unbroken|holds|holding)\b/i,
  /\bthesis\s+(?:(?:is|has|still|clearly)\s+)*(?:not|isn't|hasn't|never)\s+(?:(?:yet|been|really|actually)\s+)*(?:broke|broken|invalidated)\b/i,
  /\b(?:code|floor)\s+(?:already\s+)?(?:manages|handles)\s+(?:the|this|its)\s+exit\b/i,
  /\b(?:do\s+not|don't|will\s+not|won't|no\s+reason\s+to)\s+(?:exit|sell|close)\b/i,
];
export const exitArguesToHold = (reason: string) => HOLD_RATIONALE.some((r) => r.test(plain(reason)));

/** The token or its pool is no longer safe to hold: always a hard break. */
const UNSAFE =
  /\b(?:rugged|rug[- ]?pull(?:ed)?|honeypot|delisted|exploited|hacked|(?:liquidity|pool|lp)\s+(?:(?:is|was|has|been|being|just)\s+)*(?:pulled|drained|removed|unlocked)|(?:mint|freeze)\s+authority\s+(?:(?:is|was|now|still)\s+)*(?:active|enabled|re-?enabled|not\s+revoked))\b/gi;
/** The reason states outright that the thesis broke ("weakened", "faded" or "looks broken" do not count). */
const THESIS_BROKE = /\b(?:hard\s+thesis[- ]break|thesis\s+(?:(?:is|has|been|now|clearly|fully)\s+)*(?:broke|broken|invalidated))\b/gi;
/** Profit-taking or a softening view dressed up as a thesis break. */
const SOFT =
  /\b(?:bank(?:ing)?|lock(?:ing|s)?\s+(?:in|the|this|a)|tak(?:e|ing)\s+(?:(?:the|this|a|my|some)\s+)?(?:[+\d.%]+\s+)?(?:gains?|profits?|win)|(?:rather|better)\s+than\s+(?:waiting|holding)|weaken\w*)/i;
/** A negation or a condition earlier in the same clause. */
const NOT_AFFIRMED = /(?:\b(?:no|not|never|without|if|unless|until|before|possible|potential|risk\s+of)\b|n't\b)[^.,;:]*$/i;

const affirmed = (text: string, re: RegExp) => [...text.matchAll(re)].some((m) => !NOT_AFFIRMED.test(text.slice(0, m.index)));

/**
 * True when an exit reason states a hard thesis break: the token or pool turned unsafe, or the thesis is stated as broken with
 * no profit-taking in the same reason. The only trader exit allowed on a winner above its
 * armed profit floor, and on a green spot position under SPOT_MIN_GREEN_EXIT_PCT.
 */
export function isHardThesisBreak(reason: string): boolean {
  const text = plain(reason);
  return affirmed(text, UNSAFE) || (affirmed(text, THESIS_BROKE) && !SOFT.test(text));
}
