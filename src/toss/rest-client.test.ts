import { describe, expect, it, vi } from "vitest";
import {
  marketDate,
  selectReferencePrice,
  TossRestClient,
} from "./rest-client.js";
import { AuthSession } from "./auth-session.js";
import { TossError } from "./errors.js";

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Toss REST client", () => {
  it("shares one token issuance for concurrent callers and batches prices", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        response({
          result: [
            {
              symbol: "005930",
              timestamp: null,
              lastPrice: "72000",
              currency: "KRW",
            },
          ],
        }),
      );
    const auth = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch },
    );
    const client = new TossRestClient(auth, { fetch });
    await Promise.all([auth.getToken(), auth.getToken()]);
    const prices = await client.getPrices(["005930"]);
    expect(prices[0]?.lastPrice).toBe("72000");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[1]?.[0])).toContain("symbols=005930");
  });

  it("selects the candle before the quote trading date", () => {
    expect(
      selectReferencePrice(
        [
          {
            timestamp: "2026-09-03T09:00:00+09:00",
            closePrice: "110",
            currency: "KRW",
          },
          {
            timestamp: "2026-09-02T09:00:00+09:00",
            closePrice: "100",
            currency: "KRW",
          },
        ],
        "2026-09-03T10:00:00+09:00",
        "KR",
      ),
    ).toBe("100");

    expect(
      selectReferencePrice(
        [
          {
            timestamp: "2026-09-02T09:00:00+09:00",
            closePrice: "100",
            currency: "KRW",
          },
        ],
        "2026-09-03T10:00:00+09:00",
        "KR",
      ),
    ).toBe("100");

    // US stock: today is Sep 2 EDT (Sep 3 KST). Yesterday is Sep 1 EDT.
    expect(
      selectReferencePrice(
        [
          {
            timestamp: "2026-09-02T13:30:00Z",
            closePrice: "185.50",
            currency: "USD",
          },
          {
            timestamp: "2026-09-01T13:30:00Z",
            closePrice: "180.00",
            currency: "USD",
          },
        ],
        "2026-09-02T17:30:00Z",
        "US",
      ),
    ).toBe("180.00");

    // Null timestamp fallback: selects previous day sorted[1] (전일 종가)
    expect(
      selectReferencePrice(
        [
          {
            timestamp: "2026-09-02T13:30:00Z",
            closePrice: "185.50",
            currency: "USD",
          },
          {
            timestamp: "2026-09-01T13:30:00Z",
            closePrice: "180.00",
            currency: "USD",
          },
        ],
        null,
        "US",
      ),
    ).toBe("180.00");
  });

  it("formats market dates for KR (Asia/Seoul) and US (America/New_York), falling back on invalid input", () => {
    expect(marketDate("2026-09-02T16:00:00Z", "KR")).toBe("2026-09-03");
    expect(marketDate("2026-09-02T16:00:00Z", "US")).toBe("2026-09-02");
    expect(marketDate("2026-09-02T16:00:00Z")).toBe("2026-09-03");
    expect(marketDate("not-a-real-date")).toBe("not-a-real");
  });

  it("fetches and normalizes price limits, mapping null to undefined", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        response({
          result: {
            timestamp: "2026-09-07T09:00:00+09:00",
            upperLimitPrice: "93600",
            lowerLimitPrice: "50400",
            currency: "KRW",
          },
        }),
      );
    const auth = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch },
    );
    const client = new TossRestClient(auth, { fetch });
    const limit = await client.getPriceLimit("005930");
    expect(limit).toEqual({
      timestamp: "2026-09-07T09:00:00+09:00",
      upperLimitPrice: "93600",
      lowerLimitPrice: "50400",
      currency: "KRW",
    });
    expect(String(fetch.mock.calls[1]?.[0])).toContain(
      "/api/v1/price-limits?symbol=005930",
    );

    const fetchUs = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        response({
          result: {
            timestamp: null,
            upperLimitPrice: null,
            lowerLimitPrice: null,
            currency: "USD",
          },
        }),
      );
    const authUs = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch: fetchUs },
    );
    const clientUs = new TossRestClient(authUs, { fetch: fetchUs });
    const usLimit = await clientUs.getPriceLimit("AAPL");
    expect(usLimit).toEqual({
      timestamp: null,
      upperLimitPrice: undefined,
      lowerLimitPrice: undefined,
      currency: "USD",
    });
  });

  it("normalizes symbols before building URLs and enforces the candle count range", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        response({ result: [{ symbol: "AAPL", timestamp: null, lastPrice: "0", currency: "USD" }] }),
      );
    const auth = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch },
    );
    const client = new TossRestClient(auth, { fetch });
    await client.getPrices([" aapl "]);
    expect(String(fetch.mock.calls[1]?.[0])).toContain("symbols=AAPL");
    await expect(client.getCandles("AAPL", 0)).rejects.toMatchObject({
      code: "API",
      retryable: false,
    });
    await expect(client.getCandles("AAPL", 201)).rejects.toMatchObject({
      code: "API",
      retryable: false,
    });
    await expect(client.getPrices(["bad symbol"])).rejects.toMatchObject({
      code: "INVALID_SYMBOL",
    });
  });

  it("does not wait indefinitely for an excessive valid Retry-After value", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        new Response("", {
          status: 429,
          headers: { "Retry-After": "120" },
        }),
      );
    const auth = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch },
    );
    const client = new TossRestClient(auth, { fetch });
    await expect(client.getPrices(["005930"])).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("aligns US marketDate with the NY prev-day 20:00 to 20:00 trading day boundary", () => {
    expect(marketDate("2026-03-25T10:00:00+09:00", "US")).toBe("2026-03-25");
    expect(marketDate("2026-12-21T11:00:00+09:00", "US")).toBe("2026-12-21");
    expect(marketDate("2026-10-05T13:00:00+09:00", "US")).toBe("2026-10-05");
    expect(marketDate("2026-09-07T23:30:00Z", "US")).toBe("2026-09-07");
  });

  it("maps official OpenAPI market enums to KR and US", () => {
    const auth = new AuthSession({
      schemaVersion: 1,
      clientId: "client",
      clientSecret: "secret",
      renderMode: "realtime",
      signalDurationSec: 5,
    });
    const client = new TossRestClient(auth);
    for (const market of ["KOSPI", "KOSDAQ", "KR_ETC"]) {
      expect(
        client.marketFor({ symbol: "005930", name: "Test", market, currency: "KRW" }),
      ).toBe("KR");
    }
    for (const market of ["NASDAQ", "NYSE", "AMEX", "US_ETC"]) {
      expect(
        client.marketFor({ symbol: "AAPL", name: "Test", market, currency: "USD" }),
      ).toBe("US");
    }
  });

  it("rejects delisted stocks in resolveSymbol with DELISTED_SYMBOL", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        response({ access_token: "token", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(
        response({
          result: [
            {
              symbol: "OLD1",
              name: "Delisted Corp",
              market: "KOSPI",
              currency: "KRW",
              status: "DELISTED",
            },
          ],
        }),
      );
    const auth = new AuthSession(
      {
        schemaVersion: 1,
        clientId: "client",
        clientSecret: "secret",
        renderMode: "realtime",
        signalDurationSec: 5,
      },
      { fetch },
    );
    const client = new TossRestClient(auth, { fetch });
    await expect(client.resolveSymbol("OLD1")).rejects.toMatchObject({
      code: "DELISTED_SYMBOL",
      retryable: false,
    });
  });

  it.each([null, { error: { code: "edge-blocked" } }])(
    "does not interpret a gateway or malformed 404 as a missing stock (%j)",
    async (body) => {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(response({ access_token: "token", expires_in: 3600 }))
        .mockResolvedValueOnce(response(body, 404));
      const auth = new AuthSession({
        schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5,
      }, { fetch });
      const client = new TossRestClient(auth, { fetch });
      await expect(client.getPrices(["AAPL", "MSFT"])).rejects.toMatchObject({ code: "API" });
    },
  );

  it("maps OAuth 400 and 403 edge-blocked to INVALID_CREDENTIALS, normal 403 to IP_NOT_ALLOWED, and adopts TokenSnapshot", async () => {
    const onTokenIssued = vi.fn();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response({ error: "invalid_request" }, 400))
      .mockResolvedValueOnce(response({ error: { code: "edge-blocked" } }, 403))
      .mockResolvedValueOnce(response({ error: "access_denied" }, 403));

    const settings = {
      schemaVersion: 1 as const,
      clientId: "client",
      clientSecret: "secret",
      renderMode: "realtime" as const,
      signalDurationSec: 5,
    };
    const auth = new AuthSession(settings, { fetch, onTokenIssued });
    await expect(auth.getToken()).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    auth.retryNow();
    await expect(auth.getToken()).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    auth.retryNow();
    await expect(auth.getToken()).rejects.toMatchObject({ code: "IP_NOT_ALLOWED" });

    const changed = auth.updateSettings(settings, {
      accessToken: "adopted-token",
      expiresAt: Date.now() + 3600_000,
    });
    expect(changed).toBe(true);
    expect(onTokenIssued).toHaveBeenCalledWith("adopted-token");
    await expect(auth.getToken()).resolves.toBe("adopted-token");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe("Toss trading day", () => {
  it.each([
    ["2026-10-05T08:59:59.999+09:00", "2026-10-04"],
    ["2026-10-05T09:00:00+09:00", "2026-10-05"],
    ["2026-10-05T13:00:00+09:00", "2026-10-05"],
    ["2026-12-21T09:59:59+09:00", "2026-12-20"],
    ["2026-12-21T10:00:00+09:00", "2026-12-21"],
    ["2026-12-21T14:00:00+09:00", "2026-12-21"],
    ["2026-03-08T19:59:59-04:00", "2026-03-08"],
    ["2026-11-01T20:00:00-05:00", "2026-11-02"],
  ])("maps %s at the 20:00 New York boundary", (timestamp, date) => {
    expect(marketDate(timestamp, "US")).toBe(date);
  });

  it("does not substitute a current or future close for a missing previous close", () => {
    const today = { timestamp: "2026-10-05T13:00:00+09:00", closePrice: "110" };
    const tomorrow = { timestamp: "2026-10-06T13:00:00+09:00", closePrice: "120" };
    const dayMarket = "2026-10-05T09:10:00+09:00";
    expect(selectReferencePrice([today], dayMarket, "US")).toBeUndefined();
    expect(selectReferencePrice([today, tomorrow], dayMarket, "US")).toBeUndefined();
  });
});

describe("Toss session and quota handling", () => {
  const settings = {
    schemaVersion: 1, clientId: "client", clientSecret: "secret",
    renderMode: "realtime", signalDurationSec: 5,
  } as const;

  it("adopts the validated token on repeated saves and ignores late 401s", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response({ access_token: "old", expires_in: 86400 }))
      .mockResolvedValueOnce(response({ access_token: "new", expires_in: 86400 }));
    const auth = new AuthSession(settings, { fetch });
    const old = await auth.getToken();
    const validated = new AuthSession(settings, { fetch });
    const snapshot = await validated.test();
    expect(auth.updateSettings(settings, snapshot)).toBe(true);
    auth.invalidate(old);
    expect(await auth.getToken()).toBe("new");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shares one replacement for simultaneous REST 401s across groups", async () => {
    let issues = 0;
    const fetch: typeof globalThis.fetch = async (url, options) => {
      if (String(url).endsWith("/token")) return response({ access_token: String(++issues), expires_in: 86400 });
      return new Headers(options?.headers).get("Authorization") === "Bearer 1"
        ? response({}, 401) : response({ result: [] });
    };
    const client = new TossRestClient(new AuthSession(settings, { fetch }), { fetch });
    await Promise.all([client.getPrices(["AAPL"]), client.getStocks(["AAPL"])]);
    expect(issues).toBe(2);
  });

  it.each([
    [403, "ip-not-allowed", "IP_NOT_ALLOWED"],
    [403, "edge-blocked", "ACCESS_BLOCKED"],
    [403, "forbidden", "ACCESS_BLOCKED"],
    [401, "token-revoked", "TOKEN_REVOKED"],
    [401, "invalid-token", "AUTH_REQUIRED"],
    [500, "maintenance", "MAINTENANCE"],
    [500, "internal-error", "API"],
  ])("explains HTTP %i %s as %s and keeps the request id", async (status, code, expected) => {
    const fetch: typeof globalThis.fetch = async (url) => String(url).endsWith("/token")
      ? response({ access_token: "test", expires_in: 86400 })
      : response({ error: { code, requestId: "request-1", message: "server text" } }, status);
    const client = new TossRestClient(new AuthSession(settings, { fetch }), { fetch });
    const error = await client.getPrices(["AAPL"]).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: expected, requestId: "request-1" });
    expect(String(error)).not.toContain("server text");
  });

  it.each([
    ["invalid_client", 401, 300_000],
    ["access_denied", 403, 60_000],
  ])("pauses token requests after %s until a retry is due or requested", async (error, status, wait) => {
    let now = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response({ error }, status));
    const auth = new AuthSession(settings, { fetch, now: () => now });
    for (let poll = 0; poll < 5; poll += 1) await expect(auth.getToken()).rejects.toBeInstanceOf(TossError);
    expect(fetch).toHaveBeenCalledTimes(1);
    auth.retryNow();
    await expect(auth.getToken()).rejects.toBeInstanceOf(TossError);
    expect(fetch).toHaveBeenCalledTimes(2);
    now = wait - 1;
    await expect(auth.getToken()).rejects.toBeInstanceOf(TossError);
    expect(fetch).toHaveBeenCalledTimes(2);
    now = wait;
    await expect(auth.getToken()).rejects.toBeInstanceOf(TossError);
    expect(fetch).toHaveBeenCalledTimes(3);
    // Changed credentials are tried at once.
    auth.updateSettings({ ...settings, clientSecret: "other" });
    await expect(auth.getToken()).rejects.toBeInstanceOf(TossError);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps retrying token requests after temporary failures", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ access_token: "token", expires_in: 86400 }));
    const auth = new AuthSession(settings, { fetch });
    await expect(auth.getToken()).rejects.toMatchObject({ code: "NETWORK" });
    await expect(auth.getToken()).rejects.toMatchObject({ code: "API" });
    await expect(auth.getToken()).resolves.toBe("token");
  });

  it("recovers when an expired token is followed by a rate limit", async () => {
    const replies = [
      response({ error: { code: "expired-token" } }, 401),
      new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      response({ result: [] }),
    ];
    const fetch: typeof globalThis.fetch = async (url) => String(url).endsWith("/token")
      ? response({ access_token: "test", expires_in: 86400 }) : replies.shift()!;
    const client = new TossRestClient(new AuthSession(settings, { fetch }), { fetch });
    await expect(client.getPrices(["AAPL"])).resolves.toEqual([]);
  });

  it("applies a lower server limit and Retry-After to the whole group including retries", async () => {
    vi.useFakeTimers();
    try {
      const starts: number[] = [];
      const fetch: typeof globalThis.fetch = async (url) => {
        if (String(url).endsWith("/token")) return response({ access_token: "test", expires_in: 86400 });
        starts.push(Date.now());
        if (starts.length === 1) return new Response(null, {
          status: 429, headers: { "Retry-After": "2", "X-RateLimit-Limit": "1" },
        });
        return response({ result: [] });
      };
      const client = new TossRestClient(new AuthSession(settings, { fetch }), { fetch });
      const start = Date.now();
      const pending = Promise.all([client.getPrices(["AAPL"]), client.getPrices(["MSFT"])]);
      await vi.advanceTimersByTimeAsync(3_000);
      await pending;
      expect(starts.map((time) => time - start)).toEqual([0, 2_000, 3_000]);
    } finally {
      vi.useRealTimers();
    }
  });
});
