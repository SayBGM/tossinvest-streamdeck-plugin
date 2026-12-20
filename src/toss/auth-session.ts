import type { GlobalSettingsV1 } from "../types.js";
import { credentialsConfigured } from "../settings.js";
import { TossError } from "./errors.js";

interface TokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
}

/** Retrying cannot fix these; an allowed IP is picked up sooner than a typo. */
const REJECTED_RETRY_MS = 5 * 60_000;
const IP_RETRY_MS = 60_000;

export interface TokenSnapshot {
  readonly accessToken: string;
  readonly expiresAt: number;
}

export interface AuthSessionOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly onTokenIssued?: (accessToken: string) => void;
}

export class AuthSession {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly onTokenIssued?: (accessToken: string) => void;
  private settings: GlobalSettingsV1;
  private accessToken?: string;
  private renewAt = 0;
  private expiresAt = 0;
  private issuance?: Promise<string>;
  private generation = 0;
  private rejection?: { readonly error: TossError; readonly retryAt: number };

  constructor(settings: GlobalSettingsV1, options: AuthSessionOptions = {}) {
    this.settings = settings;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.baseUrl = options.baseUrl ?? "https://openapi.tossinvest.com";
    this.now = options.now ?? Date.now;
    this.onTokenIssued = options.onTokenIssued;
  }

  updateSettings(
    settings: GlobalSettingsV1,
    adoptedToken?: TokenSnapshot,
  ): boolean {
    const credentialsChanged = settings.clientId !== this.settings.clientId ||
      settings.clientSecret !== this.settings.clientSecret;
    this.settings = settings;
    if (adoptedToken && adoptedToken.expiresAt > this.now()) {
      const tokenChanged = this.accessToken !== adoptedToken.accessToken;
      this.generation += 1;
      this.issuance = undefined;
      this.rejection = undefined;
      this.cacheToken(adoptedToken);
      if (tokenChanged) this.onTokenIssued?.(adoptedToken.accessToken);
      return credentialsChanged || tokenChanged;
    }
    if (credentialsChanged) this.invalidate();
    return credentialsChanged;
  }

  isConfigured(): boolean {
    return credentialsConfigured(this.settings);
  }

  invalidate(failedToken?: string): void {
    // Late 401s from parallel REST groups or an old socket must not discard
    // a newer token or cancel its in-flight issuance.
    if (failedToken !== undefined && (this.accessToken !== failedToken || this.issuance)) return;
    this.generation += 1;
    this.accessToken = undefined;
    this.renewAt = 0;
    this.expiresAt = 0;
    this.issuance = undefined;
    this.rejection = undefined;
  }

  /** Lets a user-requested refresh retry credentials that were just rejected. */
  retryNow(): void {
    this.rejection = undefined;
  }

  async test(): Promise<TokenSnapshot> {
    this.invalidate();
    const accessToken = await this.getToken();
    return { accessToken, expiresAt: this.expiresAt };
  }

  async getToken(): Promise<string> {
    if (!this.isConfigured()) {
      throw new TossError("AUTH_REQUIRED", "Credentials are not configured", false);
    }
    if (this.accessToken && this.renewAt > this.now()) {
      return this.accessToken;
    }
    if (this.issuance) return this.issuance;
    if (this.rejection && this.rejection.retryAt > this.now()) throw this.rejection.error;
    const generation = this.generation;
    const operation = this.issue(generation).catch((error: unknown) => {
      if (generation === this.generation && error instanceof TossError && !error.retryable) {
        const wait = error.code === "IP_NOT_ALLOWED" ? IP_RETRY_MS : REJECTED_RETRY_MS;
        this.rejection = { error, retryAt: this.now() + wait };
      }
      throw error;
    }).finally(() => {
      if (this.issuance === operation) this.issuance = undefined;
    });
    this.issuance = operation;
    return operation;
  }

  private cacheToken(token: TokenSnapshot): void {
    const remainingMs = token.expiresAt - this.now();
    this.accessToken = token.accessToken;
    this.expiresAt = token.expiresAt;
    this.renewAt = token.expiresAt - Math.min(300_000, remainingMs / 10);
  }

  private async issue(generation: number): Promise<string> {
    let response: Response;
    try {
      const body = new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
      });
      response = await this.fetchImpl(`${this.baseUrl}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new TossError("NETWORK", "Network error", true);
    }

    if (response.status === 400) {
      throw new TossError("INVALID_CREDENTIALS", "Client authentication request is invalid", false);
    }
    if (response.status === 401) {
      throw new TossError("INVALID_CREDENTIALS", "Client authentication failed", false);
    }
    if (response.status === 403) {
      let details: { error?: unknown } = {};
      try {
        details = (await response.json()) as { error?: unknown };
      } catch {
        /* ignored */
      }
      if (
        typeof details?.error === "object" &&
        details.error !== null &&
        (details.error as { code?: unknown }).code === "edge-blocked"
      ) {
        throw new TossError("INVALID_CREDENTIALS", "Client authentication failed", false);
      }
      throw new TossError("IP_NOT_ALLOWED", "IP address is not allowed", false);
    }
    if (response.status === 429) {
      throw new TossError("RATE_LIMITED", "Authentication rate limit exceeded", true);
    }
    if (!response.ok) {
      throw new TossError("API", `Token request failed (${response.status})`, response.status >= 500);
    }

    const payload: TokenResponse | null = await response.json().catch(() => null);
    if (typeof payload?.access_token !== "string" || !payload.access_token.trim() ||
        typeof payload.expires_in !== "number" || !Number.isSafeInteger(payload.expires_in) || payload.expires_in <= 0) {
      throw new TossError("API", "Token response is invalid", true);
    }
    const lifetimeMs = payload.expires_in * 1_000;
    if (generation !== this.generation) {
      throw new TossError("AUTH_REQUIRED", "Credentials changed during authentication", true);
    }
    this.cacheToken({ accessToken: payload.access_token, expiresAt: this.now() + lifetimeMs });
    this.onTokenIssued?.(payload.access_token);
    return payload.access_token;
  }
}
