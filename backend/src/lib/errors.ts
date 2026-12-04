import type { ZodError } from 'zod';

export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
  toBody() {
    return { error: { code: this.code, message: this.message } };
  }
}

/** Message of an unknown thrown value, for logs and user-facing error text. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const badRequest = (message: string, code = 'BAD_REQUEST') => new AppError(400, code, message);
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, code, message);
export const forbidden = (message = 'You do not have permission to do this', code = 'FORBIDDEN') =>
  new AppError(403, code, message);
export const notFound = (message = 'Not found', code = 'NOT_FOUND') => new AppError(404, code, message);
export const conflict = (message = 'Conflict', code = 'CONFLICT') => new AppError(409, code, message);
export const tooMany = (message = 'Too many attempts', code = 'RATE_LIMITED') => new AppError(429, code, message);
export const unprocessable = (message = 'Unprocessable content', code = 'UNPROCESSABLE') =>
  new AppError(422, code, message);

/** Zod issues as one readable line, e.g. "password: String must contain at least 12 character(s)". */
export function describeIssues(error: ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
}

/** 422 for a body that failed validation, naming what was wrong instead of only that something was. */
export const invalidInput = (label: string, error: ZodError) =>
  new AppError(422, 'UNPROCESSABLE', `${label}: ${describeIssues(error)}`);
