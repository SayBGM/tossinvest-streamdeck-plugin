import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseMarketCalendarResponse } from "../toss/response-validation.js";
import { MarketHours } from "./market-hours.js";

const at = (time: string) => Date.parse(`${time}+09:00`);
const krDay = (date: string, open = true) => ({
  date,
  integrated: open ? {
    preMarket: { startTime: `${date}T08:00:00+09:00`, endTime: `${date}T09:00:00+09:00`, singlePriceAuctionStartTime: null },
    regularMarket: { startTime: `${date}T09:00:00+09:00`, endTime: `${date}T15:30:00+09:00` },
    afterMarket: { startTime: `${date}T15:30:00+09:00`, endTime: `${date}T20:00:00+09:00` },
  } : null,
});
const usDay = (date: string, nextDate: string) => ({
  date,
  dayMarket: { startTime: `${date}T10:00:00+09:00`, endTime: `${date}T17:50:00+09:00` },
  preMarket: { startTime: `${date}T18:00:00+09:00`, endTime: `${date}T23:30:00+09:00` },
  regularMarket: { startTime: `${date}T23:30:00+09:00`, endTime: `${nextDate}T06:00:00+09:00` },
  afterMarket: { startTime: `${nextDate}T06:00:00+09:00`, endTime: `${nextDate}T08:00:00+09:00` },
});
const saturday = { today: krDay("2026-12-19", false), previousBusinessDay: krDay("2026-12-18"), nextBusinessDay: krDay("2026-12-21") };
const friday = { today: krDay("2026-12-18"), previousBusinessDay: krDay("2026-12-17"), nextBusinessDay: krDay("2026-12-21") };

describe("market hours", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => { vi.useRealTimers(); });

  const loaded = async (market: "KR" | "US", result: unknown) => {
    const hours = new MarketHours(async () => parseMarketCalendarResponse({ result }, market), () => undefined);
    await hours.load(market);
    return hours;
  };

  it("distinguishes trading, closed and holiday hours in KR", async () => {
    const weekday = await loaded("KR", friday);
    expect(weekday.phase("KR", at("2026-12-18T07:59:59"))).toBe("closed");
    expect(weekday.phase("KR", at("2026-12-18T08:00:00"))).toBe("open");
    expect(weekday.phase("KR", at("2026-12-18T19:59:59"))).toBe("open");
    expect(weekday.phase("KR", at("2026-12-18T20:00:00"))).toBe("closed");
    expect(weekday.nextOpen("KR", at("2026-12-18T20:00:00"))).toBe(at("2026-12-21T08:00:00"));
    const weekend = await loaded("KR", saturday);
    expect(weekend.phase("KR", at("2026-12-19T12:00:00"))).toBe("holiday");
    expect(weekend.tradingDateAt("KR", at("2026-12-19T12:00:00"))).toBe("2026-12-18");
    expect(weekend.tradingDateAt("KR", at("2026-12-21T08:00:00"))).toBe("2026-12-21");
  });

  it("treats a US trading day as one window past Seoul midnight, short breaks included", async () => {
    const hours = await loaded("US", {
      today: usDay("2026-12-18", "2026-12-19"),
      previousBusinessDay: usDay("2026-12-17", "2026-12-18"),
      nextBusinessDay: usDay("2026-12-21", "2026-12-22"),
    });
    expect(hours.phase("US", at("2026-12-18T17:55:00"))).toBe("open");
    expect(hours.phase("US", at("2026-12-19T07:59:59"))).toBe("open");
    expect(hours.phase("US", at("2026-12-19T08:00:00"))).toBe("closed");
  });

  it("answers nothing without a calendar or past the last known day", async () => {
    const hours = await loaded("KR", friday);
    expect(hours.phase("US")).toBeUndefined();
    expect(hours.phase("KR", at("2026-12-21T20:00:00"))).toBeUndefined();
  });

  it("loads once per Seoul date, shares a pending request and waits five minutes after a failure", async () => {
    vi.setSystemTime(at("2026-12-18T10:00:00"));
    const fetch = vi.fn(async () => parseMarketCalendarResponse({ result: friday }, "KR"));
    const onChange = vi.fn();
    const hours = new MarketHours(fetch, onChange);
    fetch.mockRejectedValueOnce(new Error("offline"));
    await Promise.all([hours.load("KR"), hours.load("KR")]);
    await hours.load("KR");
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(at("2026-12-18T10:05:00"));
    await hours.load("KR");
    await hours.load("KR");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    vi.setSystemTime(at("2026-12-19T00:00:00"));
    await hours.load("KR");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a missing day", { ...friday, today: undefined }],
    ["a malformed session", { ...friday, today: { date: "2026-12-18", integrated: { regularMarket: { startTime: "09:00", endTime: "15:30" } } } }],
    ["a reversed session", { ...friday, today: { date: "2026-12-18", integrated: { regularMarket: {
      startTime: "2026-12-18T15:30:00+09:00", endTime: "2026-12-18T09:00:00+09:00" } } } }],
  ])("rejects %s instead of guessing", (_label, result) => {
    expect(() => parseMarketCalendarResponse({ result }, "KR")).toThrow("invalid");
  });
});
