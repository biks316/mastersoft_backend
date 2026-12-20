/** An error with an HTTP status and a stable code. The message is safe to return to clients. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly details?: unknown,
  ) {
    super(message ?? code);
    this.name = "ApiError";
  }
}

export const notFound = (what = "not_found") => new ApiError(404, what);
export const badRequest = (code: string, details?: unknown) => new ApiError(400, code, code, details);
