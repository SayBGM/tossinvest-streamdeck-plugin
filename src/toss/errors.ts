export type TossErrorCode =
  | "AUTH_REQUIRED"
  | "INVALID_CREDENTIALS"
  | "IP_NOT_ALLOWED"
  | "ACCESS_BLOCKED"
  | "TOKEN_REVOKED"
  | "RATE_LIMITED"
  | "INVALID_SYMBOL"
  | "DELISTED_SYMBOL"
  | "MAINTENANCE"
  | "NETWORK"
  | "API";

export class TossError extends Error {
  constructor(
    readonly code: TossErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "TossError";
  }
}

/** Failures the user can act on, or that explain an outage, even while an older price is shown. */
export function isActionableError(error: unknown): boolean {
  return error instanceof TossError && [
    "INVALID_CREDENTIALS", "IP_NOT_ALLOWED", "ACCESS_BLOCKED", "TOKEN_REVOKED", "MAINTENANCE",
  ].includes(error.code);
}

export function safeMessageForError(error: unknown): string {
  if (!(error instanceof TossError)) return "토스증권 API 연결을 확인해 주세요.";
  switch (error.code) {
    case "AUTH_REQUIRED": return "API 인증정보를 입력해 주세요.";
    case "INVALID_CREDENTIALS": return "Client ID 또는 Secret을 확인해 주세요.";
    case "IP_NOT_ALLOWED": return "WTS에서 현재 IP를 허용해 주세요.";
    case "ACCESS_BLOCKED": return "토스증권에서 요청을 차단했습니다.";
    case "TOKEN_REVOKED": return "같은 API 키를 다른 곳에서 사용 중입니다.";
    case "RATE_LIMITED": return "요청이 많아 잠시 후 다시 시도합니다.";
    case "INVALID_SYMBOL": return "종목 코드를 확인해 주세요.";
    case "DELISTED_SYMBOL": return "상장폐지된 종목입니다.";
    case "MAINTENANCE": return "토스증권 시스템 점검 중입니다.";
    case "NETWORK": return "네트워크 연결을 확인해 주세요.";
    default: return "토스증권 API 응답을 확인해 주세요.";
  }
}
