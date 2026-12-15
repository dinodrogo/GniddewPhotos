import {
  DEFAULT_RETRY,
  HttpError,
  backoffDelay,
  discardBody,
  errorDetail,
  isRetryable,
  withRetry,
  type FetchFn,
  type RetryOptions,
} from './http.js';
import { errorFields, log, type LogFields } from './log.js';
import type { AccessTokenSource } from './oauth.js';

export const UPLOADS_URL = 'https://photoslibrary.googleapis.com/v1/uploads';
export const BATCH_CREATE_URL = 'https://photoslibrary.googleapis.com/v1/mediaItems:batchCreate';
export const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024;
export const MAX_BATCH_CREATE_ITEMS = 50;
const DEFAULT_GRANULARITY = 256 * 1024;
const CHUNK_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

export interface ByteSource {
  readonly size: number;
  /** Returns bytes [start, endExclusive). */
  read(start: number, endExclusive: number): Promise<Uint8Array>;
}

export interface UploadOptions {
  mimeType: string;
  /** Checked before every chunk; returning true aborts the upload with UploadStoppedError. */
  shouldStop?: () => boolean;
  logFields?: LogFields;
}

export interface NewMediaItem {
  uploadToken: string;
  fileName: string;
  description?: string;
}

export type MediaItemResult = { ok: true; mediaItemId?: string } | { ok: false; code?: number; message: string };

export class UploadSessionGoneError extends Error {
  override readonly name = 'UploadSessionGoneError';
  constructor() {
    super('The resumable upload session no longer exists');
  }
}

export class UploadStoppedError extends Error {
  override readonly name = 'UploadStoppedError';
  constructor() {
    super('Upload stopped before completion');
  }
}

export interface GooglePhotosClientOptions {
  tokens: AccessTokenSource;
  fetch?: FetchFn;
  chunkBytes?: number;
  retry?: RetryOptions;
}

interface GoogleRequest {
  method: 'POST';
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

interface UploadSession {
  url: string;
  chunkBytes: number;
}

type SessionState =
  | { status: 'active'; received: number }
  | { status: 'final'; uploadToken: string | undefined }
  | { status: 'gone' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Largest multiple of granularity not above target, but at least one granule. */
export function alignChunkSize(target: number, granularity: number): number {
  return Math.max(granularity, Math.floor(target / granularity) * granularity);
}

export class GooglePhotosClient {
  private readonly tokens: AccessTokenSource;
  private readonly fetchFn: FetchFn;
  private readonly chunkBytes: number;
  private readonly retry: RetryOptions;

  constructor(options: GooglePhotosClientOptions) {
    this.tokens = options.tokens;
    this.fetchFn = options.fetch ?? fetch;
    this.chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
    this.retry = options.retry ?? DEFAULT_RETRY;
  }

  async upload(source: ByteSource, options: UploadOptions): Promise<string> {
    try {
      return await this.uploadOnce(source, options);
    } catch (err) {
      if (!(err instanceof UploadSessionGoneError)) throw err;
      log.warn('Upload session lost, restarting the upload', { ...options.logFields, stage: 'upload' });
      return this.uploadOnce(source, options);
    }
  }

  async batchCreate(albumId: string, items: readonly NewMediaItem[]): Promise<MediaItemResult[]> {
    if (items.length === 0) return [];
    if (items.length > MAX_BATCH_CREATE_ITEMS) {
      throw new RangeError(`batchCreate accepts at most ${MAX_BATCH_CREATE_ITEMS} items`);
    }

    const body = JSON.stringify({
      albumId,
      newMediaItems: items.map((item) => ({
        ...(item.description ? { description: item.description } : {}),
        simpleMediaItem: { uploadToken: item.uploadToken, fileName: item.fileName },
      })),
    });

    const payload = await withRetry(
      async () => {
        const res = await this.authorizedFetch(
          BATCH_CREATE_URL,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body },
          REQUEST_TIMEOUT_MS,
        );
        if (!res.ok) throw new HttpError(res.status, 'batch_create', await errorDetail(res));
        return (await res.json()) as unknown;
      },
      this.retry,
      (err, attempt) => log.warn('Retrying batchCreate', { stage: 'batch_create', attempt, ...errorFields(err) }),
    );

    return mapBatchCreateResults(items, payload);
  }

  private async uploadOnce(source: ByteSource, options: UploadOptions): Promise<string> {
    const session = await this.startSession(source.size, options);
    let offset = 0;
    let failures = 0;

    for (;;) {
      if (options.shouldStop?.()) throw new UploadStoppedError();
      const end = Math.min(offset + session.chunkBytes, source.size);
      const last = end === source.size;

      try {
        const token = await this.sendChunk(session.url, source, offset, end, last);
        if (token !== undefined) return token;
        offset = end;
        failures = 0;
      } catch (err) {
        if (err instanceof UploadSessionGoneError) throw err;
        failures++;
        if (!isRetryable(err) || failures >= this.retry.attempts) throw err;

        const delayMs = backoffDelay(failures, this.retry);
        log.warn('Chunk upload failed, resuming', {
          ...options.logFields,
          stage: 'upload_chunk',
          offset,
          attempt: failures,
          delayMs,
          ...errorFields(err),
        });
        await this.retry.sleep(delayMs);

        const state = await this.querySession(session.url);
        if (state.status === 'gone') throw new UploadSessionGoneError();
        if (state.status === 'final') {
          if (state.uploadToken) return state.uploadToken;
          throw new UploadSessionGoneError();
        }
        if (state.received > source.size) throw new UploadSessionGoneError();
        offset = state.received;
      }
    }
  }

  private startSession(size: number, options: UploadOptions): Promise<UploadSession> {
    return withRetry(
      async () => {
        const res = await this.authorizedFetch(
          UPLOADS_URL,
          {
            method: 'POST',
            headers: {
              'Content-Length': '0',
              'X-Goog-Upload-Command': 'start',
              'X-Goog-Upload-Content-Type': options.mimeType,
              'X-Goog-Upload-Protocol': 'resumable',
              'X-Goog-Upload-Raw-Size': String(size),
            },
          },
          REQUEST_TIMEOUT_MS,
        );
        if (!res.ok) throw new HttpError(res.status, 'upload_start', await errorDetail(res));
        await discardBody(res);

        const url = res.headers.get('x-goog-upload-url');
        if (!url) throw new Error('Upload start response had no X-Goog-Upload-URL header');
        const granularity = Number(res.headers.get('x-goog-upload-chunk-granularity'));
        const chunkBytes = alignChunkSize(
          this.chunkBytes,
          Number.isSafeInteger(granularity) && granularity > 0 ? granularity : DEFAULT_GRANULARITY,
        );
        return { url, chunkBytes };
      },
      this.retry,
      (err, attempt) =>
        log.warn('Retrying upload start', { ...options.logFields, stage: 'upload_start', attempt, ...errorFields(err) }),
    );
  }

  /** Sends bytes [offset, end). Returns the upload token for the final chunk, otherwise undefined. */
  private async sendChunk(
    url: string,
    source: ByteSource,
    offset: number,
    end: number,
    last: boolean,
  ): Promise<string | undefined> {
    const body = end > offset ? await source.read(offset, end) : new Uint8Array(0);
    if (body.byteLength !== end - offset) throw new Error('Source returned fewer bytes than requested');

    const res = await this.authorizedFetch(
      url,
      {
        method: 'POST',
        headers: {
          'X-Goog-Upload-Command': last ? 'upload, finalize' : 'upload',
          'X-Goog-Upload-Offset': String(offset),
        },
        body,
      },
      CHUNK_TIMEOUT_MS,
    );

    if (res.status === 404 || res.status === 410) {
      await discardBody(res);
      throw new UploadSessionGoneError();
    }
    if (!res.ok) throw new HttpError(res.status, 'upload_chunk', await errorDetail(res));
    if (!last) {
      await discardBody(res);
      return undefined;
    }

    const token = (await res.text()).trim();
    if (!token) throw new Error('Finalize response had no upload token');
    return token;
  }

  private querySession(url: string): Promise<SessionState> {
    return withRetry(async () => {
      const res = await this.authorizedFetch(
        url,
        { method: 'POST', headers: { 'Content-Length': '0', 'X-Goog-Upload-Command': 'query' } },
        REQUEST_TIMEOUT_MS,
      );
      if (res.status === 404 || res.status === 410) {
        await discardBody(res);
        return { status: 'gone' };
      }
      if (!res.ok) throw new HttpError(res.status, 'upload_query', await errorDetail(res));

      const status = res.headers.get('x-goog-upload-status')?.trim().toLowerCase();
      if (status === 'final') {
        const uploadToken = (await res.text()).trim();
        return { status: 'final', uploadToken: uploadToken || undefined };
      }
      await discardBody(res);
      const received = Number(res.headers.get('x-goog-upload-size-received'));
      if (status !== 'active' || !Number.isSafeInteger(received) || received < 0) return { status: 'gone' };
      return { status: 'active', received };
    }, this.retry);
  }

  private async authorizedFetch(url: string, request: GoogleRequest, timeoutMs: number): Promise<Response> {
    const send = (token: string) =>
      this.fetchFn(url, {
        method: request.method,
        headers: { ...request.headers, Authorization: `Bearer ${token}` },
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs),
      });

    const token = await this.tokens.getToken();
    const res = await send(token);
    if (res.status !== 401) return res;

    await discardBody(res);
    this.tokens.invalidate(token);
    return send(await this.tokens.getToken());
  }
}

function mapBatchCreateResults(items: readonly NewMediaItem[], payload: unknown): MediaItemResult[] {
  const rawResults = isRecord(payload) && Array.isArray(payload['newMediaItemResults']) ? payload['newMediaItemResults'] : [];
  const results: unknown[] = rawResults;

  const byToken = new Map<string, unknown>();
  for (const result of results) {
    if (isRecord(result) && typeof result['uploadToken'] === 'string') byToken.set(result['uploadToken'], result);
  }

  return items.map((item, index): MediaItemResult => {
    const result = byToken.get(item.uploadToken) ?? results[index];
    if (!isRecord(result)) return { ok: false, message: 'No result returned for this item' };

    const status = isRecord(result['status']) ? result['status'] : {};
    const code = typeof status['code'] === 'number' ? status['code'] : 0;
    if (code !== 0) {
      const message = typeof status['message'] === 'string' ? status['message'] : 'Media item creation failed';
      return { ok: false, code, message };
    }
    const mediaItem = isRecord(result['mediaItem']) ? result['mediaItem'] : {};
    const mediaItemId = typeof mediaItem['id'] === 'string' ? mediaItem['id'] : undefined;
    return { ok: true, mediaItemId };
  });
}
