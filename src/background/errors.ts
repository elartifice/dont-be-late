/**
 * The account cannot be used until the user signs in again (revoked or expired
 * grant, or the account is no longer connected). Retrying will not help.
 */
export class AuthError extends Error {
  override name = 'AuthError';
}

/** Google could not be reached or answered with a temporary failure. Retrying later may work. */
export class TransientError extends Error {
  override name = 'TransientError';
}

const UNREACHABLE_MESSAGE = 'Could not reach Google. Check your internet connection.';
const TIMEOUT_MESSAGE = 'Google took too long to answer.';

/** Requests to Google are abandoned after this long, well inside the worker's 30 s fetch limit. */
export const REQUEST_TIMEOUT_MS = 20_000;

/** Turns a rejected fetch into the error the rest of the worker understands. */
export function networkError(cause: unknown): TransientError {
  const timedOut = cause instanceof DOMException && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
  return new TransientError(timedOut ? TIMEOUT_MESSAGE : UNREACHABLE_MESSAGE);
}

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
