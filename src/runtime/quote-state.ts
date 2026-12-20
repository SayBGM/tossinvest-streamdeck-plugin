import type {
  Candle,
  Market,
  PriceLimit,
  QuoteView,
  Signal,
  StockInfo,
} from "../types.js";
import {
  createSignalMemory,
  type SignalInput,
  type SignalMemory,
} from "../signals/detector.js";
import { averageClose } from "../signals/indicators.js";
import { TossError } from "../toss/errors.js";
import { krBasePriceFromLimits } from "../toss/reference-price.js";
import { completedDailyCandles, marketDate } from "../toss/rest-client.js";

/** Mutable data owned by one validated quote symbol. */
export interface QuoteState {
  readonly symbol: string;
  info?: StockInfo;
  lastPrice?: string;
  referencePrice?: string;
  highPrice?: string;
  lowPrice?: string;
  historyLoadedAt?: number;
  sparkline?: number[];
  timestamp?: string | null;
  status: QuoteView["status"];
  message?: string;
  refreshing?: boolean;
  market?: Market;
  priceLimit?: { upper?: number; lower?: number; date: string };
  movingAverages?: SignalInput["movingAverages"];
  sessionDate?: string;
  pendingSessionDate?: string;
  sessionVersion?: number;
  subscriptionRejected?: boolean;
  subscriptionRejectedAt?: number;
  subscriptionCapped?: boolean;
  readonly signalMemory: SignalMemory;
  activeSignal?: { signal: Signal; timer: ReturnType<typeof setTimeout> };
}

export function createQuoteState(symbol: string): QuoteState {
  return {
    symbol,
    status: "connecting",
    signalMemory: createSignalMemory(),
  };
}

export function numberOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function timestampMillis(
  value: string | null | undefined,
): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function sessionDateFor(
  timestamp: string | null | undefined,
  market: Market,
): string | undefined {
  return timestampMillis(timestamp) === undefined || !timestamp
    ? undefined
    : marketDate(timestamp, market);
}

export function acceptsPriceUpdate(
  currentTimestamp: string | null | undefined,
  incomingTimestamp: string | null | undefined,
  source: "rest" | "tick",
): boolean {
  const current = timestampMillis(currentTimestamp);
  const incoming = timestampMillis(incomingTimestamp);
  if (incoming === undefined) return current === undefined;
  if (current === undefined) return true;
  return source === "tick" ? incoming >= current : incoming > current;
}

/** Clears values tied to a trading day and starts accumulating the new range. */
export function beginQuoteSession(
  quote: QuoteState,
  sessionDate: string,
  initialPrice?: string,
): boolean {
  if (quote.sessionDate === sessionDate || quote.pendingSessionDate === sessionDate) {
    return false;
  }
  clearQuoteSession(quote);
  quote.pendingSessionDate = sessionDate;
  if (initialPrice !== undefined) mergeQuoteHighLow(quote, initialPrice, initialPrice);
  return true;
}

export function clearQuoteSession(quote: QuoteState): void {
  quote.sessionDate = undefined;
  quote.pendingSessionDate = undefined;
  quote.sessionVersion = (quote.sessionVersion ?? 0) + 1;
  quote.referencePrice = undefined;
  quote.priceLimit = undefined;
  quote.movingAverages = undefined;
  quote.historyLoadedAt = undefined;
  quote.sparkline = undefined;
  quote.highPrice = undefined;
  quote.lowPrice = undefined;
  if (quote.activeSignal) {
    clearTimeout(quote.activeSignal.timer);
    quote.activeSignal = undefined;
  }
}

export function isQuoteSessionContextCurrent(
  quote: QuoteState,
  market: Market,
  sessionDate: string | undefined,
  sessionVersion: number | undefined,
): boolean {
  if (quote.sessionVersion !== sessionVersion) return false;
  const currentDate = quote.pendingSessionDate ?? quote.sessionDate ??
    sessionDateFor(quote.timestamp, market);
  return currentDate === sessionDate;
}

export function mergeQuoteHighLow(
  quote: QuoteState,
  high: string | undefined,
  low: string | undefined,
): void {
  const highNumber = numberOrUndefined(high);
  if (highNumber !== undefined) {
    const currentHigh = numberOrUndefined(quote.highPrice);
    if (currentHigh === undefined || highNumber > currentHigh) quote.highPrice = high;
  }
  const lowNumber = numberOrUndefined(low);
  if (lowNumber !== undefined) {
    const currentLow = numberOrUndefined(quote.lowPrice);
    if (currentLow === undefined || lowNumber < currentLow) quote.lowPrice = low;
  }
}

/** Apply the same range and chart rules to REST fallback and live trades. */
export function mergeLatestPrice(quote: QuoteState, price: string, timestamp: string | null): void {
  quote.lastPrice = price;
  quote.timestamp = timestamp;
  if (timestamp) mergeQuoteHighLow(quote, price, price);
  if (quote.sparkline?.length) {
    quote.sparkline = [...quote.sparkline.slice(0, -1), Number(price)];
  }
}

/**
 * KR change rates are measured against the KRX base price, which a daily close
 * (the last KRX+NXT trade) can differ from. Price limits reveal that base.
 */
export function applyKrBasePrice(quote: QuoteState, sessionDate: string | undefined): void {
  if (!sessionDate || quote.priceLimit?.date !== sessionDate) return;
  const { upper, lower } = quote.priceLimit;
  const base = krBasePriceFromLimits(upper, lower, numberOrUndefined(quote.referencePrice));
  if (base !== undefined) quote.referencePrice = String(base);
}

/**
 * Whether limits stamped after the quote's session are still that session's.
 * Off hours they may already be the next one's, whose base sits at the current
 * price instead of the previous close.
 */
export function limitsFitSession(quote: QuoteState, limit: PriceLimit): boolean {
  const previous = numberOrUndefined(quote.referencePrice);
  const current = numberOrUndefined(quote.lastPrice);
  const base = krBasePriceFromLimits(
    numberOrUndefined(limit.upperLimitPrice), numberOrUndefined(limit.lowerLimitPrice), previous,
  );
  return previous !== undefined && current !== undefined && base !== undefined &&
    Math.abs(base - previous) <= Math.abs(base - current);
}

export function applyDailyHistory(
  quote: QuoteState,
  candles: readonly Candle[],
  market: Market,
  sessionDate: string | undefined,
): void {
  if (candles.some((c) => c.currency && c.currency !== quote.info?.currency)) {
    throw new TossError("API", "Unexpected candle currency", true);
  }
  const sorted = completedDailyCandles(candles, quote.timestamp, market);
  // With no trade time, the most recent daily bar stands in for the current
  // price point. Do not assign a session or arm signals until a trade arrives.
  const completed = sessionDate ? sorted : sorted.slice(1);
  quote.referencePrice = completed[0]?.closePrice;
  // Before a US regular-session candle exists, preserve the previous close
  // and reserve a separate point for the current day-market price.
  quote.sparkline = completed.slice(0, 9).reverse().map((c) => Number(c.closePrice));
  if (quote.lastPrice) quote.sparkline.push(Number(quote.lastPrice));
  const current = sessionDate && candles.find((c) => sessionDateFor(c.timestamp, market) === sessionDate);
  if (current) mergeQuoteHighLow(quote, current.highPrice, current.lowPrice);
  quote.movingAverages = ([20, 60, 120] as const).flatMap((period) => {
    const value = averageClose(completed, period);
    return value === undefined ? [] : [{ period, value }];
  });
  quote.sessionDate = sessionDate;
  quote.pendingSessionDate = undefined;
  quote.historyLoadedAt = completed.length ? Date.now() : undefined;
}
