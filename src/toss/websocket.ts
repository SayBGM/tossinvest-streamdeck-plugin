import WebSocket from "ws";
import type { Market, TradeTick } from "../types.js";
import { isPriceText, dateTime } from "./response-validation.js";
import { AuthSession } from "./auth-session.js";
import { safeMessageForError, TossError } from "./errors.js";

export type SocketState = "idle" | "connecting" | "connected" | "backoff" | "stopped";

interface ErrorFrame {
  type?: unknown;
  error?: { code?: unknown; message?: unknown };
}

export interface SocketOptions {
  readonly url?: string;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly now?: () => number;
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
  readonly random?: () => number;
  /** 연결 수립이 이 시간 안에 완료되지 않으면 새 연결을 시도한다. 기본 15초. */
  readonly handshakeTimeoutMs?: number;
  /** 공식 권장 PING 주기. 기본 60초. */
  readonly heartbeatIntervalMs?: number;
  /** 텍스트 PING 뒤 pong을 기다리는 시간. 기본 15초. */
  readonly heartbeatTimeoutMs?: number;
  readonly onTick: (tick: TradeTick) => void;
  readonly onState?: (state: SocketState, detail?: string) => void;
  readonly onSubscriptions?: () => void;
  readonly onRejected?: (target: string, reason: string) => void;
}

const WS_URL = "wss://openapi-ws.tossinvest.com/ws/v1";
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 15_000;
const STABLE_CONNECTION_MS = 60_000;

export class TossWebSocket {
  private readonly url: string;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly now: () => number;
  private readonly setTimeoutImpl: typeof setTimeout;
  private readonly clearTimeoutImpl: typeof clearTimeout;
  private readonly setIntervalImpl: typeof setInterval;
  private readonly clearIntervalImpl: typeof clearInterval;
  private readonly random: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly desired = new Map<string, Market>();
  private socket?: WebSocket;
  private state: SocketState = "idle";
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private declarationTimer?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private heartbeatDeadlineTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private acceptedAt?: number;
  private stopped = false;
  private declarationId = 0;
  private nextDeclareAt = 0;
  private pendingId?: string;
  private ackTimer?: ReturnType<typeof setTimeout>;
  private readonly confirmed = new Set<string>();
  private connectEpoch = 0;
  private connectInFlight?: { readonly epoch: number; readonly operation: Promise<void> };
  private activeToken?: string;
  private lastClientSendAt = 0;

  constructor(private readonly auth: AuthSession, private readonly options: SocketOptions) {
    this.url = options.url ?? WS_URL;
    this.WebSocketImpl = options.WebSocketImpl ?? WebSocket;
    this.now = options.now ?? Date.now;
    this.setTimeoutImpl = options.setTimeout ?? setTimeout;
    this.clearTimeoutImpl = options.clearTimeout ?? clearTimeout;
    this.setIntervalImpl = options.setInterval ?? setInterval;
    this.clearIntervalImpl = options.clearInterval ?? clearInterval;
    this.random = options.random ?? Math.random;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  }

  get currentState(): SocketState { return this.state; }

  setSymbols(entries: ReadonlyArray<readonly [string, Market]>): void {
    const next = new Map(entries.slice(0, 100));
    if (next.size > 0 && next.size === this.desired.size &&
        [...next].every(([symbol, market]) => this.desired.get(symbol) === market)) return;
    for (const [symbol, market] of this.desired) {
      if (next.get(symbol) !== market) this.confirmed.delete(symbol);
    }
    this.desired.clear();
    for (const [symbol, market] of next) this.desired.set(symbol, market);
    if (this.desired.size === 0) {
      // A token request may still be pending while there is no socket object
      // to close. Advance the epoch so its continuation cannot open one.
      this.connectEpoch += 1;
      this.cancelReconnect();
      this.stopSocket();
      this.setState("idle");
      return;
    }
    if (!this.socket && !this.reconnectTimer && !this.stopped) void this.connect();
    else if (this.state === "connected") this.scheduleDeclare();
  }

  notifyTokenIssued(accessToken: string): void {
    if (
      !this.stopped &&
      this.desired.size > 0 &&
      this.socket &&
      this.activeToken &&
      this.activeToken !== accessToken
    ) {
      void this.reconnect("token-rotated");
    }
  }

  isSubscribed(symbol: string): boolean {
    return this.state === "connected" && this.confirmed.has(symbol);
  }

  async reconnect(reason = "manual"): Promise<void> {
    if (this.stopped || this.desired.size === 0) return;
    this.connectEpoch += 1;
    this.cancelReconnect();
    this.stopSocket();
    this.reconnectAttempt = 0;
    this.setState("backoff", reason);
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.connectEpoch += 1;
    this.cancelReconnect();
    this.stopSocket();
    this.desired.clear();
    this.setState("stopped");
  }

  restart(): void {
    this.connectEpoch += 1;
    this.cancelReconnect();
    if (!this.stopped) {
      this.reconnectAttempt = 0;
      this.stopSocket();
    }
    this.stopped = false;
    this.reconnectAttempt = 0;
    if (this.desired.size > 0) void this.connect();
    else this.setState("idle");
  }

  private connect(): Promise<void> {
    const epoch = this.connectEpoch;
    if (this.connectInFlight?.epoch === epoch) {
      return this.connectInFlight.operation;
    }
    const operation = this.connectForEpoch(epoch);
    this.connectInFlight = { epoch, operation };
    void operation.then(
      () => {
        if (this.connectInFlight?.operation === operation) {
          this.connectInFlight = undefined;
        }
      },
      () => {
        if (this.connectInFlight?.operation === operation) {
          this.connectInFlight = undefined;
        }
      },
    );
    return operation;
  }

  private async connectForEpoch(epoch: number): Promise<void> {
    if (this.stopped || this.desired.size === 0 || this.socket || epoch !== this.connectEpoch) return;
    this.setState("connecting");
    let token: string;
    try {
      token = await this.auth.getToken();
    } catch (error) {
      if (epoch !== this.connectEpoch || this.stopped || this.desired.size === 0) return;
      this.setState("backoff", safeMessageForError(error));
      this.scheduleReconnect(error instanceof TossError && !error.retryable ? 30_000 : undefined);
      return;
    }

    if (this.stopped || this.desired.size === 0 || epoch !== this.connectEpoch) return;
    let socket: WebSocket;
    try {
      socket = new this.WebSocketImpl(this.url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (error) {
      if (epoch !== this.connectEpoch || this.stopped || this.desired.size === 0) return;
      this.setState("backoff", safeMessageForError(error));
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.activeToken = token;
    this.startHandshakeTimeout(socket);
    socket.once("open", () => {
      if (this.socket !== socket || this.stopped) return;
      this.stopHandshakeTimeout();
      this.setState("connected");
      this.startHeartbeat();
      this.declare();
    });
    socket.on("message", (raw) => {
      if (this.socket !== socket) return;
      this.handleMessage(raw.toString(), socket, token);
    });
    socket.once("unexpected-response", (_request, response) => {
      if (this.socket !== socket) return;
      const status = response.statusCode ?? 0;
      if (status === 401) this.auth.invalidate(token);
      const delay = status === 403
        ? 30_000
        : status === 401
          ? (this.reconnectAttempt > 0 ? 30_000 : 1_000)
          : undefined;
      this.reconnectFrom(socket, status === 403 ? "WTS 허용 IP를 확인해 주세요." : `websocket:${status}`, delay);
    });
    socket.on("error", (error) => {
      if (this.socket !== socket) return;
      this.reconnectFrom(socket, safeMessageForError(error));
    });
    socket.once("close", (code) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.clearSocketState();
      if (this.stopped || this.desired.size === 0) {
        this.setState(this.stopped ? "stopped" : "idle");
        return;
      }
      this.setState("backoff", `close:${code}`);
      this.scheduleReconnect();
    });
  }

  private declare(): void {
    const socket = this.socket;
    if (!socket || this.state !== "connected" || socket.readyState !== this.WebSocketImpl.OPEN) return;
    const kr = [...this.desired].filter(([, market]) => market === "KR").map(([symbol]) => symbol);
    const us = [...this.desired].filter(([, market]) => market === "US").map(([symbol]) => symbol);
    const id = `toss-${this.now()}-${++this.declarationId}`;
    const declaration: Array<Record<string, unknown>> = [{ id }];
    if (kr.length > 0) declaration.push({ type: "trade:kr", codes: kr });
    if (us.length > 0) declaration.push({ type: "trade:us", codes: us });
    this.nextDeclareAt = this.now() + 200; // 5 declarations/sec, including the first
    this.clearPendingAck();
    this.pendingId = id;
    this.ackTimer = this.setTimeoutImpl(() => {
      if (this.pendingId === id) this.reconnectFrom(socket, "subscription-timeout");
    }, 15_000);
    try {
      socket.send(JSON.stringify(declaration));
      this.lastClientSendAt = this.now();
    } catch {
      this.reconnectFrom(socket, "subscription-send-failed");
    }
  }

  private clearPendingAck(): void {
    if (this.ackTimer !== undefined) this.clearTimeoutImpl(this.ackTimer);
    this.ackTimer = undefined;
    this.pendingId = undefined;
  }

  private scheduleDeclare(): void {
    if (this.declarationTimer) this.clearTimeoutImpl(this.declarationTimer);
    this.declarationTimer = this.setTimeoutImpl(() => {
      this.declarationTimer = undefined;
      this.declare();
    }, Math.max(75, this.nextDeclareAt - this.now()));
  }

  private handleMessage(raw: string, socket: WebSocket, token: string): void {
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return; }
    if (typeof payload !== "object" || payload === null) return;
    const frame = payload as Record<string, unknown>;
    if (frame.type === "pong") {
      // 텍스트 PING의 공식 응답이다. 체결 틱은 거래가 없으면 오지 않으므로
      // 연결 생존 판단에 쓰지 않는다.
      this.stopHeartbeatDeadline();
      return;
    }
    if (frame.type === "subscriptions") {
      if (!this.pendingId || frame.id !== this.pendingId ||
          !Array.isArray(frame.subscribed) || !Array.isArray(frame.rejected)) return;
      this.clearPendingAck();
      this.acceptedAt ??= this.now();
      this.confirmed.clear();
      const subscribed = new Set<unknown>(frame.subscribed);
      for (const [symbol, market] of this.desired) {
        if (subscribed.has(`trade:${market.toLowerCase()}:${symbol}`)) this.confirmed.add(symbol);
      }
      for (const item of frame.rejected) {
        if (typeof item !== "object" || !item || typeof item.target !== "string") continue;
        const match = /^trade:(kr|us):(.+)$/.exec(item.target);
        const symbol = match?.[2];
        if (!symbol || this.desired.get(symbol)?.toLowerCase() !== match?.[1]) continue;
        this.confirmed.delete(symbol);
        this.desired.delete(symbol);
        this.options.onRejected?.(item.target, typeof item.code === "string" ? item.code : "rejected");
      }
      this.options.onSubscriptions?.();
      if (!this.desired.size && this.socket === socket) this.setSymbols([]);
      return;
    }
    if (frame.type === "error") {
      const code = (frame as ErrorFrame).error?.code;
      if (code === "auth-revoked") {
        this.auth.invalidate(token);
        this.reconnectFrom(socket, code);
      } else if (code === "server-shutdown") {
        this.reconnectFrom(socket, code, 1_000);
      } else if (frame.id === undefined || frame.id === this.pendingId) {
        // A failed declaration leaves previous subscriptions and PING intact.
        this.clearPendingAck();
        if (code === "rate-limit-exceeded" || code === "internal-error") {
          this.nextDeclareAt = this.now() + 1_000;
          this.scheduleDeclare();
        } else {
          this.reconnectFrom(socket, "subscription-error");
        }
      }
      return;
    }
    if (frame.type !== "message" || typeof frame.topic !== "string" ||
      typeof frame.data !== "object" || frame.data === null) return;
    const match = /^trade:(kr|us):(.+)$/.exec(frame.topic);
    if (!match) return;
    const data = frame.data as Record<string, unknown>;
    const timestamp = dateTime(data.timestamp);
    if (!isPriceText(data.price) || !timestamp || typeof data.currency !== "string") return;
    const symbol = match[2];
    if (!symbol || !this.confirmed.has(symbol) || this.desired.get(symbol)?.toLowerCase() !== match[1]) return;
    this.options.onTick({
      symbol,
      market: match[1] === "kr" ? "KR" : "US",
      price: data.price,
      timestamp,
      currency: data.currency,
    });
  }

  private scheduleReconnect(delayOverride?: number): void {
    if (this.stopped || this.desired.size === 0 || this.reconnectTimer) return;
    const exponential = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5));
    const jitter = Math.floor(exponential * 0.2 * this.random());
    const delay = delayOverride ?? exponential + jitter;
    this.reconnectAttempt += 1;
    this.reconnectTimer = this.setTimeoutImpl(() => {
      this.reconnectTimer = undefined;
      void this.connect();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = this.setIntervalImpl(() => {
      const socket = this.socket;
      if (!socket || socket.readyState !== this.WebSocketImpl.OPEN || this.state !== "connected") return;
      const maxIdleMs = Math.max(180_000, this.heartbeatIntervalMs * 3);
      if (this.lastClientSendAt > 0 && this.now() - this.lastClientSendAt >= maxIdleMs) {
        this.reconnectFrom(socket, "idle-expired", 1_000);
        return;
      }
      // 응답을 기다리는 PING이 있으면 다음 PING으로 deadline을 연장하지 않는다.
      if (this.heartbeatDeadlineTimer !== undefined) return;
      this.sendHeartbeat(socket);
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) this.clearIntervalImpl(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.stopHeartbeatDeadline();
  }

  private sendHeartbeat(socket: WebSocket): void {
    // 일부 구현은 send 중 동기적으로 message 이벤트를 낼 수 있다. 먼저 arm해야
    // 즉시 도착한 pong이 deadline을 확실히 해제한다.
    this.stopHeartbeatDeadline();
    this.heartbeatDeadlineTimer = this.setTimeoutImpl(() => {
      this.heartbeatDeadlineTimer = undefined;
      if (this.socket === socket) this.reconnectFrom(socket, "heartbeat-timeout");
    }, this.heartbeatTimeoutMs);
    try {
      socket.send("PING");
      this.lastClientSendAt = this.now();
    } catch {
      this.stopHeartbeatDeadline();
      this.reconnectFrom(socket, "heartbeat-send-failed");
      return;
    }
  }

  private stopHeartbeatDeadline(): void {
    if (this.heartbeatDeadlineTimer !== undefined) this.clearTimeoutImpl(this.heartbeatDeadlineTimer);
    this.heartbeatDeadlineTimer = undefined;
  }

  private startHandshakeTimeout(socket: WebSocket): void {
    this.stopHandshakeTimeout();
    this.handshakeTimer = this.setTimeoutImpl(() => {
      this.handshakeTimer = undefined;
      if (this.socket === socket && socket.readyState !== this.WebSocketImpl.OPEN) {
        this.reconnectFrom(socket, "handshake-timeout");
      }
    }, this.handshakeTimeoutMs);
  }

  private stopHandshakeTimeout(): void {
    if (this.handshakeTimer !== undefined) this.clearTimeoutImpl(this.handshakeTimer);
    this.handshakeTimer = undefined;
  }

  private reconnectFrom(socket: WebSocket, detail: string, delayOverride?: number): void {
    if (this.socket !== socket) return;
    // close 이벤트가 오지 않는 half-open 연결도 있으므로 먼저 소유권을 끊는다.
    this.connectEpoch += 1;
    this.stopSocket(true);
    if (this.stopped || this.desired.size === 0) {
      this.setState(this.stopped ? "stopped" : "idle", detail);
      return;
    }
    this.setState("backoff", detail);
    this.scheduleReconnect(delayOverride);
  }

  private stopSocket(terminate = false): void {
    const socket = this.socket;
    this.socket = undefined;
    this.clearSocketState();
    if (!socket) return;
    // Keep the error listener registered while a CONNECTING socket is closed.
    // ws can emit its connection error on a later tick; removing every
    // listener here turns that ordinary shutdown into an uncaught exception.
    try {
      if (terminate) socket.terminate();
      else socket.close();
    } catch { /* ignored */ }
  }

  private clearSocketState(): void {
    // Only a connection that lasted ends the backoff. Two programs sharing one
    // API key would otherwise revoke each other's token every second.
    if (this.acceptedAt !== undefined && this.now() - this.acceptedAt >= STABLE_CONNECTION_MS) {
      this.reconnectAttempt = 0;
    }
    this.acceptedAt = undefined;
    this.activeToken = undefined;
    this.lastClientSendAt = 0;
    this.stopHeartbeat();
    this.stopHandshakeTimeout();
    this.clearPendingAck();
    this.confirmed.clear();
    this.nextDeclareAt = 0;
    if (this.declarationTimer !== undefined) this.clearTimeoutImpl(this.declarationTimer);
    this.declarationTimer = undefined;
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== undefined) this.clearTimeoutImpl(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private setState(state: SocketState, detail?: string): void {
    this.state = state;
    this.options.onState?.(state, detail);
  }
}
