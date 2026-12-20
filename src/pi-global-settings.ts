import type { GlobalSettingsV1 } from "./types.js";
import type { TokenSnapshot } from "./toss/auth-session.js";
import { migrateGlobalSettings } from "./settings.js";

export interface GlobalSettingsInput {
  readonly clientId?: unknown;
  readonly clientSecret?: unknown;
  readonly renderMode?: unknown;
  readonly signalDurationSec?: unknown;
}

export type DisplaySettingsInput = Pick<GlobalSettingsInput, "renderMode" | "signalDurationSec">;

export interface GlobalSettingsRuntime {
  readonly settings: GlobalSettingsV1;
  updateGlobalSettings(
    settings: GlobalSettingsV1,
    options?: {
      readonly deferRefresh?: boolean;
      readonly token?: TokenSnapshot;
    },
  ): Promise<void>;
  publicGlobalSettings(): GlobalSettingsV1;
}

function inputString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Creates an unsaved candidate. A blank secret deliberately retains the secret
 * already held by the runtime, so the PI never needs to receive it again.
 */
export function candidateGlobalSettings(
  existing: GlobalSettingsV1,
  input: GlobalSettingsInput,
): GlobalSettingsV1 {
  const rawClientId = inputString(input.clientId);
  const rawSecret = inputString(input.clientSecret);
  return migrateGlobalSettings({
    schemaVersion: 1,
    clientId: rawClientId || existing.clientId,
    clientSecret:
      rawSecret && rawSecret !== "••••••••" ? rawSecret : existing.clientSecret,
    renderMode: input.renderMode,
    signalDurationSec: input.signalDurationSec ?? existing.signalDurationSec,
  });
}

/**
 * Persists credentials only after the supplied official API validation passes.
 * Keeping this independent from Stream Deck makes the commit boundary testable.
 */
export async function saveValidatedGlobalSettings(
  runtime: GlobalSettingsRuntime,
  input: GlobalSettingsInput,
  options: {
    readonly validate: (candidate: GlobalSettingsV1) => Promise<TokenSnapshot | void>;
    readonly persist: (settings: GlobalSettingsV1) => Promise<void>;
    readonly apply?: (settings: GlobalSettingsV1, token?: TokenSnapshot) => Promise<void>;
  },
): Promise<GlobalSettingsV1> {
  const candidate = candidateGlobalSettings(runtime.settings, input);
  const tokenSnapshot = (await options.validate(candidate)) ?? undefined;
  await options.persist(candidate);
  await (options.apply
    ? options.apply(candidate, tokenSnapshot)
    : runtime.updateGlobalSettings(
        candidate,
        tokenSnapshot ? { token: tokenSnapshot } : undefined,
      ));
  return runtime.publicGlobalSettings();
}

/** Display preferences do not change credentials and need no OAuth request. */
export async function saveDisplaySettings(
  runtime: GlobalSettingsRuntime,
  input: DisplaySettingsInput,
  persist: (settings: GlobalSettingsV1) => Promise<void>,
): Promise<GlobalSettingsV1> {
  const candidate = migrateGlobalSettings({
    ...runtime.settings,
    renderMode: input.renderMode ?? runtime.settings.renderMode,
    signalDurationSec: input.signalDurationSec ?? runtime.settings.signalDurationSec,
  });
  await persist(candidate);
  await runtime.updateGlobalSettings(candidate);
  return runtime.publicGlobalSettings();
}
