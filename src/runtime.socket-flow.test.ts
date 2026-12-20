import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { createRuntime, type QuoteRuntime } from "./runtime.js";
import { AuthSession } from "./toss/auth-session.js";
import type { GlobalSettingsV1 } from "./types.js";

const settings: GlobalSettingsV1 = {
  schemaVersion: 1, clientId: "c", clientSecret: "s", renderMode: "realtime", signalDurationSec: 5,
};

/**
 * Local stand-in for the official servers with the rule that matters here:
 * one valid token per client, and issuing a new one drops every connection
 * that was opened with the previous token.
 */
class MockToss {
  readonly connections: string[] = [];
  readonly declarations: string[][] = [];
  issued = 0;
  private readonly http: Server = createServer();
  private readonly sockets = new WebSocketServer({ noServer: true });
  private readonly startedAt = Date.now();

  async listen(): Promise<string> {
    this.http.on("upgrade", (request, socket, head) => {
      if (request.headers.authorization !== `Bearer ${this.token}`) {
        this.connections.push("401");
        socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return;
      }
      this.sockets.handleUpgrade(request, socket, head, (client) => this.accept(client));
    });
    await new Promise<void>((resolve) => { this.http.listen(0, "127.0.0.1", resolve); });
    return `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  close(): void {
    for (const client of this.sockets.clients) client.terminate();
    this.http.close();
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === "/oauth2/token") {
      this.issued += 1;
      for (const client of this.sockets.clients) {
        client.send(JSON.stringify({ type: "error", error: { code: "auth-revoked", message: "revoked" } }));
        client.close();
      }
      return this.json({ access_token: this.token, expires_in: 86_400 });
    }
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${this.token}`) {
      return this.json({ error: { code: "token-revoked" } }, 401);
    }
    const currency = "KRW";
    if (pathname.endsWith("/stocks")) {
      return this.json({ result: [{ symbol: "005930", name: "삼성전자", market: "KOSPI", currency }] });
    }
    if (pathname.endsWith("/prices")) {
      return this.json({ result: [{ symbol: "005930", timestamp: this.at(0), lastPrice: "177800", currency }] });
    }
    if (pathname.endsWith("/price-limits")) {
      return this.json({ result: { timestamp: this.at(0), upperLimitPrice: "234000", lowerLimitPrice: "126000", currency } });
    }
    return this.json({ result: { candles: [], nextBefore: null } });
  };

  private get token(): string { return `token-${this.issued}`; }

  private at(seconds: number): string {
    return new Date(this.startedAt + seconds * 1_000).toISOString();
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status });
  }

  private accept(client: WebSocket): void {
    this.connections.push(this.token);
    client.on("message", (raw) => {
      const declaration = JSON.parse(raw.toString()) as Array<{ id?: string; codes?: string[] }>;
      const codes = declaration.flatMap((entry) => entry.codes ?? []);
      this.declarations.push(codes);
      client.send(JSON.stringify({ type: "subscriptions", id: declaration[0]?.id, subscribed: codes.map((code) => `trade:kr:${code}`), rejected: [] }));
      // Each connection trades 1,800 won (1% of the 180,000 base) higher.
      const price = String(180_000 + 1_800 * this.connections.filter((entry) => entry !== "401").length);
      client.send(JSON.stringify({
        type: "message", topic: "trade:kr:005930",
        data: { price, volume: "1", timestamp: this.at(this.connections.length), currency: "KRW" },
      }));
    });
  }
}

describe("quote flow over real sockets", () => {
  let server: MockToss;
  let runtime: QuoteRuntime;
  let image = "";

  beforeEach(async () => {
    server = new MockToss();
    runtime = createRuntime({ settings, fetch: server.fetch, socketUrl: await server.listen() });
    await runtime.appear(
      { id: "key", setImage: async (next) => { image = decodeURIComponent(next); } },
      { symbol: "005930", name: "삼성전자", market: "KR", currency: "KRW" },
    );
    await shows("181,800", "1.00%");
  });

  afterEach(async () => {
    await runtime.destroy();
    server.close();
  });

  const shows = (...texts: string[]) => vi.waitFor(
    () => { for (const text of texts) expect(image).toContain(text); },
    { timeout: 5_000, interval: 20 },
  );

  it("subscribes once and keeps the stream when the same credentials are saved again", async () => {
    expect(server.declarations).toEqual([["005930"]]);
    const token = await new AuthSession(settings, { fetch: server.fetch }).test();
    await runtime.updateGlobalSettings(settings, { token });
    await shows("183,600", "2.00%");
    expect(server.connections).toEqual(["token-1", "token-2"]);
    expect(server.issued).toBe(2);
  });

  it("recovers without a rejected handshake when another program replaces the token", async () => {
    await new AuthSession(settings, { fetch: server.fetch }).test();
    await shows("183,600", "2.00%");
    expect(server.connections).toEqual(["token-1", "token-3"]);
    expect(runtime.socket.currentState).toBe("connected");
  });
});
