import { setTimeout as delay } from 'node:timers/promises';

export type FetchFn = typeof fetch;
export type SleepFn = (ms: number) => Promise<void>;

export const defaultSleep: SleepFn = (ms) => delay(ms);

export class HttpError extends Error {
  override readonly name = 'HttpError';
  constructor(
    readonly status: number,
    readonly operation: string,
    detail = '',
  ) {
    super(`${operation} failed with HTTP ${status}${detail ? `: ${detail}` : ''}`);
  }
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Network failures, timeouts and 408/429/5xx responses are worth retrying. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof HttpError) return isRetryableStatus(err.status);
  if (!(err instanceof Error)) return false;
  return err.name === 'TypeError' || err.name === 'TimeoutError' || err.name === 'AbortError';
}

export async function errorDetail(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch {
    return '';
  }
}

export async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
  }
}

export interface RetryOptions {
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: SleepFn;
}

export const DEFAULT_RETRY: RetryOptions = {
  attempts: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  sleep: defaultSleep,
};

export function backoffDelay(attempt: number, options: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs'>): number {
  const exponential = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** (attempt - 1));
  return Math.round(exponential * (0.5 + Math.random() / 2));
}

export async function withRetry<T>(
  op: (attempt: number) => Promise<T>,
  options: RetryOptions,
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await op(attempt);
    } catch (err) {
      if (attempt >= options.attempts || !isRetryable(err)) throw err;
      const delayMs = backoffDelay(attempt, options);
      onRetry?.(err, attempt, delayMs);
      await options.sleep(delayMs);
    }
  }
}
