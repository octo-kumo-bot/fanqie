export type UpstreamErrorCode =
  | "invalid_input"
  | "upstream_not_found"
  | "upstream_unavailable"
  | "upstream_captcha"
  | "upstream_changed"
  | "chapter_locked"
  | "unsupported_font"
  | "unmapped_glyphs";

export class UpstreamError extends Error {
  readonly code: UpstreamErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: number;

  constructor(
    code: UpstreamErrorCode,
    message: string,
    options: { retryable?: boolean; httpStatus?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "UpstreamError";
    this.code = code;
    this.retryable = options.retryable ?? true;
    this.httpStatus = options.httpStatus ?? 502;
  }
}

/** The upstream asked for human verification or rate-limited us. */
export class RiskControlError extends UpstreamError {
  constructor(message = "Fanqie requested verification; upstream is cooling down") {
    super("upstream_captcha", message, { retryable: true, httpStatus: 503 });
    this.name = "RiskControlError";
  }
}

export class LockedChapterError extends UpstreamError {
  constructor(message = "Chapter requires login or payment and was not downloaded") {
    super("chapter_locked", message, { retryable: false, httpStatus: 409 });
    this.name = "LockedChapterError";
  }
}
