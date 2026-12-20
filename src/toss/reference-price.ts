function krxTick(price: number): number {
  if (price < 2_000) return 1;
  if (price < 5_000) return 5;
  if (price < 20_000) return 10;
  if (price < 50_000) return 50;
  if (price < 200_000) return 100;
  if (price < 500_000) return 500;
  return 1_000;
}

/** KRX rule: the ±30% band is cut to the base price's tick, then each limit to its own tick. */
function limitsForBase(base: number): { upper: number; lower: number } {
  const tick = krxTick(base);
  const width = Math.floor((base * 3) / 10 / tick) * tick;
  const upper = base + width;
  return {
    upper: Math.floor(upper / krxTick(upper)) * krxTick(upper),
    lower: base - width,
  };
}

/**
 * Recovers the KRX base price (등락률 기준가) from the day's price limits.
 *
 * The API has no per-symbol base price, and a KR daily close is the last
 * KRX+NXT trade, which often differs from the base the official change rate
 * uses. The limits are derived from the base, so they identify it: stocks by
 * solving the ±30% tick rule, ETFs/ETNs (5-won tick, ±30% or ±60%) by the
 * midpoint. Returns undefined when the limits do not follow either rule (new
 * listings, liquidation trading), where the daily close is the better answer.
 */
export function krBasePriceFromLimits(
  upper: number | undefined,
  lower: number | undefined,
  previousClose?: number,
): number | undefined {
  if (
    upper === undefined || lower === undefined ||
    !Number.isInteger(upper) || !Number.isInteger(lower) ||
    lower <= 0 || upper <= lower
  ) return undefined;
  const midpoint = (upper + lower) / 2;
  const band = (upper - lower) / 2 / midpoint;
  const isNormalBand = band > 0.28 && band < 0.305;
  const isLeveragedBand = band > 0.57 && band < 0.605;
  if (!isNormalBand && !isLeveragedBand) return undefined;

  if (isNormalBand) {
    // Only the upper limit loses value to rounding, so the base is at or
    // slightly above the midpoint.
    const candidates: number[] = [];
    const tick = krxTick(midpoint);
    for (
      let base = Math.ceil(midpoint / tick) * tick;
      base <= midpoint + krxTick(upper);
      base += krxTick(base)
    ) {
      const limits = limitsForBase(base);
      if (limits.upper === upper && limits.lower === lower) candidates.push(base);
    }
    if (candidates.length > 0) {
      const target = previousClose ?? midpoint;
      return candidates.reduce((best, base) =>
        Math.abs(base - target) < Math.abs(best - target) ? base : best,
      );
    }
  }
  return Number.isInteger(midpoint) ? midpoint : undefined;
}
