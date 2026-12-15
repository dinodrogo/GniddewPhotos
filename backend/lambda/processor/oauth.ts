import { DEFAULT_RETRY, HttpError, errorDetail, withRetry, type FetchFn, type RetryOptions } from './http.js';
import { errorFields, log } from './log.js';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EXPIRY_MARGIN_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface AccessTokenSource {
  getToken(): Promise<string>;
  /** Drops the cached token if it is still the given one, so the next getToken refreshes. */
  invalidate(token: string): void;
}

/** The refresh token was revoked or expired. Only rerunning the google-auth script fixes this. */
export class InvalidGrantError extends Error {
  override readonly name = 'InvalidGrantError';
  constructor() {
    super('Google rejected the refresh token (invalid_grant)');
  }
}

export interface AccessTokenProviderOptions {
  fetch?: FetchFn;
  now?: () => number;
  retry?: RetryOptions;
  onInvalidGrant?: () => void;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

export class AccessTokenProvider implements AccessTokenSource {
  private cached: CachedToken | undefined;
  private inflight: Promise<string> | undefined;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly retry: RetryOptions;

  constructor(
    private readonly loadClient: () => Promise<OAuthClientConfig>,
    private readonly options: AccessTokenProviderOptions = {},
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.retry = options.retry ?? DEFAULT_RETRY;
  }

  async getToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - EXPIRY_MARGIN_MS > this.now()) return this.cached.token;
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  invalidate(token: string): void {
    if (this.cached?.token === token) this.cached = undefined;
  }

  private async refresh(): Promise<string> {
    const client = await this.loadClient();
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: client.refreshToken,
    });

    const payload = await withRetry(
      async () => {
        const res = await this.fetchFn(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (res.ok) return (await res.json()) as unknown;

        const detail = await errorDetail(res);
        if (res.status === 400 && /"error"\s*:\s*"invalid_grant"/.test(detail)) throw new InvalidGrantError();
        throw new HttpError(res.status, 'token_refresh', detail);
      },
      this.retry,
      (err, attempt) => log.warn('Retrying access token refresh', { stage: 'token', attempt, ...errorFields(err) }),
    ).catch((err: unknown) => {
      if (err instanceof InvalidGrantError) {
        log.error(
          'GOOGLE REFRESH TOKEN REJECTED (invalid_grant): it was revoked or has expired. ' +
            'Rerun `npx tsx scripts/google-auth.ts` in backend/ to authorize again. ' +
            'Messages stay in the queue and dead-letter queue until then.',
          { stage: 'token' },
        );
        this.options.onInvalidGrant?.();
      }
      throw err;
    });

    const token = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};
    const accessToken = token['access_token'];
    const expiresIn = token['expires_in'];
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new Error('Token response did not contain an access token');
    }
    const lifetimeMs = typeof expiresIn === 'number' && expiresIn > 0 ? expiresIn * 1000 : 3_600_000;
    this.cached = { token: accessToken, expiresAt: this.now() + lifetimeMs };
    return accessToken;
  }
}
