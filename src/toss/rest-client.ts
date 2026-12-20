import type {
  Candle,
  Market,
  MarketCalendar,
  PriceLimit,
  PriceQuote,
  StockInfo,
} from "../types.js";
import { AuthSession } from "./auth-session.js";
import { TossError } from "./errors.js";
import { RateGate } from "./rate-gate.js";
import {
  parseCandlesResponse,
  parseMarketCalendarResponse,
  parsePriceLimitResponse,
  parsePricesResponse,
  parseStocksResponse,
} from "./response-validation.js";
import { normalizeSymbol } from "../settings.js";

interface ApiErrorEnvelope {
  error?: { requestId?: unknown; code?: unknown; message?: unknown };
}

/** Keeps only the machine code and request id, never the server's free text. */
async function readFailure(response: Response): Promise<{ code: string; requestId?: string }> {
  let details: ApiErrorEnvelope | null = null;
  try {
    details = (await response.json()) as ApiErrorEnvelope | null;
  } catch {
    /* ignored */
  }
  const { code, requestId } = details?.error ?? {};
  return {
    code: typeof code === "string" ? code : "unknown",
    requestId: typeof requestId === "string" ? requestId : undefined,
  };
}

const MAX_AUTOMATIC_RETRY_DELAY_MS = 60_000;

function retryAfterDelayMs(value: string | null): number | undefined {
  if (value === null) return 1_000;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    if (seconds < 0) return 1_000;
    const delay = Math.max(1, seconds * 1_000);
    return delay <= MAX_AUTOMATIC_RETRY_DELAY_MS ? delay : undefined;
  }
  // RFC 7231 also permits an HTTP-date. Treat a stale date as a one-second
  // fallback, while declining a retry when the server asks us to wait too
  // long. This prevents malformed or unbounded headers from hanging a key.
  const retryAt = Date.parse(value);
  if (!Number.isFinite(retryAt)) return 1_000;
  const delay = Math.max(1_000, retryAt - Date.now());
  return delay <= MAX_AUTOMATIC_RETRY_DELAY_MS ? delay : undefined;
}

export interface TossRestClientOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly baseUrl?: string;
}

export class TossRestClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly baseUrl: string;
  private readonly marketData = new RateGate(Math.ceil(1_000 / 15));
  private readonly stock = new RateGate(200);
  private readonly chart = new RateGate(50);
  private readonly marketInfo = new RateGate(334);

  constructor(
    private readonly auth: AuthSession,
    options: TossRestClientOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? "https://openapi.tossinvest.com";
  }

  async getStocks(symbols: readonly string[]): Promise<StockInfo[]> {
    if (symbols.length === 0) return [];
    const normalized = this.normalizeSymbols(symbols);
    return this.request(
      this.stock,
      `/api/v1/stocks?symbols=${encodeURIComponent(normalized.join(","))}`,
      (payload) => parseStocksResponse(payload, normalized),
    );
  }

  async getPrices(symbols: readonly string[]): Promise<PriceQuote[]> {
    if (symbols.length === 0) return [];
    const normalized = this.normalizeSymbols(symbols);
    return this.request(
      this.marketData,
      `/api/v1/prices?symbols=${encodeURIComponent(normalized.join(","))}`,
      (payload) => parsePricesResponse(payload, normalized),
    );
  }

  async getCandles(symbol: string, count = 10): Promise<Candle[]> {
    const normalized = this.normalizeSymbol(symbol);
    if (!Number.isInteger(count) || count < 1 || count > 200) {
      throw new TossError("API", "Invalid candle count", false);
    }
    return this.request(
      this.chart,
      `/api/v1/candles?symbol=${encodeURIComponent(normalized)}&interval=1d&count=${count}&adjusted=true`,
      parseCandlesResponse,
    );
  }

  async getPriceLimit(symbol: string): Promise<PriceLimit> {
    const normalized = this.normalizeSymbol(symbol);
    return this.request(
      this.marketData,
      `/api/v1/price-limits?symbol=${encodeURIComponent(normalized)}`,
      parsePriceLimitResponse,
    );
  }

  async getMarketCalendar(market: Market): Promise<MarketCalendar> {
    return this.request(
      this.marketInfo,
      `/api/v1/market-calendar/${market}`,
      (payload) => parseMarketCalendarResponse(payload, market),
    );
  }

  async resolveSymbol(symbol: string): Promise<StockInfo> {
    const normalized = this.normalizeSymbol(symbol);
    const stocks = await this.getStocks([normalized]);
    const match = stocks.find(
      (stock) => stock.symbol.toUpperCase() === normalized,
    );
    if (!match)
      throw new TossError("INVALID_SYMBOL", "Stock was not found", false);
    if (match.status === "DELISTED")
      throw new TossError("DELISTED_SYMBOL", "Stock is delisted", false);
    return match;
  }

  marketFor(stock: StockInfo): Market {
    if (stock.currency !== "KRW" && stock.currency !== "USD") {
      throw new TossError(
        "INVALID_SYMBOL",
        "Only KR and US stocks are supported",
        false,
      );
    }
    const market = stock.market.toUpperCase();
    if (
      market === "KOSPI" ||
      market === "KOSDAQ" ||
      market === "KR_ETC" ||
      market === "KR"
    ) {
      return "KR";
    }
    if (
      market === "NYSE" ||
      market === "NASDAQ" ||
      market === "AMEX" ||
      market === "US_ETC" ||
      market === "US"
    ) {
      return "US";
    }
    return stock.currency === "USD" ? "US" : "KR";
  }

  private async request<T>(
    gate: RateGate,
    path: string,
    parseResult: (payload: unknown) => T,
    retries: { readonly auth: boolean; readonly rate: boolean } = { auth: true, rate: true },
  ): Promise<T> {
    // Every attempt, including a retry, competes for the same group quota.
    const { token, response } = await gate.run(async () => {
      const token = await this.auth.getToken();
      const requestStart = Date.now();
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new TossError("NETWORK", "Network error", true);
      }
      gate.observeLimit(response.headers.get("X-RateLimit-Limit"), requestStart);
      if (response.status === 429) {
        const delay = retryAfterDelayMs(response.headers.get("Retry-After"));
        if (delay === undefined) throw new TossError("RATE_LIMITED", "Rate limit exceeded", true);
        gate.defer(delay);
      }
      return { token, response };
    });

    if (response.status === 401) {
      this.auth.invalidate(token);
      if (retries.auth) return this.request(gate, path, parseResult, { ...retries, auth: false });
      // A token issued moments ago is only revoked when another program
      // using the same credentials has requested its own.
      const { code, requestId } = await readFailure(response);
      throw new TossError(
        code === "token-revoked" ? "TOKEN_REVOKED" : "AUTH_REQUIRED", "Token rejected", true, requestId,
      );
    }
    if (response.status === 403) {
      const { code, requestId } = await readFailure(response);
      throw code === "edge-blocked" || code === "forbidden"
        ? new TossError("ACCESS_BLOCKED", `Request was blocked (${code})`, false, requestId)
        : new TossError("IP_NOT_ALLOWED", "IP address is not allowed", false, requestId);
    }
    if (response.status === 429) {
      if (retries.rate) return this.request(gate, path, parseResult, { ...retries, rate: false });
      throw new TossError("RATE_LIMITED", "Rate limit exceeded", true);
    }
    if (!response.ok) {
      const { code, requestId } = await readFailure(response);
      // Only this error justifies splitting a price batch. A gateway 404
      // must not trigger a request for every symbol.
      if (response.status === 404 && code === "stock-not-found") {
        throw new TossError("INVALID_SYMBOL", "Stock was not found", false, requestId);
      }
      throw new TossError(
        code === "maintenance" ? "MAINTENANCE" : "API",
        `API request failed (${response.status})`,
        response.status >= 500,
        requestId,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new TossError("API", "API response is invalid", true);
    }
    return parseResult(payload);
  }

  private normalizeSymbol(value: string): string {
    const normalized = normalizeSymbol(value);
    if (!normalized) {
      throw new TossError("INVALID_SYMBOL", "Invalid symbol", false);
    }
    return normalized;
  }

  private normalizeSymbols(values: readonly string[]): string[] {
    if (values.length > 200) {
      throw new TossError("API", "Too many symbols", false);
    }
    return values.map((value) => this.normalizeSymbol(value));
  }
}

// Reuse the formatters for every tick and daily candle. Intl applies US DST.
const seoulDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });
const newYorkDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" });
const newYorkHour = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23",
});

/** Toss trading date. US day-market trades from 20:00 ET belong to the next day. */
export function marketDate(ts: string, market?: Market): string {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) return ts.slice(0, 10);
  if (market !== "US") return seoulDate.format(date);
  // At 20:00–23:59 in New York, UTC is already on the following date
  // under both EDT and EST. Daily bars themselves are stamped at local midnight.
  return Number(newYorkHour.format(date)) >= 20
    ? date.toISOString().slice(0, 10)
    : newYorkDate.format(date);
}

/** Newest completed session first, independent of the timestamp's UTC offset. */
export function completedDailyCandles(
  candles: readonly Candle[],
  quoteTimestamp: string | null | undefined,
  market?: Market,
): Candle[] {
  const date = quoteTimestamp ? marketDate(quoteTimestamp, market) : undefined;
  return candles
    .filter((candle) => !date || marketDate(candle.timestamp, market) < date)
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

export function selectReferencePrice(
  candles: readonly Candle[],
  quoteTimestamp: string | null = null,
  market?: Market,
): string | undefined {
  const sorted = completedDailyCandles(candles, quoteTimestamp, market);
  return sorted[quoteTimestamp ? 0 : 1]?.closePrice;
}
