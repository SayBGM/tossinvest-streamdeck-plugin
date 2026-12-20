import type { Action } from "@elgato/streamdeck";
import type {
  GlobalSettingsV1,
  Market,
  PriceLimit,
  PriceQuote,
  QuoteActionSettingsV1,
  QuoteView,
  Signal,
  StockInfo,
  TradeTick,
} from "./types.js";
import {
  migrateActionSettings,
  migrateGlobalSettings,
  normalizeSymbol,
} from "./settings.js";
import { renderQuoteCard, svgToDataUri } from "./renderer/card.js";
import { RenderScheduler } from "./renderer/scheduler.js";
import { AuthSession, type TokenSnapshot } from "./toss/auth-session.js";
import { isActionableError, TossError, safeMessageForError } from "./toss/errors.js";
import { TossRestClient } from "./toss/rest-client.js";
import { TossWebSocket } from "./toss/websocket.js";
import { isPriceText } from "./toss/response-validation.js";
import { safeSerialize } from "./core/safe-log.js";
import { detectSignal, type SignalInput } from "./signals/detector.js";
import { signalSessionKey } from "./signals/indicators.js";
import {
  acceptsPriceUpdate,
  applyDailyHistory,
  applyKrBasePrice,
  limitsFitSession,
  beginQuoteSession,
  createQuoteState,
  clearQuoteSession,
  isQuoteSessionContextCurrent,
  mergeLatestPrice,
  numberOrUndefined,
  sessionDateFor,
  type QuoteState,
} from "./runtime/quote-state.js";
import { chunkSymbols, RefreshCoordinator } from "./runtime/refresh-coordinator.js";
import { MarketHours } from "./runtime/market-hours.js";
import { planSubscriptions } from "./runtime/subscription-plan.js";

export interface ActionPort {
  readonly id: string;
  setImage(image: string): Promise<void>;
  setSettings?(settings: QuoteActionSettingsV1): Promise<void>;
  showAlert?(): Promise<void>;
}

interface Binding {
  readonly action: ActionPort;
  readonly generation: number;
  settings: QuoteActionSettingsV1;
}

export interface PiSender {
  (actionId: string, message: unknown): Promise<void>;
}

const HISTORY_TTL_MS = 5 * 60_000;
const REJECTION_RETRY_MS = 60 * 60_000;
const LIVE_REFRESH_MS = 60_000;
const FALLBACK_REFRESH_MS = 10_000;
const CLOSED_REFRESH_MS = 10 * 60_000;
const ACTION_UUID = "com.saybgm.tossinvest.quote";
const SUBSCRIPTION_LIMIT_MESSAGE =
  "실시간 구독 한도 100종목 초과 · 시세를 주기적으로 조회합니다. 다른 종목 키를 제거하면 자동 복구됩니다.";
const CURRENCY_MISMATCH_MESSAGE = "시세 통화 정보가 종목 정보와 일치하지 않습니다.";

export class QuoteRuntime {
  readonly auth: AuthSession;
  readonly rest: TossRestClient;
  readonly socket: TossWebSocket;
  readonly scheduler = new RenderScheduler();
  private globalSettings: GlobalSettingsV1 = migrateGlobalSettings({});
  private readonly bindings = new Map<string, Binding>();
  private readonly quotes = new Map<string, QuoteState>();
  private readonly piSender?: PiSender;
  private readonly openUrlImpl?: (url: string) => Promise<void>;
  private readonly log?: (event: Record<string, unknown>) => void;
  private readonly loggedFailures = new Map<string, string>();
  private periodicDelay = 0;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private destroyed = false;
  private readonly refreshes = new RefreshCoordinator();
  private readonly hours: MarketHours;
  private refreshEpoch = 0;
  private readonly quoteStatusPushes = new Map<string, string>();

  constructor(
    options: {
      readonly piSender?: PiSender;
      readonly settings?: unknown;
      readonly fetch?: typeof globalThis.fetch;
      readonly socketUrl?: string;
      readonly WebSocketImpl?: ConstructorParameters<
        typeof TossWebSocket
      >[1]["WebSocketImpl"];
      readonly openUrl?: (url: string) => Promise<void>;
      /** Receives failure codes and request ids, never credentials or response bodies. */
      readonly log?: (event: Record<string, unknown>) => void;
    } = {},
  ) {
    this.globalSettings = migrateGlobalSettings(options.settings);
    this.auth = new AuthSession(this.globalSettings, {
      fetch: options.fetch,
      onTokenIssued: (token) => this.socket?.notifyTokenIssued(token),
    });
    this.rest = new TossRestClient(this.auth, { fetch: options.fetch });
    this.hours = new MarketHours((market) => this.rest.getMarketCalendar(market), () => {
      this.schedulePeriodicRefresh();
      void this.renderAll();
    });
    this.piSender = options.piSender;
    this.openUrlImpl = options.openUrl;
    this.log = options.log;
    this.socket = new TossWebSocket(this.auth, {
      url: options.socketUrl,
      WebSocketImpl: options.WebSocketImpl,
      onTick: (tick) => this.handleTick(tick),
      onState: (state, detail) => {
        if (state === "idle" || state === "connected" || state === "backoff") {
          this.schedulePeriodicRefresh();
          void this.renderAll();
          if (state === "connected" && this.hasRecoverableStaleQuote()) {
            void this.refreshAll();
          }
        }
        if (state === "backoff") this.logFailure("websocket_disconnected", detail ?? "unknown");
        void this.sendPush({ type: "connection", state, detail });
      },
      onSubscriptions: () => {
        this.loggedFailures.delete("websocket_disconnected");
        // Remove rejected symbols and let overflow keys use the freed slots.
        this.reconcileSubscriptions();
        void this.renderAll();
      },
      onRejected: (target, reason) => {
        const match = /^trade:(?:kr|us):(.+)$/.exec(target);
        if (!match) return;
        const symbol = match[1];
        if (!symbol) return;
        const quote = this.quotes.get(symbol);
        if (quote) {
          quote.subscriptionRejected = true;
          quote.subscriptionRejectedAt = Date.now();
          if (quote.lastPrice) {
            quote.status = "stale";
            quote.message = "실시간 구독을 할 수 없어 REST 시세를 표시합니다.";
          } else {
            quote.status = "invalid-symbol";
            quote.message = reason === "stock-not-found"
              ? "종목을 찾을 수 없습니다."
              : "구독할 수 없는 종목입니다.";
          }
        }
      },
    });
    this.schedulePeriodicRefresh();
  }

  get settings(): GlobalSettingsV1 {
    return this.globalSettings;
  }
  get actionUuid(): string {
    return ACTION_UUID;
  }

  async updateGlobalSettings(
    raw: unknown,
    options: {
      readonly deferRefresh?: boolean;
      readonly token?: TokenSnapshot;
    } = {},
  ): Promise<void> {
    const next = migrateGlobalSettings(raw);
    const previousMode = this.globalSettings.renderMode;
    const changed = this.auth.updateSettings(next, options.token);
    this.globalSettings = next;
    if (previousMode !== next.renderMode) {
      const interval = next.renderMode === "economy" ? 1_000 : 100;
      for (const binding of this.bindings.values()) {
        this.scheduler.updateInterval(
          binding.action.id,
          binding.generation,
          interval,
        );
      }
      await this.renderAll();
    }
    if (changed) {
      this.refreshEpoch += 1;
      // Adopting a token already notifies the connected socket. A pending
      // backoff or a settings change without a token needs an explicit restart.
      if (!options.token || this.socket.currentState === "backoff") this.socket.restart();
      for (const quote of this.quotes.values()) {
        quote.status = "connecting";
        quote.message = undefined;
        quote.subscriptionRejected = false;
      }
      if (options.deferRefresh) {
        void this.refreshAll().catch(() => {
          // refreshAll normally converts failures to safe quote states. Keep a
          // defensive boundary because credential-save acknowledgement must
          // not become an unhandled rejection.
        });
      } else {
        await this.refreshAll();
      }
    }
    await this.sendPush({
      type: "global-settings",
      settings: this.publicGlobalSettings(),
    });
  }

  async appear(action: ActionPort, rawSettings: unknown): Promise<void> {
    const settings = migrateActionSettings(rawSettings);
    const interval = this.globalSettings.renderMode === "economy" ? 1_000 : 100;
    const generation = this.scheduler.activate(action.id, interval);
    this.bindings.set(action.id, { action, generation, settings });
    this.ensureQuote(settings.symbol);
    await this.renderAction(action.id);
    await this.refreshAll();
  }

  async settingsChanged(
    action: ActionPort,
    rawSettings: unknown,
  ): Promise<void> {
    const previous = this.bindings.get(action.id);
    if (previous) this.scheduler.remove(action.id, previous.generation);
    const settings = migrateActionSettings(rawSettings);
    const interval = this.globalSettings.renderMode === "economy" ? 1_000 : 100;
    const generation = this.scheduler.activate(action.id, interval);
    this.bindings.set(action.id, { action, generation, settings });
    const quote = this.ensureQuote(settings.symbol);
    await this.renderAction(action.id);
    const requiresRefresh = !previous ||
      previous.settings.symbol !== settings.symbol ||
      previous.settings.market !== settings.market ||
      !quote?.info;
    if (requiresRefresh) await this.refreshAll();
    else this.reconcileSubscriptions();
  }

  disappear(actionId: string): void {
    const binding = this.bindings.get(actionId);
    if (!binding) return;
    this.scheduler.remove(actionId, binding.generation);
    this.bindings.delete(actionId);
    this.quoteStatusPushes.delete(actionId);
    this.reconcileSubscriptions();
  }

  async keyDown(action: ActionPort): Promise<void> {
    const binding = this.bindings.get(action.id);
    if (!binding) return;
    const activeQuote = this.quotes.get(binding.settings.symbol);
    if (activeQuote?.activeSignal) {
      this.clearSignal(activeQuote);
      return;
    }
    if (
      binding.settings.keyBehavior === "open" &&
      binding.settings.symbol &&
      binding.settings.market
    ) {
      const url =
        binding.settings.market === "KR"
          ? `https://www.tossinvest.com/stocks/A${binding.settings.symbol}/order`
          : `https://www.tossinvest.com/stocks/${binding.settings.symbol}/order`;
      try {
        await this.openUrl(url);
      } catch (error) {
        await this.showActionAlert(action);
        throw error;
      }
    } else if (binding.settings.keyBehavior === "toggle-view") {
      const current = binding.settings.viewMode || "chart";
      const nextSettings: QuoteActionSettingsV1 = {
        ...binding.settings,
        viewMode: current === "chart" ? "detail" : "chart",
      };
      binding.settings = nextSettings;
      try {
        await action.setSettings?.(nextSettings);
      } catch {
        /* ignore host persistence failure */
      }
      await this.renderAction(action.id, true);
      await this.sendPush({
        type: "settings-updated",
        actionId: action.id,
        settings: nextSettings,
      });
    } else if (binding.settings.keyBehavior === "refresh") {
      const quote = this.quotes.get(binding.settings.symbol);
      this.auth.retryNow();
      if (quote) {
        quote.refreshing = true;
        await this.renderAction(action.id, true);
      }
      try {
        const refreshed = await this.refreshSymbol(binding.settings.symbol, true);
        if (!refreshed) await this.showActionAlert(action);
      } finally {
        if (quote) {
          quote.refreshing = false;
          await this.renderAction(action.id, true);
        }
      }
    }
  }

  async resolveSymbol(raw: unknown): Promise<QuoteActionSettingsV1> {
    const symbol = normalizeSymbol(raw);
    if (!symbol) throw new TossError("INVALID_SYMBOL", "Invalid symbol", false);
    const info = await this.rest.resolveSymbol(symbol);
    const market = this.rest.marketFor(info);
    return {
      schemaVersion: 1,
      symbol: info.symbol.toUpperCase(),
      name: info.name,
      market,
      currency: info.currency,
      keyBehavior: "refresh",
      colorTheme: "kr",
      showChart: true,
      viewMode: "chart",
      showCurrencySymbol: true,
    };
  }

  preview(rawSettings: unknown): string {
    const settings = migrateActionSettings(rawSettings);
    const view = this.viewFor(settings);
    if (view.status !== "ready" && settings.symbol) {
      const sampleView: QuoteView = {
        ...view,
        status: "ready",
        name: view.name || settings.name || settings.symbol,
        lastPrice:
          view.lastPrice ?? (settings.currency === "USD" ? "180.50" : "72000"),
        referencePrice:
          view.referencePrice ??
          (settings.currency === "USD" ? "175.00" : "70500"),
        highPrice:
          view.highPrice ?? (settings.currency === "USD" ? "182.50" : "73500"),
        lowPrice:
          view.lowPrice ?? (settings.currency === "USD" ? "174.00" : "70000"),
        sparkline:
          view.sparkline ??
          (settings.currency === "USD"
            ? [172, 174, 173, 176, 178, 180.5]
            : [69000, 70000, 69500, 70500, 71000, 72000]),
      };
      return svgToDataUri(renderQuoteCard(sampleView));
    }
    return svgToDataUri(renderQuoteCard(view));
  }

  async testCredentials(): Promise<void> {
    await this.auth.test();
  }

  publicGlobalSettings(): GlobalSettingsV1 {
    return this.sanitizedGlobalSettings();
  }

  /** Safe current state for a Property Inspector that opens after a render. */
  quoteStatus(actionId: string):
    | { readonly status: QuoteView["status"]; readonly message?: string; readonly live: boolean }
    | undefined {
    const binding = this.bindings.get(actionId);
    if (!binding) return undefined;
    const view = this.viewFor(binding.settings);
    return { status: view.status, message: view.message, live: view.live === true };
  }

  async sendPush(message: unknown): Promise<void> {
    if (!this.piSender) return;
    for (const actionId of this.bindings.keys()) {
      try {
        await this.piSender(actionId, message);
      } catch {
        /* PI may have closed */
      }
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    this.refreshEpoch += 1;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshes.destroy();
    for (const quote of this.quotes.values()) {
      if (quote.activeSignal) {
        clearTimeout(quote.activeSignal.timer);
        quote.activeSignal = undefined;
      }
    }
    this.socket.stop();
    this.scheduler.destroy();
    this.bindings.clear();
    this.quoteStatusPushes.clear();
  }

  private sanitizedGlobalSettings(): GlobalSettingsV1 {
    return {
      schemaVersion: 1,
      clientId: this.globalSettings.clientId,
      clientSecret: this.globalSettings.clientSecret ? "••••••••" : "",
      renderMode: this.globalSettings.renderMode,
      signalDurationSec: this.globalSettings.signalDurationSec,
    };
  }

  private ensureQuote(symbol: string): QuoteState | undefined {
    if (!symbol) return undefined;
    const existing = this.quotes.get(symbol);
    if (existing) return existing;
    const quote = createQuoteState(symbol);
    this.quotes.set(symbol, quote);
    return quote;
  }

  private refreshAll(): Promise<void> {
    return this.refreshes.requestBatch(
      () => this.performRefresh().finally(() => this.schedulePeriodicRefresh()),
      () => this.destroyed,
    );
  }

  private async performRefresh(symbolsOverride?: readonly string[]): Promise<void> {
    if (this.destroyed) return;
    const refreshEpoch = this.refreshEpoch;
    const symbols = [...new Set(symbolsOverride ??
      [...this.bindings.values()].map((binding) => binding.settings.symbol).filter(Boolean))];
    if (symbols.length === 0) return;
    if (!this.auth.isConfigured()) {
      for (const symbol of symbols) {
        const quote = this.ensureQuote(symbol);
        if (quote) {
          quote.status = "auth-required";
          quote.message = "Property Inspector에서 API 인증정보를 입력하세요.";
        }
      }
      await this.renderAll();
      return;
    }
    for (const symbol of symbols) this.ensureQuote(symbol);
    try {
      const batches = chunkSymbols(symbols);
      const notFound = new Set<string>();
      const priceSymbols = symbols.filter(
        (symbol) => this.quotes.get(symbol)?.info?.status !== "DELISTED",
      );
      const [infoBatches, priceBatches] = await Promise.all([
        Promise.all(batches.map((batch) => this.loadStockInfos(batch))),
        Promise.all(
          chunkSymbols(priceSymbols).map((batch) =>
            this.fetchPricesResilient(batch, notFound),
          ),
        ),
      ]);
      const infos = infoBatches.flat();
      const prices = priceBatches.flat();
      if (this.destroyed || refreshEpoch !== this.refreshEpoch) return;
      this.loggedFailures.delete("quote_refresh_failed");
      const infosBySymbol = new Map(
        infos.map((info) => [info.symbol.toUpperCase(), info]),
      );
      const pricesBySymbol = new Map(
        prices.map((price) => [price.symbol.toUpperCase(), price]),
      );
      const contexts: Array<{ symbol: string; quote: QuoteState; market: Market }> = [];
      for (const symbol of symbols) {
        const quote = this.ensureQuote(symbol);
        if (!quote) continue;
        const info = infosBySymbol.get(symbol.toUpperCase());
        if (!info) {
          quote.info = undefined;
          if (quote.lastPrice) {
            quote.status = "stale";
            quote.message = "시세가 지연되었습니다.";
          } else {
            quote.status = "invalid-symbol";
            quote.message = "종목을 찾을 수 없습니다.";
          }
          continue;
        }
        if (info.status === "DELISTED") {
          if (quote.info?.status !== "DELISTED") {
            clearQuoteSession(quote);
            quote.lastPrice = undefined;
            quote.timestamp = undefined;
            quote.subscriptionRejected = false;
          }
          quote.info = info;
          quote.status = "invalid-symbol";
          quote.message = "상장폐지된 종목입니다.";
          continue;
        }
        let market: Market;
        try {
          market = this.rest.marketFor(info);
        } catch {
          quote.info = info;
          quote.status = "invalid-symbol";
          quote.message = "지원하지 않는 시장의 종목입니다.";
          continue;
        }
        // Rejections are rarely fixed by retrying, but a newly listed stock is
        // accepted once the stream's own symbol list catches up.
        if (
          quote.market !== market || quote.refreshing ||
          (quote.info && quote.info.status !== info.status) ||
          Date.now() - (quote.subscriptionRejectedAt ?? Date.now()) >= REJECTION_RETRY_MS
        ) quote.subscriptionRejected = false;
        quote.market = market;
        quote.info = info;
        const price = pricesBySymbol.get(symbol);
        if (!price) {
          if (info.status === "SCHEDULED") {
            quote.status = "no-data";
            quote.message = "상장 예정 종목입니다.";
          } else if (notFound.has(symbol)) {
            // An explicit stock-not-found differs from an empty price row:
            // the latter can still receive its first live trade.
            quote.info = undefined;
            quote.status = quote.lastPrice ? "stale" : "invalid-symbol";
            quote.message = "종목을 찾을 수 없습니다.";
          } else {
            quote.status = quote.lastPrice ? "stale" : "no-data";
            quote.message = "현재가를 기다리고 있습니다.";
          }
          continue;
        }
        if (info.currency !== price.currency) {
          quote.status = quote.lastPrice ? "stale" : "invalid-symbol";
          quote.message = CURRENCY_MISMATCH_MESSAGE;
          continue;
        }
        const acceptsPrice = acceptsPriceUpdate(
          quote.timestamp,
          price.timestamp,
          "rest",
        );
        const priceSessionDate = sessionDateFor(price.timestamp, market);
        if (acceptsPrice && priceSessionDate) {
          beginQuoteSession(quote, priceSessionDate, price.lastPrice);
        }
        if (acceptsPrice) {
          mergeLatestPrice(quote, price.lastPrice, price.timestamp);
        }
        // A valid REST snapshot confirms connectivity even if a live tick has a
        // newer timestamp, while keeping the newer tick's price intact.
        if (quote.subscriptionCapped) {
          quote.status = quote.lastPrice ? "stale" : "no-data";
          quote.message = SUBSCRIPTION_LIMIT_MESSAGE;
        } else if (quote.subscriptionRejected) {
          quote.status = quote.lastPrice ? "stale" : "invalid-symbol";
          quote.message = quote.lastPrice
            ? "실시간 구독을 할 수 없어 REST 시세를 표시합니다."
            : "구독할 수 없는 종목입니다.";
        } else {
          quote.status = "ready";
          quote.message = undefined;
        }
        contexts.push({ symbol, quote, market });
      }
      for (const market of new Set(contexts.map((context) => context.market))) void this.hours.load(market);

      // Metadata is sufficient to validate and subscribe. Start that before
      // the slower per-symbol daily-candle calls so live ticks are not held
      // behind 130-day history retrieval.
      this.reconcileSubscriptions();
      await this.renderAll();

      for (const { symbol, quote, market } of contexts) {
        // Overflow keys already have the latest REST price. Avoid one candle
        // and one price-limit request per overflow symbol until a socket slot
        // is restored for it.
        if (quote.subscriptionCapped) continue;
        if (this.destroyed || refreshEpoch !== this.refreshEpoch) return;
        const contextSessionDate = sessionDateFor(quote.timestamp, market);
        const contextSessionVersion = quote.sessionVersion;
        const stillCurrent = () => isQuoteSessionContextCurrent(
          quote, market, contextSessionDate, contextSessionVersion,
        );
        const age = quote.historyLoadedAt === undefined ? HISTORY_TTL_MS : Date.now() - quote.historyLoadedAt;
        // Batch polls still update the price and range. Manual and new-session
        // requests bypass this cache, as do missing or damaged histories.
        const needsHistory = symbolsOverride !== undefined || age < 0 || age >= HISTORY_TTL_MS ||
          quote.sessionDate !== contextSessionDate;
        const needsLimit = market === "KR" && contextSessionDate !== undefined &&
          quote.priceLimit?.date !== contextSessionDate;
        // Both are best-effort: the price stays usable without them and the
        // next refresh retries. They are applied together because the limits
        // correct the reference price that signals are measured against.
        const [candles, limit] = await Promise.all([
          needsHistory ? this.rest.getCandles(symbol, 130).catch(() => undefined) : undefined,
          needsLimit ? this.rest.getPriceLimit(symbol).catch(() => undefined) : undefined,
        ]);
        if (this.destroyed || refreshEpoch !== this.refreshEpoch) return;
        if (!stillCurrent()) continue;
        if (needsHistory) {
          // A failed reload keeps this session's chart and change rate; a new
          // session has already cleared the previous one's.
          quote.historyLoadedAt = undefined;
          try {
            if (candles) applyDailyHistory(quote, candles, market, contextSessionDate);
          } catch {
            // Candles in an unexpected currency are discarded as a whole.
          }
        }
        const limitApplies = contextSessionDate !== undefined && limit?.currency === "KRW" &&
          await this.limitAppliesTo(quote, limit, contextSessionDate);
        if (this.destroyed || refreshEpoch !== this.refreshEpoch) return;
        if (!stillCurrent()) continue;
        if (limit && limitApplies) {
          quote.priceLimit = {
            upper: numberOrUndefined(limit.upperLimitPrice),
            lower: numberOrUndefined(limit.lowerLimitPrice),
            date: contextSessionDate,
          };
        }
        applyKrBasePrice(quote, contextSessionDate);
        this.evaluateSignals(quote);
        // Show each key as soon as its own history is ready.
        void this.renderSymbol(symbol);
      }
    } catch (error) {
      if (this.destroyed || refreshEpoch !== this.refreshEpoch) return;
      this.logFailure(
        "quote_refresh_failed",
        error instanceof TossError ? error.code : "unexpected",
        error instanceof TossError ? error.requestId : undefined,
      );
      const message = safeMessageForError(error);
      for (const symbol of symbols) {
        const quote = this.ensureQuote(symbol);
        // A failed background poll says nothing about a quote the trade stream
        // keeps current. A refresh the user asked for must report its failure.
        if (quote?.status === "ready" && !quote.refreshing && this.socket.isSubscribed(symbol)) continue;
        if (quote) {
          quote.status = quote.lastPrice
            ? "stale"
            : error instanceof TossError && error.code === "INVALID_SYMBOL"
              ? "invalid-symbol"
              : "stale";
          quote.message = quote.lastPrice && !isActionableError(error)
            ? "시세가 지연되었습니다."
            : message;
        }
      }
      await this.renderAll();
    }
  }

  /**
   * Limits normally carry the session's date. On weekends, holidays and before
   * the market opens the response may be stamped with the request time instead.
   */
  private async limitAppliesTo(
    quote: QuoteState,
    limit: PriceLimit,
    sessionDate: string,
  ): Promise<boolean> {
    const limitDate = sessionDateFor(limit.timestamp, "KR");
    if (!limit.timestamp || !limitDate || limitDate < sessionDate) return false;
    if (limitDate === sessionDate) return true;
    await this.hours.load("KR");
    return this.hours.tradingDateAt("KR", Date.parse(limit.timestamp)) === sessionDate &&
      limitsFitSession(quote, limit);
  }

  /** Metadata rarely changes, so a failed lookup must not discard fresh prices. */
  private async loadStockInfos(batch: readonly string[]): Promise<StockInfo[]> {
    try {
      return await this.rest.getStocks(batch);
    } catch (error) {
      const known = batch.flatMap((symbol) => this.quotes.get(symbol)?.info ?? []);
      if (known.length < batch.length) throw error;
      return known;
    }
  }

  /** Logs an outage once, with the request id Toss support asks for. */
  private logFailure(event: string, code: string, requestId?: string): void {
    if (this.loggedFailures.get(event) === code) return;
    this.loggedFailures.set(event, code);
    this.log?.({ event, code, requestId });
  }

  private async fetchPricesResilient(
    batch: readonly string[],
    notFound: Set<string>,
  ): Promise<PriceQuote[]> {
    if (batch.length === 0) return [];
    try {
      return await this.rest.getPrices(batch);
    } catch (error) {
      if (!(error instanceof TossError) || error.code !== "INVALID_SYMBOL") {
        throw error;
      }
      if (batch.length === 1) {
        notFound.add(batch[0]!);
        return [];
      }
      const mid = Math.ceil(batch.length / 2);
      const [left, right] = await Promise.all([
        this.fetchPricesResilient(batch.slice(0, mid), notFound),
        this.fetchPricesResilient(batch.slice(mid), notFound),
      ]);
      return [...left, ...right];
    }
  }

  private async refreshSymbol(
    symbol: string,
    immediate = false,
  ): Promise<boolean> {
    if (!symbol) {
      await this.renderAll();
      return false;
    }
    await this.refreshes.requestSymbol(
      symbol,
      () => this.quotes.get(symbol)?.sessionVersion,
      () => this.performRefresh([symbol]).finally(() => this.schedulePeriodicRefresh()),
      () => this.destroyed,
    );
    const refreshed = this.quotes.get(symbol)?.status === "ready";
    if (immediate) {
      for (const binding of this.bindings.values()) {
        if (binding.settings.symbol === symbol)
          await this.renderAction(binding.action.id, true);
      }
    }
    return refreshed;
  }

  private reconcileSubscriptions(): void {
    const plan = planSubscriptions(this.bindings.values(), this.quotes, (info) =>
      this.rest.marketFor(info),
    );
    const activeSymbols = new Set(
      [...this.bindings.values()].map((binding) => binding.settings.symbol).filter(Boolean),
    );
    for (const symbol of activeSymbols) {
      const quote = this.quotes.get(symbol);
      if (!quote) continue;
      const capped = plan.cappedSymbols.has(symbol);
      if (quote.subscriptionCapped === capped) continue;
      quote.subscriptionCapped = capped;
      if (capped) {
        quote.status = quote.lastPrice ? "stale" : "no-data";
        quote.message = SUBSCRIPTION_LIMIT_MESSAGE;
      } else if (quote.message === SUBSCRIPTION_LIMIT_MESSAGE) {
        quote.status = quote.lastPrice ? "ready" : "connecting";
        quote.message = undefined;
      }
      void this.renderSymbol(symbol);
    }
    this.socket.setSymbols(plan.entries);
  }

  private handleTick(tick: TradeTick): void {
    const quote = this.quotes.get(tick.symbol.toUpperCase());
    if (!quote) return;
    // A late frame from a just-replaced declaration must not make an overflow
    // key look live again after the planner moved it to REST fallback.
    if (quote.subscriptionCapped || quote.subscriptionRejected || quote.info?.status === "DELISTED") return;
    if (quote.market && quote.market !== tick.market) return;
    if (!isPriceText(tick.price)) return;
    if (quote.info?.currency && quote.info.currency !== tick.currency) {
      quote.status = quote.lastPrice ? "stale" : "invalid-symbol";
      quote.message = CURRENCY_MISMATCH_MESSAGE;
      void this.renderSymbol(quote.symbol);
      return;
    }
    const tickSessionDate = sessionDateFor(tick.timestamp, tick.market);
    if (!tickSessionDate || !acceptsPriceUpdate(quote.timestamp, tick.timestamp, "tick")) return;

    const isNewSession = beginQuoteSession(quote, tickSessionDate, tick.price);
    if (isNewSession) {
      void this.refreshSymbol(quote.symbol).catch(() => undefined);
    }
    mergeLatestPrice(quote, tick.price, tick.timestamp);
    quote.status = "ready";
    quote.message = undefined;
    quote.subscriptionRejected = false;
    quote.subscriptionCapped = false;
    this.evaluateSignals(quote);
    void this.renderSymbol(tick.symbol.toUpperCase());
  }

  /**
   * Runs the pure signal detector against this quote's latest state and, if
   * it reports a new signal, switches the symbol's keys to the signal card
   * for `signalDurationSec` seconds. A no-op when the quote isn't ready or
   * lacks the numbers a detector needs (this also covers "arming": the
   * detector itself withholds the very first evaluation per session).
   */
  private evaluateSignals(quote: QuoteState): void {
    if (quote.status !== "ready") return;
    const lastPrice = numberOrUndefined(quote.lastPrice);
    const referencePrice = numberOrUndefined(quote.referencePrice);
    if (lastPrice === undefined || referencePrice === undefined) return;
    const market = quote.market ?? "KR";
    const timestamp = quote.timestamp;
    const sessionDate = sessionDateFor(timestamp, market);
    if (!timestamp || !sessionDate || quote.sessionDate !== sessionDate || quote.pendingSessionDate) return;
    const sessionKey = signalSessionKey(
      quote.referencePrice as string,
      timestamp,
      market,
    );
    const input: SignalInput = {
      lastPrice,
      referencePrice,
      market,
      sessionKey,
      timestamp,
      priceText: quote.lastPrice as string,
      upperLimit: quote.priceLimit?.date === sessionDate
        ? quote.priceLimit.upper
        : undefined,
      lowerLimit: quote.priceLimit?.date === sessionDate
        ? quote.priceLimit.lower
        : undefined,
      movingAverages: quote.movingAverages ?? [],
    };
    const signal = detectSignal(quote.signalMemory, input);
    if (signal) this.showSignal(quote, signal);
  }

  private showSignal(quote: QuoteState, signal: Signal): void {
    if (quote.activeSignal) clearTimeout(quote.activeSignal.timer);
    const durationMs = Math.max(1, this.globalSettings.signalDurationSec) * 1000;
    const timer = setTimeout(() => {
      this.clearSignal(quote);
    }, durationMs);
    quote.activeSignal = { signal, timer };
    void this.renderSymbol(quote.symbol, true);
  }

  private clearSignal(quote: QuoteState): void {
    if (!quote.activeSignal) return;
    clearTimeout(quote.activeSignal.timer);
    quote.activeSignal = undefined;
    void this.renderSymbol(quote.symbol, true);
  }

  private async renderAll(): Promise<void> {
    for (const binding of this.bindings.values())
      await this.renderAction(binding.action.id);
  }

  private async renderSymbol(
    symbol: string,
    immediate = false,
  ): Promise<void> {
    for (const binding of this.bindings.values()) {
      if (binding.settings.symbol === symbol)
        await this.renderAction(binding.action.id, immediate);
    }
  }

  private async renderAction(
    actionId: string,
    immediate = false,
  ): Promise<void> {
    const binding = this.bindings.get(actionId);
    if (!binding) return;
    const view = this.viewFor(binding.settings);
    const key = safeSerialize(view);
    this.scheduler.submit(actionId, binding.generation, {
      priority: immediate ? "immediate" : "normal",
      key,
      render: () => svgToDataUri(renderQuoteCard(view)),
      commit: async (image) => {
        await binding.action.setImage(image);
        await this.sendPush({
          type: "preview",
          actionId,
          image,
        });
        await this.sendQuoteStatusIfChanged(actionId, view);
      },
    });
  }

  /** Trade ticks redraw the key, but PI status travels only on state changes. */
  private async sendQuoteStatusIfChanged(
    actionId: string,
    view: QuoteView,
  ): Promise<void> {
    const status = { status: view.status, message: view.message, live: view.live === true };
    const key = safeSerialize(status);
    if (this.quoteStatusPushes.get(actionId) === key) return;
    this.quoteStatusPushes.set(actionId, key);
    if (!this.piSender) return;
    try {
      await this.piSender(actionId, { type: "quote-status", actionId, ...status });
    } catch {
      // PI can close between scheduling and committing. Retry after a state
      // transition rather than retaining a false delivered marker.
      this.quoteStatusPushes.delete(actionId);
    }
  }

  private viewFor(settings: QuoteActionSettingsV1): QuoteView {
    const quote = this.quotes.get(settings.symbol);
    if (!settings.symbol)
      return {
        symbol: "",
        name: "TossInvest",
        currency: "",
        status: "auth-required",
        message: "종목 코드를 설정하세요.",
      };
    const capped = quote?.subscriptionCapped === true;
    const status = capped
      ? quote?.lastPrice ? "stale" : "no-data"
      : quote?.status ?? "connecting";
    return {
      symbol: settings.symbol,
      name: quote?.info?.name ?? settings.name,
      market: settings.market,
      currency: quote?.info?.currency ?? settings.currency,
      lastPrice: quote?.lastPrice,
      referencePrice: quote?.referencePrice,
      highPrice: quote?.highPrice,
      lowPrice: quote?.lowPrice,
      timestamp: quote?.timestamp,
      status,
      message: capped ? SUBSCRIPTION_LIMIT_MESSAGE : quote?.message,
      colorTheme: settings.colorTheme,
      showChart: settings.showChart,
      viewMode: settings.viewMode,
      showCurrencySymbol: settings.showCurrencySymbol,
      sparkline: quote?.sparkline,
      refreshing: quote?.refreshing,
      live: this.socket.isSubscribed(settings.symbol) && !quote?.subscriptionRejected && !capped,
      signal: capped ? undefined : quote?.activeSignal?.signal,
      closedLabel: this.closedLabel(quote),
      marketNotice: quote?.info?.koreanMarketDetail?.krxTradingSuspended
        ? "거래정지"
        : quote?.info?.koreanMarketDetail?.liquidationTrading ? "정리매매" : undefined,
    };
  }

  private hasRecoverableStaleQuote(): boolean {
    for (const binding of this.bindings.values()) {
      const quote = this.quotes.get(binding.settings.symbol);
      if (
        quote?.status === "stale" &&
        !quote.subscriptionCapped &&
        !quote.subscriptionRejected
      ) {
        return true;
      }
    }
    return false;
  }

  private closedLabel(quote: QuoteState | undefined): QuoteView["closedLabel"] {
    if (quote?.status !== "ready" || !quote.market) return undefined;
    const phase = this.hours.phase(quote.market);
    return phase === "closed" ? "마감" : phase === "holiday" ? "휴장" : undefined;
  }

  /** Prices do not move while every shown market is closed, so poll rarely until one opens. */
  private refreshDelay(): number {
    const normal = this.socket.currentState === "connected" ? LIVE_REFRESH_MS : FALLBACK_REFRESH_MS;
    const quotes = [...this.bindings.values()].flatMap(
      ({ settings }) => settings.symbol ? [this.quotes.get(settings.symbol)] : [],
    );
    if (quotes.length === 0 || quotes.some((quote) => !this.closedLabel(quote))) return normal;
    const opens = quotes.map((quote) => this.hours.nextOpen(quote!.market!) ?? Date.now());
    return Math.max(1_000, Math.min(CLOSED_REFRESH_MS, Math.min(...opens) - Date.now()));
  }

  private schedulePeriodicRefresh(): void {
    if (this.destroyed) return;
    const delay = this.refreshDelay();
    // Repeated backoffs must not postpone REST fallback. A state transition
    // during an in-flight poll may already have armed the next timer.
    if (this.refreshTimer && this.periodicDelay === delay) return;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.periodicDelay = delay;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refreshAll().finally(() => this.schedulePeriodicRefresh());
    }, this.periodicDelay);
  }

  private async openUrl(url: string): Promise<void> {
    if (this.openUrlImpl) await this.openUrlImpl(url);
  }

  private async showActionAlert(action: ActionPort): Promise<void> {
    if (!action.showAlert) return;
    try {
      await action.showAlert();
    } catch {
      // Preserve the original action error if alert delivery itself fails.
    }
  }
}

export function createRuntime(
  options: ConstructorParameters<typeof QuoteRuntime>[0] = {},
): QuoteRuntime {
  return new QuoteRuntime(options);
}
