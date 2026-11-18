// Planned-input advice for /cache-status. A caller that is about to send a request describes it (its size) and the
// router answers whether to send it as planned or to cut it first, using what only the router knows: the model's cache
// state, its price cliff, and how the router's size units relate to that model's real tokens.
//
//   plan: { units } | { bytes } | { body }   units = ceil(bytes / 4), the measure `prefixrouter context` already uses;
//                                            `body` is the Anthropic-shaped request, measured by lib/breakdown.js
//
// Per rule (wins) or endpoint config:
//   priceCliffTokens  input size above which the provider reprices the whole request (Haiku: 100000). Unset = no cliff.
//   cliffMargin       fraction of the cliff to stay under, default 0.9 (token counts are estimated).
//   coldCutUnits      when the cache is cold, the largest request worth sending as is. For a model with very cheap cached
//                     input a cold fill is the expensive part, so this is how small to make it. Unset = never cut for coldness.
//
// The answer keeps `cache` truthful (live / expired) and adds the decision beside it, so a warm request that would cross the
// cliff reads "live, cut, over-cliff" rather than a false "expired".
import { breakdownBody } from "./breakdown.js";

export const DEFAULT_CLIFF_MARGIN = 0.9;
export const MIN_CALIBRATION_SAMPLES = 5;

const isCount = (n) => Number.isFinite(n) && n >= 0;

/** Units for a plan, or throws a message fit for a 400. Exactly one of units, bytes, body. */
export function planUnits(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw new Error('"plan" must be an object');
  const given = ["units", "bytes", "body"].filter((k) => plan[k] !== undefined);
  if (given.length !== 1) throw new Error('"plan" needs exactly one of "units", "bytes" or "body"');
  if (given[0] === "units") {
    if (!isCount(plan.units)) throw new Error('"plan.units" must be a non-negative number');
    return Math.ceil(plan.units);
  }
  if (given[0] === "bytes") {
    if (!isCount(plan.bytes)) throw new Error('"plan.bytes" must be a non-negative number');
    return Math.ceil(plan.bytes / 4);
  }
  if (!plan.body || typeof plan.body !== "object" || Array.isArray(plan.body)) throw new Error('"plan.body" must be a request object');
  return breakdownBody(plan.body).totalUnits;
}

/**
 * Decide. `calibration` = { ratio, samples } from measured usage, or null (then 1 token per unit: the unit is already a
 * bytes/4 ballpark). `cache` is "live" or "expired".
 */
export function adviseFromPlan({ units, cache, calibration, cliffTokens, cliffMargin, coldCutUnits }) {
  const measured = !!calibration && calibration.samples >= MIN_CALIBRATION_SAMPLES && calibration.ratio > 0;
  const tokensPerUnit = measured ? calibration.ratio : 1;
  const estTokens = Math.ceil(units * tokensPerUnit);
  const margin = cliffMargin ?? DEFAULT_CLIFF_MARGIN;
  const limitTokens = cliffTokens ? Math.floor(cliffTokens * margin) : null;
  const limitUnits = limitTokens !== null ? Math.floor(limitTokens / tokensPerUnit) : null;
  const cold = cache === "expired";
  const overCliff = limitTokens !== null && estTokens > limitTokens;
  const overCold = cold && coldCutUnits != null && units > coldCutUnits;

  let advice = "ok";
  let reason = null;
  let maxUnits;
  if (overCliff || overCold) {
    advice = "cut";
    reason = overCliff ? (cold ? "cold-over-cliff" : "over-cliff") : "cold";
    maxUnits = Math.min(overCliff ? limitUnits : Infinity, overCold ? coldCutUnits : Infinity);
  }
  return {
    units,
    estTokens,
    tokensPerUnit: Math.round(tokensPerUnit * 1000) / 1000,
    ratioSource: measured ? "measured" : "default",
    samples: calibration?.samples ?? 0,
    cliffTokens: cliffTokens ?? null,
    cliffMargin: cliffTokens ? margin : null,
    limitTokens,
    advice,
    reason,
    ...(maxUnits !== undefined ? { maxUnits } : {}),
    ...(advice === "ok" && limitUnits !== null ? { headroomUnits: Math.max(0, limitUnits - units) } : {}),
  };
}
