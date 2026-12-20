import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRuntime } from "./runtime.js";
import type { QuoteState } from "./runtime/quote-state.js";
import { TossError } from "./toss/errors.js";
import type { Candle, MarketCalendar, PriceLimit, PriceQuote, StockInfo } from "./types.js";

/** Behaviour the official Toss documents define but the response shapes do not. */
const NOW = "2026-12-18T10:00:00+09:00";
const SAMSUNG: StockInfo = { symbol: "005930", name: "삼성전자", market: "KOSPI", currency: "KRW" };
// 180,000 is the KRX base price behind these limits.
const LIMIT: PriceLimit = { timestamp: NOW, upperLimitPrice: "234000", lowerLimitPrice: "126000", currency: "KRW" };

const daily = (date: string, closePrice: string): Candle =>
  ({ timestamp: `${date}T00:00:00+09:00`, closePrice, highPrice: closePrice, lowPrice: closePrice, currency: "KRW" });

const day = (date: string, open = true) => open
  ? { date, opensAt: Date.parse(`${date}T08:00:00+09:00`), closesAt: Date.parse(`${date}T20:00:00+09:00`) }
  : { date };
const FRIDAY: MarketCalendar = { previous: day("2026-12-17"), today: day("2026-12-18"), next: day("2026-12-21") };
const SATURDAY: MarketCalendar = { previous: day("2026-12-18"), today: day("2026-12-19", false), next: day("2026-12-21") };

function setup(stocks: StockInfo[] = [SAMSUNG]) {
  const log = vi.fn();
  const runtime = createRuntime({ settings: { clientId: "c", clientSecret: "s" }, log });
  const spies = {
    getStocks: vi.spyOn(runtime.rest, "getStocks").mockResolvedValue(stocks),
    getPrices: vi.spyOn(runtime.rest, "getPrices").mockImplementation(async () => stocks.map(
      ({ symbol, currency }): PriceQuote => ({ symbol, lastPrice: "177800", timestamp: NOW, currency }),
    )),
    getCandles: vi.spyOn(runtime.rest, "getCandles")
      .mockResolvedValue([daily("2026-12-18", "177800"), daily("2026-12-17", "178300")]),
    getPriceLimit: vi.spyOn(runtime.rest, "getPriceLimit").mockResolvedValue(LIMIT),
    getMarketCalendar: vi.spyOn(runtime.rest, "getMarketCalendar").mockResolvedValue(FRIDAY),
    setSymbols: vi.spyOn(runtime.socket, "setSymbols").mockImplementation(() => undefined),
    isSubscribed: vi.spyOn(runtime.socket, "isSubscribed").mockReturnValue(false),
  };
  const internals = runtime as unknown as {
    quotes: Map<string, QuoteState>;
    performRefresh(symbols?: readonly string[]): Promise<void>;
  };
  const action = { id: "key", setImage: async () => undefined, showAlert: async () => undefined };
  return {
    runtime, log, spies, action,
    appear: () => runtime.appear(action, { symbol: stocks[0]!.symbol, market: "KR", keyBehavior: "refresh" }),
    refresh: () => internals.performRefresh(),
    quote: () => internals.quotes.get(stocks[0]!.symbol)!,
  };
}

describe("runtime against the official API contract", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("measures a KR quote against the KRX base price, not the last NXT trade", async () => {
    const { runtime, appear, quote, refresh } = setup();
    await appear();
    expect(quote()).toMatchObject({ referencePrice: "180000", priceLimit: { upper: 234_000, lower: 126_000 } });
    // Reloading daily history must not fall back to the close.
    quote().historyLoadedAt = Date.now() - 300_000;
    await refresh();
    expect(quote().referencePrice).toBe("180000");
    await runtime.destroy();
  });

  it("uses the previous close while limits are missing or from another day, then corrects itself", async () => {
    const { runtime, appear, quote, refresh, spies } = setup();
    spies.getPriceLimit
      .mockRejectedValueOnce(new TossError("API", "down", true))
      .mockResolvedValueOnce({ ...LIMIT, timestamp: "2026-12-17T19:59:00+09:00" });
    await appear();
    expect(quote().referencePrice).toBe("178300");
    await refresh();
    expect(quote().referencePrice).toBe("178300");
    await refresh();
    expect(quote().referencePrice).toBe("180000");
    expect(spies.getCandles).toHaveBeenCalledTimes(1);
    await runtime.destroy();
  });

  it("keeps the chart and change rate when reloading daily history fails", async () => {
    const { runtime, appear, quote, refresh, spies } = setup();
    await appear();
    const { sparkline } = quote();
    expect(sparkline).toEqual([178_300, 177_800]);
    quote().historyLoadedAt = Date.now() - 300_000;
    spies.getCandles.mockRejectedValueOnce(new TossError("NETWORK", "offline", true));
    await refresh();
    expect(quote()).toMatchObject({ status: "ready", referencePrice: "180000", sparkline });
    await refresh();
    expect(spies.getCandles).toHaveBeenCalledTimes(3);
    await runtime.destroy();
  });

  it("keeps fresh prices when only the stock metadata request fails", async () => {
    const { runtime, appear, quote, refresh, spies } = setup();
    await appear();
    spies.getStocks.mockRejectedValue(new TossError("RATE_LIMITED", "slow down", true));
    spies.getPrices.mockResolvedValue([
      { symbol: "005930", lastPrice: "178000", timestamp: "2026-12-18T10:01:00+09:00", currency: "KRW" },
    ]);
    await refresh();
    expect(quote()).toMatchObject({ status: "ready", lastPrice: "178000" });
    await runtime.destroy();
  });

  it("does not call a streaming quote delayed because a background poll failed", async () => {
    const { runtime, action, appear, quote, refresh, spies } = setup();
    await appear();
    spies.isSubscribed.mockReturnValue(true);
    spies.getPrices.mockRejectedValue(new TossError("NETWORK", "offline", true));
    await refresh();
    expect(quote().status).toBe("ready");
    await runtime.keyDown(action);
    expect(quote()).toMatchObject({ status: "stale", message: "시세가 지연되었습니다." });
    await runtime.destroy();
  });

  it("explains an actionable failure on a quote with an older price and logs the outage once", async () => {
    const { runtime, log, appear, quote, refresh, spies } = setup();
    await appear();
    const blocked = new TossError("IP_NOT_ALLOWED", "blocked", false, "request-1");
    spies.getPrices.mockRejectedValueOnce(blocked).mockRejectedValueOnce(blocked);
    await refresh();
    await refresh();
    expect(quote()).toMatchObject({ status: "stale", message: "WTS에서 현재 IP를 허용해 주세요." });
    expect(log.mock.calls).toEqual([
      [{ event: "quote_refresh_failed", code: "IP_NOT_ALLOWED", requestId: "request-1" }],
    ]);
    await refresh();
    expect(quote()).toMatchObject({ status: "ready", message: undefined });
    await runtime.destroy();
  });

  it.each([
    ["거래정지", { krxTradingSuspended: true, liquidationTrading: true }],
    ["정리매매", { krxTradingSuspended: false, liquidationTrading: true }],
  ])("marks a key as %s", async (label, detail) => {
    const { runtime, appear } = setup([{ ...SAMSUNG, koreanMarketDetail: { nxtSupported: false, ...detail } }]);
    await appear();
    expect(decodeURIComponent(runtime.preview({ symbol: "005930", currency: "KRW" }))).toContain(label);
    await runtime.destroy();
  });

  const card = (runtime: ReturnType<typeof setup>["runtime"]) =>
    decodeURIComponent(runtime.preview({ symbol: "005930", name: "삼성전자", market: "KR", currency: "KRW" }));

  it.each([
    ["the session", "2026-12-18T20:00:00+09:00"],
    ["the request on a holiday", "2026-12-19T12:00:00+09:00"],
  ])("uses the KRX base price on a weekend when limits are stamped with %s", async (_label, timestamp) => {
    vi.setSystemTime(new Date("2026-12-19T12:00:00+09:00"));
    const { runtime, appear, quote, refresh, spies } = setup();
    spies.getMarketCalendar.mockResolvedValue(SATURDAY);
    spies.getPriceLimit.mockResolvedValue({ ...LIMIT, timestamp });
    await appear();
    expect(quote()).toMatchObject({ referencePrice: "180000", priceLimit: { date: "2026-12-18" } });
    await refresh();
    expect(spies.getPriceLimit).toHaveBeenCalledTimes(1);
    expect(card(runtime)).toContain(">휴장<");
    await runtime.destroy();
  });

  it("does not apply the next session's limits to the last one", async () => {
    vi.setSystemTime(new Date("2026-12-19T12:00:00+09:00"));
    const { runtime, appear, quote, spies } = setup();
    spies.getMarketCalendar.mockResolvedValue(SATURDAY);
    // Friday closed 20% up, and these limits are already built on that close.
    spies.getPrices.mockResolvedValue([{ symbol: "005930", lastPrice: "216000", timestamp: NOW, currency: "KRW" }]);
    spies.getCandles.mockResolvedValue([daily("2026-12-18", "216000"), daily("2026-12-17", "180000")]);
    spies.getPriceLimit.mockResolvedValue({
      ...LIMIT, timestamp: "2026-12-19T12:00:00+09:00", upperLimitPrice: "280500", lowerLimitPrice: "151500",
    });
    await appear();
    expect(quote()).toMatchObject({ referencePrice: "180000", priceLimit: undefined });
    await runtime.destroy();
  });

  it("keeps working without hours when the calendar is unavailable", async () => {
    const { runtime, appear, quote, spies } = setup();
    spies.getMarketCalendar.mockRejectedValue(new TossError("API", "down", true));
    await appear();
    expect(quote()).toMatchObject({ status: "ready", referencePrice: "180000" });
    expect(card(runtime)).not.toMatch(/마감|휴장/);
    await runtime.destroy();
  });
});

describe("refresh pace", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("polls rarely while the market is closed and resumes when it opens", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T19:58:30+09:00"));
    const { runtime, appear, quote, spies } = setup();
    vi.spyOn(runtime.socket, "currentState", "get").mockReturnValue("connected");
    const polls = async (minutes: number) => {
      const before = spies.getPrices.mock.calls.length;
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      return spies.getPrices.mock.calls.length - before;
    };
    const appeared = appear();
    await vi.advanceTimersByTimeAsync(1_000);
    await appeared;
    expect(runtime.quoteStatus("key")?.status).toBe("ready");
    await polls(3); // past 20:00
    expect(await polls(60)).toBe(6);
    // A failure restores the ordinary pace until the quote recovers.
    spies.getPrices.mockRejectedValueOnce(new TossError("NETWORK", "offline", true));
    while (quote().status === "ready") await vi.advanceTimersByTimeAsync(60_000);
    expect(await polls(2)).toBeGreaterThanOrEqual(1);
    expect(quote().status).toBe("ready");

    spies.getMarketCalendar.mockResolvedValue(SATURDAY);
    await vi.advanceTimersByTimeAsync(Date.parse("2026-12-21T07:59:59+09:00") - Date.now());
    expect(spies.getMarketCalendar.mock.calls.length).toBe(4); // one per Seoul date
    expect(await polls(5)).toBeGreaterThanOrEqual(4);
    await runtime.destroy();
  }, 30_000);

  it("retries a rejected subscription hourly, or at once when the listing status changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    const { runtime, appear, quote, refresh, spies } = setup([{ ...SAMSUNG, status: "SCHEDULED" }]);
    const appeared = appear();
    await vi.advanceTimersByTimeAsync(1_000);
    await appeared;
    const { onRejected } = (runtime.socket as unknown as {
      options: { onRejected(target: string, code: string): void };
    }).options;
    const declared = () => spies.setSymbols.mock.calls.filter(([entries]) => entries.length > 0).length;
    const reject = () => { onRejected("trade:kr:005930", "stock-not-found"); spies.setSymbols.mockClear(); };

    reject();
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(quote().status).toBe("stale");
    expect(declared()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(declared()).toBeGreaterThan(0);

    reject();
    await refresh();
    expect(declared()).toBe(0);
    spies.getStocks.mockResolvedValue([{ ...SAMSUNG, status: "ACTIVE" }]);
    await refresh();
    expect(declared()).toBe(1);
    await runtime.destroy();
  });
});
