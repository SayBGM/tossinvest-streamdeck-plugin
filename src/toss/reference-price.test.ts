import { describe, expect, it } from "vitest";
import { krBasePriceFromLimits } from "./reference-price.js";

describe("KR base price from price limits", () => {
  // Base price, upper and lower limit as published for the 2026-12-18 session.
  it.each([
    ["stock whose upper limit is cut to a coarser tick", 232_500, 125_300, 179_000],
    ["ETF with a 5-won tick", 104_285, 56_155, 80_220],
    ["ETF around 12,000 won", 16_200, 8_730, 12_465],
    ["2x ETF with a 60% band", 85_870, 21_470, 53_670],
    ["2x ETF below 5,000 won", 7_240, 1_820, 4_530],
    ["2x ETF below 1,000 won", 176, 44, 110],
  ])("recovers the base of a %s", (_label, upper, lower, base) => {
    expect(krBasePriceFromLimits(upper, lower, base)).toBe(base);
  });

  it("stays within one tick when two bases share the same limits", () => {
    // 178,900 and 179,000 both give 232,500 / 125,300; the close decides.
    expect(krBasePriceFromLimits(232_500, 125_300, 178_850)).toBe(178_900);
    expect(krBasePriceFromLimits(232_500, 125_300, 179_300)).toBe(179_000);
  });

  it("round-trips every stock base price on the tick grid", () => {
    const tick = (price: number) =>
      price < 2_000 ? 1 : price < 5_000 ? 5 : price < 20_000 ? 10 : price < 50_000 ? 50
        : price < 200_000 ? 100 : price < 500_000 ? 500 : 1_000;
    let wrong = 0;
    for (let base = 100; base < 1_000_000; base += tick(base)) {
      const width = Math.floor((base * 3) / 10 / tick(base)) * tick(base);
      const upper = Math.floor((base + width) / tick(base + width)) * tick(base + width);
      if (krBasePriceFromLimits(upper, base - width, base) !== base) wrong += 1;
    }
    expect(wrong).toBe(0);
  });

  it.each([
    ["missing limits", undefined, undefined],
    ["a new listing (60%–400%)", 40_000, 6_000],
    ["an unrelated range", 999_999, 1],
    ["zero", 0, 0],
  ])("declines %s so the daily close is used", (_label, upper, lower) => {
    expect(krBasePriceFromLimits(upper, lower, 10_000)).toBeUndefined();
  });
});
