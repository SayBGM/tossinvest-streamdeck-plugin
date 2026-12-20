import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createRuntime } from "../runtime.js";
import { AuthSession } from "./auth-session.js";
import { TossWebSocket } from "./websocket.js";

class FakeSocket extends EventEmitter {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static readonly CLOSED = 3;
  static latest?: FakeSocket;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly terminate = vi.fn(() => {
    this.readyState = FakeSocket.CLOSED;
    this.emit("close", 1006, Buffer.from("terminated"));
  });

  constructor(readonly url: string, readonly options: unknown) {
    super();
    FakeSocket.latest = this;
    FakeSocket.instances.push(this);
  }

  send(value: string): void { this.sent.push(value); }
  frame(payload: unknown): void { this.emit("message", Buffer.from(JSON.stringify(payload))); }
  get requestId(): string {
    return JSON.parse(this.sent.filter((value) => value.startsWith("[")).at(-1)!)[0].id;
  }
  acknowledge(subscribed: string[], rejected: unknown[] = []): void {
    this.frame({ type: "subscriptions", id: this.requestId, subscribed, rejected });
  }
  close(): void { this.readyState = FakeSocket.CLOSED; this.emit("close", 1000, Buffer.from("closed")); }
}

describe("Toss WebSocket", () => {
  it("shares an in-flight authentication connection and drops a stale continuation", async () => {
    FakeSocket.instances = [];
    let resolveTokenResponse: ((response: Response) => void) | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () => new Promise<Response>((resolve) => { resolveTokenResponse = resolve; }),
    );
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    socket.setSymbols([["005930", "KR"], ["AAPL", "US"]]);
    expect(fetch).toHaveBeenCalledTimes(1);

    resolveTokenResponse?.(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));

    socket.setSymbols([]);
    expect(() => FakeSocket.instances[0]?.emit("error", new Error("late close error"))).not.toThrow();
    socket.stop();
  });

  it("does not open a socket after stop while authentication is pending", async () => {
    FakeSocket.instances = [];
    let resolveTokenResponse: ((response: Response) => void) | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () => new Promise<Response>((resolve) => { resolveTokenResponse = resolve; }),
    );
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    socket.stop();
    resolveTokenResponse?.(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeSocket.instances).toHaveLength(0);
  });

  it("declares full-replace subscriptions, sends PING, and dispatches ticks", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const ticks: string[] = [];
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval,
      onTick: (tick) => ticks.push(`${tick.market}:${tick.symbol}:${tick.price}`),
    });
    socket.setSymbols([["005930", "KR"], ["AAPL", "US"]]);
    await vi.advanceTimersByTimeAsync(0);
    const fake = FakeSocket.latest;
    expect(fake).toBeDefined();
    fake!.readyState = FakeSocket.OPEN;
    fake!.emit("open");
    const declaration = JSON.parse(fake!.sent.find((value) => value.startsWith("[")) ?? "[]");
    expect(declaration).toEqual(expect.arrayContaining([
      { type: "trade:kr", codes: ["005930"] },
      { type: "trade:us", codes: ["AAPL"] },
    ]));
    fake!.acknowledge(["trade:kr:005930", "trade:us:AAPL"]);
    fake!.emit("message", Buffer.from(JSON.stringify({ type: "message", topic: "trade:us:AAPL", data: { price: "185.70", timestamp: "2026-09-03T22:00:00+09:00", currency: "USD" } })));
    expect(ticks).toEqual(["US:AAPL:185.70"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fake!.sent).toContain("PING");
    socket.stop();
    vi.useRealTimers();
  });

  it("abandons a socket whose handshake never opens and retries it", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const states: string[] = [];
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      handshakeTimeoutMs: 100, onTick: () => undefined,
      onState: (state, detail) => states.push(`${state}:${detail ?? ""}`),
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    await vi.advanceTimersByTimeAsync(100);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(socket.currentState).toBe("backoff");
    expect(states).toContain("backoff:handshake-timeout");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    socket.stop();
    vi.useRealTimers();
  });

  it("keeps a quiet subscription connected across repeated pong replies, then ignores a stale socket pong", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      heartbeatIntervalMs: 60, heartbeatTimeoutMs: 20, onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    first.acknowledge(["trade:kr:005930"]);
    for (let round = 0; round < 3; round += 1) {
      await vi.advanceTimersToNextTimerAsync();
      expect(first.sent).toContain("PING");
      // 체결 메시지 없이 pong만 와도 정상 연결을 유지한다.
      first.emit("message", Buffer.from(JSON.stringify({ type: "pong" })));
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.currentState).toBe("connected");
    }

    await vi.advanceTimersToNextTimerAsync();
    await vi.advanceTimersByTimeAsync(20);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(socket.currentState).toBe("backoff");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.latest!;
    second.readyState = FakeSocket.OPEN;
    second.emit("open");
    second.acknowledge(["trade:kr:005930"]);
    await vi.advanceTimersToNextTimerAsync();
    // 해제된 이전 socket의 pong이 새 socket의 deadline을 취소하면 안 된다.
    first.emit("message", Buffer.from(JSON.stringify({ type: "pong" })));
    await vi.advanceTimersByTimeAsync(20);
    expect(second.terminate).toHaveBeenCalledTimes(1);
    socket.stop();
    vi.useRealTimers();
  });

  it("does not extend an unanswered heartbeat deadline when the interval is shorter", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })));
    const auth = new AuthSession({ schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 }, { fetch });
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      heartbeatIntervalMs: 10, heartbeatTimeoutMs: 25, onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    first.acknowledge(["trade:kr:005930"]);
    await vi.advanceTimersByTimeAsync(34);
    expect(first.sent.filter((value) => value === "PING")).toHaveLength(1);
    expect(first.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    socket.stop();
    vi.useRealTimers();
  });

  it("invalidates auth and reconnects with a fresh token after auth-revoked", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    let tokenSeq = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
      new Response(JSON.stringify({ access_token: `token-${++tokenSeq}`, expires_in: 86400 })),
    );
    const auth = new AuthSession(
      { schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 },
      { fetch },
    );
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    first.emit("message", Buffer.from(JSON.stringify({
      type: "error",
      error: { code: "auth-revoked", message: "token revoked" },
    })));
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(socket.currentState).toBe("backoff");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((FakeSocket.latest!.options as { headers: { Authorization: string } }).headers.Authorization).toBe("Bearer token-2");
    socket.stop();
    vi.useRealTimers();
  });

  it("keeps state connected and re-declares after rate-limit-exceeded", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })),
    );
    const auth = new AuthSession(
      { schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 },
      { fetch },
    );
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    const declarationsBefore = first.sent.filter((value) => value.startsWith("[")).length;
    expect(declarationsBefore).toBe(1);

    first.emit("message", Buffer.from(JSON.stringify({
      type: "error",
      error: { code: "rate-limit-exceeded", message: "too fast" },
    })));
    expect(socket.currentState).toBe("connected");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(first.sent.filter((value) => value.startsWith("[")).length).toBe(2);
    socket.stop();
    vi.useRealTimers();
  });

  it("reconnects when notifyTokenIssued reports a rotated token and skips duplicate declarations", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ access_token: "token-1", expires_in: 86400 })),
    );
    const auth = new AuthSession(
      { schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 },
      { fetch },
    );
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      onTick: () => undefined,
    });

    socket.setSymbols([["005930", "KR"], ["AAPL", "US"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    expect(first.sent.filter((value) => value.startsWith("[")).length).toBe(1);

    socket.setSymbols([["005930", "KR"], ["AAPL", "US"]]);
    await vi.advanceTimersByTimeAsync(200);
    expect(first.sent.filter((value) => value.startsWith("[")).length).toBe(1);

    socket.notifyTokenIssued("token-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(2);
    socket.stop();
    vi.useRealTimers();
  });

  it("reconnects immediately when heartbeat detects a post-sleep idle gap over 180s", async () => {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    let currentNow = 1_000_000;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
      new Response(JSON.stringify({ access_token: "token", expires_in: 86400 })),
    );
    const auth = new AuthSession(
      { schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5 },
      { fetch },
    );
    const states: string[] = [];
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      now: () => currentNow,
      setTimeout, clearTimeout, setInterval, clearInterval, random: () => 0,
      heartbeatIntervalMs: 60_000,
      onTick: () => undefined,
      onState: (state, detail) => states.push(`${state}:${detail ?? ""}`),
    });

    socket.setSymbols([["005930", "KR"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    first.acknowledge(["trade:kr:005930"]);

    currentNow += 200_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(states).toContain("backoff:idle-expired");
    socket.stop();
    vi.useRealTimers();
  });
});

describe("Toss subscription recovery", () => {
  async function openSocket() {
    FakeSocket.instances = [];
    let issues = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ access_token: `test-${++issues}`, expires_in: 86400 }));
    const auth = new AuthSession({
      schemaVersion: 1, clientId: "client", clientSecret: "secret", renderMode: "realtime", signalDurationSec: 5,
    }, { fetch });
    const onTick = vi.fn();
    const onRejected = vi.fn();
    const onState = vi.fn();
    const socket = new TossWebSocket(auth, {
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      random: () => 0, onTick, onRejected, onState,
    });
    socket.setSymbols([["AAPL", "US"]]);
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    return { socket, first, fetch, onTick, onRejected, onState };
  }

  it("coalesces changes, ignores obsolete acks and isolates rejected symbols", async () => {
    vi.useFakeTimers();
    try {
      const { socket, first, onTick, onRejected } = await openSocket();
      const oldId = first.requestId;
      expect(socket.isSubscribed("AAPL")).toBe(false);
      socket.setSymbols([["AAPL", "US"], ["0101N0", "KR"]]);
      await vi.advanceTimersByTimeAsync(199);
      expect(first.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.sent).toHaveLength(2);
      first.frame({ type: "subscriptions", id: oldId, subscribed: [], rejected: [
        { target: "trade:us:AAPL", code: "stock-not-found" },
      ] });
      expect(onRejected).not.toHaveBeenCalled();
      first.acknowledge(["trade:us:AAPL"], [
        { target: "trade:kr:0101N0", code: "symbol-market-mismatch", message: "test" },
      ]);
      expect(onRejected).toHaveBeenCalledWith("trade:kr:0101N0", "symbol-market-mismatch");
      expect(socket.isSubscribed("AAPL")).toBe(true);
      expect(socket.isSubscribed("0101N0")).toBe(false);
      const data = { price: "243.26", volume: "8", timestamp: "2026-06-18T23:30:00.000+09:00", currency: "USD" };
      first.frame({ type: "message", topic: "trade:kr:0101N0", data });
      first.frame({ type: "message", topic: "trade:us:AAPL", data: { ...data, timestamp: "2026-06-18" } });
      first.frame({ type: "message", topic: "trade:us:AAPL", data });
      expect(onTick).toHaveBeenCalledTimes(1);
      socket.setSymbols([["AAPL", "US"]]);
      await vi.advanceTimersByTimeAsync(500);
      expect(first.sent).toHaveLength(2);
      socket.stop();
    } finally { vi.useRealTimers(); }
  });

  it("retains accepted topics and retries the latest full set after a one-second pause", async () => {
    vi.useFakeTimers();
    try {
      const { socket, first } = await openSocket();
      first.acknowledge(["trade:us:AAPL"]);
      socket.setSymbols([["AAPL", "US"], ["MSFT", "US"]]);
      await vi.advanceTimersByTimeAsync(200);
      first.frame({ type: "error", id: first.requestId, error: { code: "rate-limit-exceeded" } });
      socket.setSymbols([["AAPL", "US"], ["005930", "KR"]]);
      await vi.advanceTimersByTimeAsync(999);
      expect(first.sent).toHaveLength(2);
      expect(socket.isSubscribed("AAPL")).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.sent).toHaveLength(3);
      expect(first.sent[2]).toContain("005930");
      expect(first.sent[2]).not.toContain("MSFT");
      first.acknowledge(["trade:us:AAPL", "trade:kr:005930"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.sent).toContain("PING");
      expect(socket.isSubscribed("005930")).toBe(true);
      socket.stop();
    } finally { vi.useRealTimers(); }
  });

  it("replaces a revoked token once and never forwards the server's raw message", async () => {
    vi.useFakeTimers();
    try {
      const { socket, first, fetch, onState } = await openSocket();
      first.acknowledge(["trade:us:AAPL"]);
      first.frame({ type: "error", error: { code: "auth-revoked", message: "untrusted details" } });
      expect(JSON.stringify(onState.mock.calls)).not.toContain("untrusted details");
      expect(socket.isSubscribed("AAPL")).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(FakeSocket.latest!.options).toMatchObject({ headers: { Authorization: "Bearer test-2" } });
      socket.stop();
    } finally { vi.useRealTimers(); }
  });

  it("slows down when accepted connections keep dropping and recovers after a stable one", async () => {
    vi.useFakeTimers();
    try {
      const { socket, first } = await openSocket();
      const dropAndMeasure = async (current: FakeSocket) => {
        const count = FakeSocket.instances.length;
        current.frame({ type: "error", error: { code: "auth-revoked" } });
        const start = Date.now();
        while (FakeSocket.instances.length === count) await vi.advanceTimersByTimeAsync(100);
        const next = FakeSocket.latest!;
        next.readyState = FakeSocket.OPEN;
        next.emit("open");
        next.acknowledge(["trade:us:AAPL"]);
        return { next, waited: Date.now() - start };
      };
      first.acknowledge(["trade:us:AAPL"]);
      const waits: number[] = [];
      let current = first;
      for (let drop = 0; drop < 4; drop += 1) {
        const { next, waited } = await dropAndMeasure(current);
        waits.push(waited);
        current = next;
      }
      expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
      await vi.advanceTimersByTimeAsync(59_000);
      current.frame({ type: "pong" });
      await vi.advanceTimersByTimeAsync(2_000);
      current.frame({ type: "pong" });
      expect((await dropAndMeasure(current)).waited).toBe(1_000);
      socket.stop();
    } finally { vi.useRealTimers(); }
  });

  it("reconnects when a declaration goes unanswered and cancels timers on stop", async () => {
    vi.useFakeTimers();
    try {
      const { socket, first } = await openSocket();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(first.terminate).toHaveBeenCalledTimes(1);
      expect(socket.currentState).toBe("backoff");
      socket.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeSocket.instances).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});

it("reconnects on proactive renewal and carries only accepted topics into the new socket", async () => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  let issues = 0;
  const runtime = createRuntime({
    settings: { clientId: "client", clientSecret: "secret" },
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetch: async (url) => {
      if (!String(url).endsWith("/oauth2/token")) throw new Error("Unexpected REST request");
      return Response.json({ access_token: `mock-${++issues}`, expires_in: 3600 });
    },
  });
  vi.spyOn(runtime.rest, "getStocks").mockImplementation(async (symbols) =>
    symbols.map((symbol) => ({ symbol, name: symbol, market: "NASDAQ", currency: "USD" })));
  vi.spyOn(runtime.rest, "getCandles").mockResolvedValue([]);
  vi.spyOn(runtime.rest, "getPrices").mockImplementation(async (symbols) =>
    symbols.map((symbol) => ({ symbol, timestamp: null, lastPrice: "100", currency: "USD" })));
  try {
    const appeared = Promise.all(["AAPL", "MSFT"].map((symbol) =>
      runtime.appear({ id: symbol, setImage: async () => undefined }, { symbol, market: "US" })));
    await vi.advanceTimersByTimeAsync(200);
    await appeared;
    const first = FakeSocket.latest!;
    first.readyState = FakeSocket.OPEN;
    first.emit("open");
    expect(runtime.quoteStatus("AAPL")?.live).toBe(false);
    first.acknowledge(["trade:us:AAPL"], [{ target: "trade:us:MSFT", code: "stock-not-found" }]);
    expect(runtime.quoteStatus("AAPL")?.live).toBe(true);
    expect(runtime.quoteStatus("MSFT")).toMatchObject({ live: false, status: "stale" });

    vi.setSystemTime(Date.now() + 55 * 60_000);
    await runtime.auth.getToken();
    await vi.advanceTimersByTimeAsync(0);
    expect(issues).toBe(2);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.latest!;
    expect(second.options).toMatchObject({ headers: { Authorization: "Bearer mock-2" } });
    second.readyState = FakeSocket.OPEN;
    second.emit("open");
    expect(second.sent[0]).toContain("AAPL");
    expect(second.sent[0]).not.toContain("MSFT");
    second.acknowledge(["trade:us:AAPL"]);
    expect(runtime.quoteStatus("AAPL")?.live).toBe(true);
  } finally {
    await runtime.destroy();
    vi.useRealTimers();
  }
});
