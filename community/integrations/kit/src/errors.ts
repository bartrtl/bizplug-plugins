/** An answer in stay/1's error format (integrations/stay-1.md §3). */
export type ErrorCode = "invalid_request" | "unauthorized" | "payment_required" | "not_found" | "unavailable" | "upstream_unavailable";

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthorized: 401,
  payment_required: 402,
  not_found: 404,
  unavailable: 409,
  upstream_unavailable: 503,
};

export class AdapterError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryAfter: number | undefined;
  constructor(code: ErrorCode, message: string, retryAfter?: number) {
    super(message);
    this.code = code;
    this.status = STATUS[code];
    this.retryAfter = retryAfter;
  }
}

export const bad = (message: string) => new AdapterError("invalid_request", message);
