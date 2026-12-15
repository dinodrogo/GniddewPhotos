import { isRetryable } from './errors';

export type RetryDecision = 'retry-now' | 'default';

const MAX_RETRIES = 4;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 20_000;

function backoffDelay(retry: number): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** retry);
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs `task`, retrying up to MAX_RETRIES times on network errors, 5xx and 429.
 * `onError` may return 'retry-now' to retry immediately without backoff (still counted).
 */
export async function withRetry<T>(
  task: () => Promise<T>,
  onError?: (error: unknown) => RetryDecision,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await task();
    } catch (error) {
      if (retry >= MAX_RETRIES) throw error;
      const decision = onError?.(error) ?? 'default';
      if (decision === 'retry-now') continue;
      if (!isRetryable(error)) throw error;
      await sleep(backoffDelay(retry));
    }
  }
}
