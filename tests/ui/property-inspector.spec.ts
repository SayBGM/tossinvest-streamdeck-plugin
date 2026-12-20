import { expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface SentMessage {
  readonly event?: string;
  readonly payload?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

declare global {
  interface Window {
    __sdSent: SentMessage[];
    __sdSocket: { emit(message: unknown): void };
    connectElgatoStreamDeckSocket(
      port: number,
      uuid: string,
      registerEvent: string,
      info: string,
      actionInfo: string,
    ): void;
  }
}

const inspectorUrl = pathToFileURL(
  resolve("com.saybgm.tossinvest.sdPlugin/ui/quote.html"),
).href;

const sampleImage =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144"><rect width="144" height="144" rx="18" fill="#101013"/><text x="72" y="78" text-anchor="middle" fill="white" font-size="32">72,500</text></svg>',
  );

async function openInspector(
  page: Page,
  actionSettings: Record<string, unknown> = {},
): Promise<void> {
  await page.addInitScript(() => {
    class FakeWebSocket {
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;

      constructor() {
        window.__sdSocket = this;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 0);
      }

      send(raw: string): void {
        window.__sdSent.push(JSON.parse(raw) as SentMessage);
      }

      emit(message: unknown): void {
        this.onmessage?.({ data: JSON.stringify(message) });
      }

      close(): void {
        this.readyState = 3;
      }
    }

    window.__sdSent = [];
    Object.defineProperty(window, "WebSocket", {
      configurable: true,
      value: FakeWebSocket,
    });
  });

  await page.goto(inspectorUrl);
  await page.evaluate((settings) => {
    window.connectElgatoStreamDeckSocket(
      12345,
      "key-context",
      "registerPropertyInspector",
      "{}",
      JSON.stringify({
        action: "com.saybgm.tossinvest.quote",
        context: "key-context",
        payload: { settings },
      }),
    );
  }, actionSettings);
  await expect.poll(async () => (await pluginCommands(page)).length).toBeGreaterThan(0);
}

async function sentMessages(page: Page): Promise<SentMessage[]> {
  return page.evaluate(() => window.__sdSent);
}

async function pluginCommands(page: Page): Promise<Array<Record<string, unknown>>> {
  return (await sentMessages(page))
    .filter((message) => message.event === "sendToPlugin")
    .map((message) => message.payload ?? {});
}

async function latestCommand(
  page: Page,
  type: string,
  minimumCount = 1,
): Promise<Record<string, unknown>> {
  await expect
    .poll(async () => {
      const commands = await pluginCommands(page);
      return commands.filter((command) => command.type === type).length;
    })
    .toBeGreaterThanOrEqual(minimumCount);
  const commands = (await pluginCommands(page)).filter(
    (command) => command.type === type,
  );
  return commands[commands.length - 1] ?? {};
}

async function respond(page: Page, payload: Record<string, unknown>): Promise<void> {
  await page.evaluate((response) => {
    window.__sdSocket.emit({
      event: "sendToPropertyInspector",
      payload: response,
    });
  }, payload);
}

async function initialize(
  page: Page,
  configured: boolean,
  connectionState = "idle",
): Promise<void> {
  const init = await latestCommand(page, "init");
  await respond(page, {
    requestId: init.requestId,
    type: "init",
    isConfigured: configured,
    connectionState,
    globalSettings: configured
      ? {
          schemaVersion: 1,
          clientId: "client-12345678",
          clientSecret: "••••••••",
          renderMode: "realtime",
          signalDurationSec: 5,
        }
      : {
          schemaVersion: 1,
          clientId: "",
          clientSecret: "",
          renderMode: "realtime",
          signalDurationSec: 5,
        },
  });
}

test("초기 설정은 읽기 쉬운 단일 인증 Flow를 제공한다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, false);

  await expect(page.getByRole("button", { name: "저장 및 연결 확인" })).toBeVisible();
  await expect(page.getByRole("button", { name: "연결 테스트" })).toHaveCount(0);
  await expect(page.locator("#setupGuide")).toBeVisible();
  await expect(page.locator("#actionSection")).toBeHidden();

  const sizes = await page.locator("body *").evaluateAll((elements) =>
    elements
      .filter((element) => getComputedStyle(element).display !== "none")
      .map((element) => Number.parseFloat(getComputedStyle(element).fontSize))
      .filter(Number.isFinite),
  );
  expect(sizes.every((size) => Number.isInteger(size) && size >= 12)).toBe(true);

  await expect(page).toHaveScreenshot("property-inspector-initial.png", {
    fullPage: true,
  });
});

test("인증 실패는 설정 단계를 열지 않고 해당 영역에만 표시한다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, false);

  await page.getByLabel("Client ID").fill("candidate-client");
  await page.getByLabel("Client Secret").fill("candidate-secret");
  await page.getByRole("button", { name: "저장 및 연결 확인" }).click();
  const save = await latestCommand(page, "global/save");

  await expect(page.getByRole("button", { name: "저장 및 연결 확인" })).toBeDisabled();
  await respond(page, {
    requestId: save.requestId,
    ok: false,
    message: "API 인증정보를 확인해 주세요.",
  });

  await expect(page.locator("#globalStatus")).toContainText("API 인증정보");
  await expect(page.locator("#actionStatus")).toHaveText("");
  await expect(page.locator("#actionSection")).toBeHidden();
  await expect(page.getByRole("button", { name: "저장 및 연결 확인" })).toBeEnabled();
});

test("IP 허용 오류에서만 토스증권 홈페이지 링크를 표시한다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, false);

  await page.getByLabel("Client ID").fill("candidate-client");
  await page.getByLabel("Client Secret").fill("candidate-secret");
  await page.getByRole("button", { name: "저장 및 연결 확인" }).click();
  const save = await latestCommand(page, "global/save");

  await respond(page, {
    requestId: save.requestId,
    ok: false,
    message: "WTS에서 현재 IP를 허용해 주세요.",
  });

  const link = page.getByRole("link", { name: "토스증권 열기" });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "https://www.tossinvest.com/");
  await expect(link).toHaveAttribute("target", "_blank");
  await link.click();
  expect((await sentMessages(page)).filter((message) => message.event === "openUrl")).toEqual([
    { event: "openUrl", payload: { url: "https://www.tossinvest.com/" } },
  ]);
});

test("잘못된 종목은 기존 확정 설정을 보존하고 성공한 최신 종목만 저장한다", async ({ page }) => {
  const samsung = {
    schemaVersion: 1,
    symbol: "005930",
    name: "삼성전자",
    market: "KR",
    currency: "KRW",
    keyBehavior: "refresh",
    colorTheme: "kr",
    showChart: true,
    viewMode: "chart",
    showCurrencySymbol: true,
  };
  await openInspector(page, samsung);
  await initialize(page, true);

  await expect(page.locator("#resolved")).toContainText("삼성전자");
  const settingsBefore = (await sentMessages(page)).filter(
    (message) => message.event === "setSettings",
  ).length;

  await page.getByLabel("종목 코드 / 티커").fill("INVALID");
  await page.getByRole("button", { name: "확인" }).click();
  const invalid = await latestCommand(page, "symbol/resolve");
  await expect(page.getByRole("button", { name: "확인" })).toBeDisabled();
  await respond(page, {
    requestId: invalid.requestId,
    ok: false,
    message: "종목을 찾을 수 없습니다.",
  });

  await expect(page.locator("#resolved")).toContainText("삼성전자");
  await expect(page.locator("#actionStatus")).toContainText("종목을 찾을 수 없습니다");
  expect(
    (await sentMessages(page)).filter((message) => message.event === "setSettings"),
  ).toHaveLength(settingsBefore);

  await page.getByLabel("종목 코드 / 티커").fill("AAPL");
  await page.getByRole("button", { name: "확인" }).click();
  const appleRequest = await latestCommand(page, "symbol/resolve", 2);
  await respond(page, {
    requestId: appleRequest.requestId,
    ok: true,
    settings: {
      ...samsung,
      symbol: "AAPL",
      name: "Apple",
      market: "US",
      currency: "USD",
    },
  });

  await expect(page.locator("#resolved")).toContainText("Apple");
  const stored = (await sentMessages(page)).filter(
    (message) => message.event === "setSettings",
  );
  expect(stored).toHaveLength(settingsBefore + 1);
  expect(stored[stored.length - 1]?.payload).toMatchObject({ symbol: "AAPL" });

  const preview = await latestCommand(page, "quote/preview", 2);
  await respond(page, {
    requestId: preview.requestId,
    ok: true,
    image: sampleImage,
  });
  await expect(page.locator("#previewPlaceholder")).toBeHidden();
  await expect(page.locator("#keyPreview")).toBeVisible();

  const largePreview = page.getByRole("button", { name: "144px" });
  await largePreview.click();
  await expect(largePreview).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#keyPreview")).toHaveCSS("width", "144px");
  await expect(page).toHaveScreenshot("property-inspector-configured.png", {
    fullPage: true,
  });
});

test("표시 설정은 인증 확인 없이 별도 저장 커맨드에 반영된다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, true);

  await expect(page.locator("#signalDuration")).toBeVisible();
  await expect(page.locator("#signalDuration")).toHaveValue("5");

  await page.locator("#signalDuration").selectOption("10");
  await page.getByRole("button", { name: "표시 설정 저장" }).click();

  const save = await latestCommand(page, "display/save");
  expect(save).toMatchObject({ signalDurationSec: 10, renderMode: "realtime" });
  expect((await pluginCommands(page)).filter((command) => command.type === "global/save")).toHaveLength(0);
});

test("표시 설정 저장 중 양쪽 저장 버튼은 함께 잠기고 응답 후 함께 풀린다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, true);
  await page.locator("#toggleGlobalBtn").click();

  const display = page.getByRole("button", { name: "표시 설정 저장" });
  const global = page.getByRole("button", { name: "저장 및 연결 확인" });
  await display.click();
  const displaySave = await latestCommand(page, "display/save");
  await expect(global).toBeDisabled();
  await expect(display).toBeDisabled();
  await respond(page, {
    requestId: displaySave.requestId,
    ok: true,
    settings: { schemaVersion: 1, clientId: "client-12345678", clientSecret: "••••••••", renderMode: "realtime", signalDurationSec: 5 },
    isConfigured: true,
  });
  await expect(global).toBeEnabled();
  await expect(display).toBeEnabled();
});

test("표시 설정 저장 실패 시 양쪽 저장 버튼을 다시 사용할 수 있다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, true);
  await page.locator("#toggleGlobalBtn").click();

  const display = page.getByRole("button", { name: "표시 설정 저장" });
  const global = page.getByRole("button", { name: "저장 및 연결 확인" });
  await display.click();
  const displaySave = await latestCommand(page, "display/save");
  await expect(global).toBeDisabled();
  await expect(display).toBeDisabled();

  await respond(page, {
    requestId: displaySave.requestId,
    ok: false,
    message: "표시 설정을 저장할 수 없습니다.",
  });

  await expect(page.locator("#displayStatus")).toContainText("저장할 수 없습니다");
  await expect(global).toBeEnabled();
  await expect(display).toBeEnabled();
});

test("표시 설정 저장 시간 초과 시 20초를 기다리지 않고 양쪽 저장 버튼을 푼다", async ({ page }) => {
  await openInspector(page);
  await initialize(page, true);
  await page.locator("#toggleGlobalBtn").click();
  await page.clock.install();

  const display = page.getByRole("button", { name: "표시 설정 저장" });
  const global = page.getByRole("button", { name: "저장 및 연결 확인" });
  await display.click();
  await latestCommand(page, "display/save");
  await expect(global).toBeDisabled();
  await expect(display).toBeDisabled();

  await page.clock.fastForward(20_000);

  await expect(page.locator("#displayStatus")).toContainText("시간이 초과되었습니다");
  await expect(global).toBeEnabled();
  await expect(display).toBeEnabled();
});

test("종목 확인과 시세 연결 상태를 별도로 표시하고 raw 오류를 노출하지 않는다", async ({ page }) => {
  await openInspector(page, {
    schemaVersion: 1,
    symbol: "AAPL",
    name: "Apple",
    market: "US",
    currency: "USD",
  });
  await initialize(page, true, "connected");

  await page.locator("#toggleGlobalBtn").click();
  await page.getByLabel("Client Secret").fill("draft-secret");
  await respond(page, {
    type: "global-settings",
    settings: {
      schemaVersion: 1,
      clientId: "client-12345678",
      clientSecret: "••••••••",
      renderMode: "realtime",
      signalDurationSec: 5,
    },
  });
  await expect(page.getByLabel("Client Secret")).toHaveValue("draft-secret");

  await page.getByLabel("종목 코드 / 티커").fill("TSLA");
  await expect(page.locator("#resolved")).toContainText("종목 확인됨");
  await expect(page.locator("#resolved")).toContainText("시세 서버 연결됨");
  await respond(page, {
    type: "connection",
    state: "backoff",
    detail: "websocket:403:secret-internal-detail",
  });
  await expect(page.locator("#resolved")).toContainText("시세 연결 재시도 중");
  await expect(page.locator("#resolved")).not.toContainText("secret-internal-detail");
  await respond(page, { type: "connection", state: "connected" });
  await expect(page.locator("#resolved")).toContainText("시세 서버 연결됨");
  await expect(page.getByLabel("종목 코드 / 티커")).toHaveValue("TSLA");
});

test("종목별 구독 한도 안내는 다른 키 응답을 무시하고 정상 복구 시 사라진다", async ({ page }) => {
  await openInspector(page, {
    schemaVersion: 1, symbol: "AAPL", name: "Apple", market: "US", currency: "USD",
  });
  await initialize(page, true, "connected");
  const message = "실시간 구독 한도 100종목을 초과했습니다. REST 시세를 표시합니다. 다른 종목 키를 제거하면 자동으로 복구됩니다.";
  await respond(page, {
    type: "init", connectionState: "connected", quoteStatus: { status: "stale", live: false, message },
  });
  await expect(page.locator("#quoteStatus")).toHaveText(message);
  await page.getByLabel("종목 코드 / 티커").fill("NVDA");
  await respond(page, { type: "quote-status", actionId: "another-key", status: "ready" });
  await expect(page.locator("#quoteStatus")).toHaveText(message);
  await respond(page, { type: "quote-status", actionId: "key-context", status: "ready", live: true });
  await expect(page.locator("#quoteStatus")).toBeHidden();
  await expect(page.getByLabel("종목 코드 / 티커")).toHaveValue("NVDA");
});

test("화면 모드 탭은 선택 상태와 자동 저장을 동기화한다", async ({ page }) => {
  await openInspector(page, {
    schemaVersion: 1,
    symbol: "AAPL",
    name: "Apple",
    market: "US",
    currency: "USD",
    keyBehavior: "refresh",
    viewMode: "chart",
  });
  await initialize(page, true);

  await respond(page, {
    type: "settings-updated",
    actionId: "another-key",
    settings: {
      schemaVersion: 1,
      symbol: "TSLA",
      name: "Tesla",
      market: "US",
      currency: "USD",
      keyBehavior: "refresh",
      viewMode: "detail",
    },
  });
  await expect(page.getByLabel("종목 코드 / 티커")).toHaveValue("AAPL");

  const detail = page.getByRole("tab", { name: "시세 모드" });
  await detail.focus();
  await detail.press("Enter");
  await expect(detail).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "차트 모드" })).toHaveAttribute(
    "aria-selected",
    "false",
  );

  await expect
    .poll(async () => {
      const messages = await sentMessages(page);
      return messages.some(
        (message) =>
          message.event === "setSettings" && message.payload?.viewMode === "detail",
      );
    })
    .toBe(true);
});
