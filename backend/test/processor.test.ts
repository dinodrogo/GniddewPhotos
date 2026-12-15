import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processMessages, type ProcessorDeps, type QueueMessage } from '../lambda/processor/batch.js';
import { parseGoogleSettings } from '../lambda/processor/config.js';
import { InvalidMessageError, decodeS3Key, parseMessageBody } from '../lambda/processor/events.js';
import {
  BATCH_CREATE_URL,
  GooglePhotosClient,
  UPLOADS_URL,
  UploadSessionGoneError,
  UploadStoppedError,
  alignChunkSize,
  type ByteSource,
} from '../lambda/processor/google.js';
import type { RetryOptions } from '../lambda/processor/http.js';
import { AccessTokenProvider, InvalidGrantError, TOKEN_URL, type AccessTokenSource } from '../lambda/processor/oauth.js';
import { ObjectNotFoundError, type ObjectInfo, type ObjectStatus, type ObjectStore } from '../lambda/processor/s3.js';

const NO_WAIT: RetryOptions = { attempts: 5, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {} };
const SESSION_PREFIX = 'https://upload.example.test/session/';

// Fakes

interface StoredObject {
  data: Uint8Array;
  metadata: Record<string, string>;
  tags: Record<string, string>;
}

class FakeStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  readonly deleted = new Map<string, StoredObject>();
  readonly ranges: [string, number, number][] = [];

  put(key: string, data: Uint8Array, metadata: Record<string, string> = {}, tags: Record<string, string> = {}): void {
    this.objects.set(key, { data, metadata, tags });
  }

  private get(key: string): StoredObject {
    const obj = this.objects.get(key);
    if (!obj) throw new ObjectNotFoundError(key);
    return obj;
  }

  async getStatus(key: string): Promise<string | undefined> {
    return this.get(key).tags['status'];
  }

  async head(key: string): Promise<ObjectInfo> {
    const obj = this.get(key);
    return { size: obj.data.length, metadata: obj.metadata };
  }

  async getRange(key: string, start: number, endInclusive: number): Promise<Uint8Array> {
    this.ranges.push([key, start, endInclusive]);
    return this.get(key).data.slice(start, endInclusive + 1);
  }

  async setStatus(key: string, status: ObjectStatus): Promise<void> {
    this.get(key).tags['status'] = status;
  }

  async delete(key: string): Promise<void> {
    const obj = this.objects.get(key);
    if (obj) this.deleted.set(key, obj);
    this.objects.delete(key);
  }

  status(key: string): string | undefined {
    return (this.objects.get(key) ?? this.deleted.get(key))?.tags['status'];
  }

  exists(key: string): boolean {
    return this.objects.has(key);
  }
}

type ChunkFailure = 'network-after-receive' | 'network' | 503 | 'gone';

interface Session {
  mime: string;
  size: number;
  data: number[];
  token?: string;
}

interface RecordedCall {
  url: string;
  command: string | undefined;
  offset: number | undefined;
  length: number;
  authorization: string | undefined;
  headers: Record<string, string>;
}

interface BatchItemBody {
  description?: string;
  simpleMediaItem: { uploadToken: string; fileName: string };
}

class FakeGoogle {
  readonly sessions = new Map<string, Session>();
  readonly calls: RecordedCall[] = [];
  readonly batchBodies: { albumId: string; newMediaItems: BatchItemBody[] }[] = [];
  readonly uploadedByToken = new Map<string, { mime: string; data: Uint8Array }>();
  /** Consumed one per chunk request; null lets that chunk through. */
  chunkFailures: (ChunkFailure | null)[] = [];
  batchStatuses: number[] = [];
  failingFileNames = new Set<string>();
  reverseResults = false;
  rejectedTokens = new Set<string>();
  granularity = 4;
  private nextId = 1;

  readonly fetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = init?.body;
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(0);
    const command = headers['x-goog-upload-command'];
    const offsetHeader = headers['x-goog-upload-offset'];
    this.calls.push({
      url,
      command,
      offset: offsetHeader === undefined ? undefined : Number(offsetHeader),
      length: bytes.length,
      authorization: headers['authorization'],
      headers,
    });

    const token = headers['authorization']?.replace(/^Bearer /, '');
    if (token === undefined || this.rejectedTokens.has(token)) return new Response('', { status: 401 });

    if (url === UPLOADS_URL) return this.start(headers);
    if (url.startsWith(SESSION_PREFIX)) return this.session(url, command, Number(offsetHeader), bytes);
    if (url === BATCH_CREATE_URL) return this.batchCreate(String(body));
    throw new Error(`Unexpected URL ${url}`);
  });

  private start(headers: Record<string, string>): Response {
    expect(headers['x-goog-upload-command']).toBe('start');
    expect(headers['x-goog-upload-protocol']).toBe('resumable');
    expect(headers['content-length']).toBe('0');
    const url = `${SESSION_PREFIX}${this.nextId++}`;
    this.sessions.set(url, {
      mime: headers['x-goog-upload-content-type'] ?? '',
      size: Number(headers['x-goog-upload-raw-size']),
      data: [],
    });
    return new Response(null, {
      status: 200,
      headers: {
        'X-Goog-Upload-URL': url,
        'X-Goog-Upload-Chunk-Granularity': String(this.granularity),
        'X-Goog-Upload-Status': 'active',
      },
    });
  }

  private session(url: string, command: string | undefined, offset: number, bytes: Uint8Array): Response {
    const session = this.sessions.get(url);
    if (!session) return new Response('', { status: 404 });

    if (command === 'query') {
      const status = session.token ? 'final' : 'active';
      return new Response(session.token ?? '', {
        status: 200,
        headers: { 'X-Goog-Upload-Status': status, 'X-Goog-Upload-Size-Received': String(session.data.length) },
      });
    }

    const failure = this.chunkFailures.shift();
    if (failure === 503) return new Response('busy', { status: 503 });
    if (failure === 'network') throw new TypeError('fetch failed');
    if (failure === 'gone') {
      this.sessions.delete(url);
      return new Response('', { status: 404 });
    }

    if (offset !== session.data.length) return new Response('bad offset', { status: 400 });
    session.data.push(...bytes);
    if (failure === 'network-after-receive') throw new TypeError('fetch failed');

    if (command === 'upload, finalize') {
      expect(session.data.length).toBe(session.size);
      session.token = `token-${this.nextId++}`;
      this.uploadedByToken.set(session.token, { mime: session.mime, data: Uint8Array.from(session.data) });
      return new Response(session.token, { status: 200 });
    }
    expect(command).toBe('upload');
    return new Response(null, { status: 200, headers: { 'X-Goog-Upload-Status': 'active' } });
  }

  private batchCreate(body: string): Response {
    const status = this.batchStatuses.shift();
    if (status !== undefined) return new Response('{}', { status });

    const parsed = JSON.parse(body) as { albumId: string; newMediaItems: BatchItemBody[] };
    this.batchBodies.push(parsed);
    const results = parsed.newMediaItems.map(({ simpleMediaItem: { uploadToken, fileName } }) =>
      this.failingFileNames.has(fileName)
        ? { uploadToken, status: { code: 3, message: 'Failed: There was an error while trying to create this media item.' } }
        : { uploadToken, status: { message: 'Success' }, mediaItem: { id: `media-${uploadToken}` } },
    );
    if (this.reverseResults) results.reverse();
    return Response.json({ newMediaItemResults: results });
  }

  chunkCalls(): RecordedCall[] {
    return this.calls.filter((c) => c.command === 'upload' || c.command === 'upload, finalize');
  }
}

class StaticTokens implements AccessTokenSource {
  current = 'access-1';
  invalidated: string[] = [];
  private counter = 1;

  async getToken(): Promise<string> {
    return this.current;
  }

  invalidate(token: string): void {
    this.invalidated.push(token);
    if (token === this.current) this.current = `access-${++this.counter}`;
  }
}

function sequence(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => i % 251);
}

function sourceOf(data: Uint8Array): ByteSource & { reads: [number, number][] } {
  const reads: [number, number][] = [];
  return {
    size: data.length,
    reads,
    read: async (start, end) => {
      reads.push([start, end]);
      return data.slice(start, end);
    },
  };
}

function s3Event(...keys: string[]): string {
  return JSON.stringify({
    Records: keys.map((key) => ({
      eventName: 'ObjectCreated:Post',
      s3: { bucket: { name: 'bucket' }, object: { key, size: 1 } },
    })),
  });
}

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
const MP4 = (() => {
  const head = [0, 0, 0, 0x18, ...'ftypisom'.split('').map((c) => c.charCodeAt(0)), 0, 0, 2, 0];
  head.push(...'isomiso2'.split('').map((c) => c.charCodeAt(0)));
  return Uint8Array.from([...head, ...sequence(40)]);
})();
const PDF = Uint8Array.from('%PDF-1.7\n%binary'.split('').map((c) => c.charCodeAt(0)));

let consoleOutput: string[] = [];

beforeEach(() => {
  consoleOutput = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleOutput.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});


describe('S3 event parsing', () => {
  it('decodes URL-encoded keys with plus signs for spaces', () => {
    expect(decodeS3Key('uploads/2026-12-15/My+Photo+%281%29%2B.jpg')).toBe('uploads/2026-12-15/My Photo (1)+.jpg');
  });

  it('returns the objects of ObjectCreated records', () => {
    const parsed = parseMessageBody(s3Event('uploads/2026-12-15/a+b.jpg', 'uploads/2026-12-15/c.mov'));
    expect(parsed).toEqual({
      kind: 'objects',
      objects: [
        { bucket: 'bucket', key: 'uploads/2026-12-15/a b.jpg' },
        { bucket: 'bucket', key: 'uploads/2026-12-15/c.mov' },
      ],
    });
  });

  it('ignores the S3 test event', () => {
    const body = JSON.stringify({ Service: 'Amazon S3', Event: 's3:TestEvent', Bucket: 'bucket' });
    expect(parseMessageBody(body)).toEqual({ kind: 'ignore', reason: 'test_event' });
  });

  it('ignores bodies without records', () => {
    expect(parseMessageBody('{}').kind).toBe('ignore');
    expect(parseMessageBody('{"Records":[]}').kind).toBe('ignore');
  });

  it('ignores records that are not ObjectCreated', () => {
    const body = JSON.stringify({
      Records: [{ eventName: 'ObjectRemoved:Delete', s3: { bucket: { name: 'b' }, object: { key: 'uploads/x' } } }],
    });
    expect(parseMessageBody(body).kind).toBe('ignore');
  });

  it('throws for malformed bodies', () => {
    expect(() => parseMessageBody('not json')).toThrow(InvalidMessageError);
    expect(() => parseMessageBody('{"Records":[{"s3":{}}]}')).toThrow(InvalidMessageError);
    expect(() => parseMessageBody(s3Event('uploads/%E0%A4%A.jpg'))).toThrow(InvalidMessageError);
  });
});

describe('Google settings', () => {
  it('requires every field', () => {
    const full = { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', albumId: 'album' };
    expect(parseGoogleSettings(JSON.stringify(full))).toEqual(full);
    expect(() => parseGoogleSettings(JSON.stringify({ ...full, albumId: '' }))).toThrow(/albumId/);
    expect(() => parseGoogleSettings('nope')).toThrow(/JSON/);
  });
});

describe('resumable upload', () => {
  function client(google: FakeGoogle, tokens: AccessTokenSource = new StaticTokens(), chunkBytes = 10) {
    return new GooglePhotosClient({ tokens, fetch: google.fetch, chunkBytes, retry: NO_WAIT });
  }

  it('rounds the chunk size down to the granularity', () => {
    expect(alignChunkSize(16 * 1024 * 1024, 262_144)).toBe(16 * 1024 * 1024);
    expect(alignChunkSize(10, 4)).toBe(8);
    expect(alignChunkSize(3, 4)).toBe(4);
  });

  it('uploads in granularity-aligned chunks and finalizes on the last one', async () => {
    const google = new FakeGoogle();
    const data = sequence(20);
    const source = sourceOf(data);

    const token = await client(google).upload(source, { mimeType: 'video/mp4' });

    const start = google.calls[0];
    expect(start.url).toBe(UPLOADS_URL);
    expect(start.headers['x-goog-upload-content-type']).toBe('video/mp4');
    expect(start.headers['x-goog-upload-raw-size']).toBe('20');
    expect(start.authorization).toBe('Bearer access-1');

    expect(google.chunkCalls().map((c) => [c.command, c.offset, c.length])).toEqual([
      ['upload', 0, 8],
      ['upload', 8, 8],
      ['upload, finalize', 16, 4],
    ]);
    expect(source.reads).toEqual([
      [0, 8],
      [8, 16],
      [16, 20],
    ]);
    expect(google.uploadedByToken.get(token)).toEqual({ mime: 'video/mp4', data });
  });

  it('sends a tiny file as a single finalize chunk', async () => {
    const google = new FakeGoogle();
    const token = await client(google).upload(sourceOf(sequence(3)), { mimeType: 'image/jpeg' });
    expect(google.chunkCalls().map((c) => [c.command, c.offset, c.length])).toEqual([['upload, finalize', 0, 3]]);
    expect(google.uploadedByToken.get(token)?.data).toEqual(sequence(3));
  });

  it('sends a zero-byte file as an empty finalize chunk without reading the source', async () => {
    const google = new FakeGoogle();
    const source = sourceOf(new Uint8Array(0));
    await client(google).upload(source, { mimeType: 'image/jpeg' });
    expect(google.chunkCalls().map((c) => [c.command, c.offset, c.length])).toEqual([['upload, finalize', 0, 0]]);
    expect(source.reads).toEqual([]);
  });

  it('queries the session after a lost response and resumes from the reported offset', async () => {
    const google = new FakeGoogle();
    google.chunkFailures = [503, 'network-after-receive'];
    const data = sequence(20);

    const token = await client(google).upload(sourceOf(data), { mimeType: 'video/mp4' });

    expect(google.calls.map((c) => [c.command, c.offset])).toEqual([
      ['start', undefined],
      ['upload', 0],
      ['query', undefined],
      ['upload', 0],
      ['query', undefined],
      ['upload', 8],
      ['upload, finalize', 16],
    ]);
    expect(google.uploadedByToken.get(token)?.data).toEqual(data);
  });

  it('resumes after a plain network error at the same offset', async () => {
    const google = new FakeGoogle();
    google.chunkFailures = ['network'];
    const data = sequence(12);
    const token = await client(google).upload(sourceOf(data), { mimeType: 'video/mp4' });
    expect(google.chunkCalls().map((c) => c.offset)).toEqual([0, 0, 8]);
    expect(google.uploadedByToken.get(token)?.data).toEqual(data);
  });

  it('gives up on a chunk after the retry budget', async () => {
    const google = new FakeGoogle();
    google.chunkFailures = [503, 503, 503, 503, 503];
    await expect(client(google).upload(sourceOf(sequence(12)), { mimeType: 'video/mp4' })).rejects.toThrow(/HTTP 503/);
    expect(google.chunkCalls()).toHaveLength(5);
  });

  it('restarts the whole upload once when the session is gone', async () => {
    const google = new FakeGoogle();
    google.chunkFailures = [null, 'gone'];
    const data = sequence(12);

    const token = await client(google).upload(sourceOf(data), { mimeType: 'video/mp4' });
    expect(google.calls.filter((c) => c.command === 'start')).toHaveLength(2);
    expect(google.uploadedByToken.get(token)?.data).toEqual(data);
  });

  it('fails when the restarted session is lost too', async () => {
    const google = new FakeGoogle();
    google.chunkFailures = ['gone', 'gone'];
    await expect(client(google).upload(sourceOf(sequence(5)), { mimeType: 'image/png' })).rejects.toBeInstanceOf(
      UploadSessionGoneError,
    );
    expect(google.calls.filter((c) => c.command === 'start')).toHaveLength(2);
  });

  it('refreshes the access token once on 401', async () => {
    const google = new FakeGoogle();
    google.rejectedTokens.add('access-1');
    const tokens = new StaticTokens();

    await client(google, tokens).upload(sourceOf(sequence(3)), { mimeType: 'image/jpeg' });

    expect(tokens.invalidated).toEqual(['access-1']);
    expect(google.calls.map((c) => c.authorization)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
      'Bearer access-2',
    ]);
  });

  it('stops between chunks when asked to', async () => {
    const google = new FakeGoogle();
    let chunks = 0;
    const shouldStop = () => chunks++ >= 1;
    await expect(
      client(google).upload(sourceOf(sequence(20)), { mimeType: 'video/mp4', shouldStop }),
    ).rejects.toBeInstanceOf(UploadStoppedError);
    expect(google.chunkCalls()).toHaveLength(1);
  });
});

describe('batchCreate', () => {
  const items = [
    { uploadToken: 't1', fileName: 'a.jpg', description: 'Uploaded by Ana' },
    { uploadToken: 't2', fileName: 'bad.jpg' },
    { uploadToken: 't3', fileName: 'c.jpg' },
  ];

  it('maps per-item results by upload token', async () => {
    const google = new FakeGoogle();
    google.failingFileNames.add('bad.jpg');
    google.reverseResults = true;
    const photos = new GooglePhotosClient({ tokens: new StaticTokens(), fetch: google.fetch, retry: NO_WAIT });

    const results = await photos.batchCreate('album-1', items);

    expect(results).toEqual([
      { ok: true, mediaItemId: 'media-t1' },
      { ok: false, code: 3, message: expect.stringContaining('Failed') },
      { ok: true, mediaItemId: 'media-t3' },
    ]);
    expect(google.batchBodies[0]).toEqual({
      albumId: 'album-1',
      newMediaItems: [
        { description: 'Uploaded by Ana', simpleMediaItem: { uploadToken: 't1', fileName: 'a.jpg' } },
        { simpleMediaItem: { uploadToken: 't2', fileName: 'bad.jpg' } },
        { simpleMediaItem: { uploadToken: 't3', fileName: 'c.jpg' } },
      ],
    });
  });

  it('retries the request on 5xx and 429', async () => {
    const google = new FakeGoogle();
    google.batchStatuses = [503, 429];
    const photos = new GooglePhotosClient({ tokens: new StaticTokens(), fetch: google.fetch, retry: NO_WAIT });
    const results = await photos.batchCreate('album-1', items.slice(0, 1));
    expect(results).toEqual([{ ok: true, mediaItemId: 'media-t1' }]);
    expect(google.calls).toHaveLength(3);
  });

  it('does not retry other client errors', async () => {
    const google = new FakeGoogle();
    google.batchStatuses = [400];
    const photos = new GooglePhotosClient({ tokens: new StaticTokens(), fetch: google.fetch, retry: NO_WAIT });
    await expect(photos.batchCreate('album-1', items)).rejects.toThrow(/HTTP 400/);
    expect(google.calls).toHaveLength(1);
  });
});

describe('AccessTokenProvider', () => {
  const client = { clientId: 'cid', clientSecret: 'csecret', refreshToken: 'rtoken' };

  it('caches the token until a minute before expiry', async () => {
    let now = 0;
    let issued = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      const params = new URLSearchParams(String(init?.body));
      expect(params.get('grant_type')).toBe('refresh_token');
      expect(params.get('refresh_token')).toBe('rtoken');
      return Response.json({ access_token: `at-${++issued}`, expires_in: 3600, token_type: 'Bearer' });
    });
    const provider = new AccessTokenProvider(async () => client, { fetch: fetchFn, now: () => now, retry: NO_WAIT });

    const [a, b] = await Promise.all([provider.getToken(), provider.getToken()]);
    expect([a, b]).toEqual(['at-1', 'at-1']);
    now = 3_500_000;
    expect(await provider.getToken()).toBe('at-1');
    now = 3_541_000;
    expect(await provider.getToken()).toBe('at-2');
    provider.invalidate('at-2');
    expect(await provider.getToken()).toBe('at-3');
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(fetchFn.mock.calls[0][0]).toBe(TOKEN_URL);
  });

  it('reports invalid_grant loudly and without retrying', async () => {
    const onInvalidGrant = vi.fn();
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 }),
    );
    const provider = new AccessTokenProvider(async () => client, { fetch: fetchFn, retry: NO_WAIT, onInvalidGrant });

    await expect(provider.getToken()).rejects.toBeInstanceOf(InvalidGrantError);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onInvalidGrant).toHaveBeenCalledOnce();
    expect(consoleOutput.join('\n')).toMatch(/invalid_grant.*google-auth/);
  });

  it('retries server errors from the token endpoint', async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 500 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'at', expires_in: 3600 }));
    const provider = new AccessTokenProvider(async () => client, { fetch: fetchFn, retry: NO_WAIT });
    expect(await provider.getToken()).toBe('at');
  });
});

describe('processMessages', () => {
  interface Harness {
    store: FakeStore;
    google: FakeGoogle;
    deps: ProcessorDeps;
    remaining: { ms: number };
  }

  function harness(tokens: AccessTokenSource = new StaticTokens()): Harness {
    const store = new FakeStore();
    const google = new FakeGoogle();
    const remaining = { ms: 15 * 60_000 };
    const deps: ProcessorDeps = {
      bucket: 'bucket',
      limits: { maxImageBytes: 1000, maxVideoBytes: 5000 },
      store,
      photos: new GooglePhotosClient({ tokens, fetch: google.fetch, chunkBytes: 16, retry: NO_WAIT }),
      getAlbumId: async () => 'album-1',
      remainingMs: () => remaining.ms,
    };
    return { store, google, deps, remaining };
  }

  const message = (messageId: string, ...keys: string[]): QueueMessage => ({ messageId, body: s3Event(...keys) });
  const failures = (res: { batchItemFailures: { itemIdentifier: string }[] }) =>
    res.batchItemFailures.map((f) => f.itemIdentifier).sort();

  it('uploads objects, creates media items, then tags and deletes them', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/2026-12-15/a.jpg', JPEG, { 'original-name': encodeURIComponent('Prvi ples č.jpg'), 'guest-name': encodeURIComponent('Ana & Marko') });
    store.put('uploads/2026-12-15/b.mp4', MP4);

    const res = await processMessages(
      [message('m1', 'uploads/2026-12-15/a.jpg'), message('m2', 'uploads/2026-12-15/b.mp4')],
      deps,
    );

    expect(failures(res)).toEqual([]);
    expect(store.status('uploads/2026-12-15/a.jpg')).toBe('done');
    expect(store.status('uploads/2026-12-15/b.mp4')).toBe('done');
    expect(store.exists('uploads/2026-12-15/a.jpg')).toBe(false);
    expect(store.exists('uploads/2026-12-15/b.mp4')).toBe(false);
    expect(google.batchBodies).toHaveLength(1);
    const items = google.batchBodies[0].newMediaItems;
    expect(items.map((i) => [i.simpleMediaItem.fileName, i.description])).toEqual(
      expect.arrayContaining([
        ['Prvi ples č.jpg', 'Uploaded by Ana & Marko'],
        ['b.mp4', undefined],
      ]),
    );
    const mimes = [...google.uploadedByToken.values()].map((u) => u.mime).sort();
    expect(mimes).toEqual(['image/jpeg', 'video/mp4']);

    const logs = consoleOutput.join('\n');
    expect(logs).not.toContain('access-1');
    expect(logs).not.toContain(SESSION_PREFIX);
  });

  it('fails only the messages whose media item creation failed', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/ok.jpg', JPEG);
    store.put('uploads/d/bad.jpg', JPEG, { 'original-name': 'broken.jpg' });
    store.put('uploads/d/other.jpg', JPEG);
    google.failingFileNames.add('broken.jpg');
    google.reverseResults = true;

    const res = await processMessages(
      [
        message('m1', 'uploads/d/ok.jpg'),
        message('m2', 'uploads/d/bad.jpg'),
        message('m3', 'uploads/d/other.jpg', 'uploads/d/ok.jpg'),
      ],
      deps,
    );

    expect(failures(res)).toEqual(['m2']);
    expect(store.status('uploads/d/ok.jpg')).toBe('done');
    expect(store.status('uploads/d/other.jpg')).toBe('done');
    expect(store.status('uploads/d/bad.jpg')).toBeUndefined();
    expect(store.exists('uploads/d/bad.jpg')).toBe(true);
    expect(google.calls.filter((c) => c.command === 'start')).toHaveLength(3);
  });

  it('fails a message when any of its objects fails', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/ok.jpg', JPEG);
    store.put('uploads/d/bad.jpg', JPEG, { 'original-name': 'broken.jpg' });
    google.failingFileNames.add('broken.jpg');

    const res = await processMessages([message('m1', 'uploads/d/ok.jpg', 'uploads/d/bad.jpg')], deps);

    expect(failures(res)).toEqual(['m1']);
    expect(store.status('uploads/d/ok.jpg')).toBe('done');
  });

  it('still succeeds when deleting a processed object fails', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/a.jpg', JPEG);
    store.delete = async () => {
      throw new Error('AccessDenied');
    };

    const res = await processMessages([message('m1', 'uploads/d/a.jpg')], deps);

    expect(failures(res)).toEqual([]);
    expect(store.status('uploads/d/a.jpg')).toBe('done');
    expect(store.exists('uploads/d/a.jpg')).toBe(true);
    expect(google.batchBodies).toHaveLength(1);
  });

  it('skips objects already done or rejected', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/a.jpg', JPEG, {}, { status: 'done' });
    store.put('uploads/d/b.jpg', JPEG, {}, { status: 'rejected' });

    const res = await processMessages([message('m1', 'uploads/d/a.jpg'), message('m2', 'uploads/d/b.jpg')], deps);

    expect(failures(res)).toEqual([]);
    expect(google.calls).toHaveLength(0);
  });

  it('rejects unsupported, empty and oversized files without retrying', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/doc.jpg', PDF);
    store.put('uploads/d/empty.jpg', new Uint8Array(0));
    store.put('uploads/d/huge.jpg', Uint8Array.from([...JPEG, ...new Uint8Array(1000)]));
    store.put('uploads/d/video.mp4', Uint8Array.from([...MP4, ...new Uint8Array(4000)]));

    const res = await processMessages(
      [
        message('m1', 'uploads/d/doc.jpg'),
        message('m2', 'uploads/d/empty.jpg'),
        message('m3', 'uploads/d/huge.jpg'),
        message('m4', 'uploads/d/video.mp4'),
      ],
      deps,
    );

    expect(failures(res)).toEqual([]);
    expect(store.status('uploads/d/doc.jpg')).toBe('rejected');
    expect(store.status('uploads/d/empty.jpg')).toBe('rejected');
    expect(store.status('uploads/d/huge.jpg')).toBe('rejected');
    expect(store.exists('uploads/d/doc.jpg')).toBe(true);
    expect(store.status('uploads/d/video.mp4')).toBe('done');
    expect(store.exists('uploads/d/video.mp4')).toBe(false);
    expect(google.calls.filter((c) => c.command === 'start')).toHaveLength(1);
    expect(store.ranges.filter(([key]) => key === 'uploads/d/empty.jpg')).toEqual([]);
  });

  it('treats a deleted object as processed', async () => {
    const { google, deps } = harness();
    const res = await processMessages([message('m1', 'uploads/d/missing.jpg')], deps);
    expect(failures(res)).toEqual([]);
    expect(google.calls).toHaveLength(0);
  });

  it('ignores test events and keys outside uploads/, fails unreadable messages', async () => {
    const { google, deps } = harness();
    const res = await processMessages(
      [
        { messageId: 'm1', body: JSON.stringify({ Event: 's3:TestEvent' }) },
        message('m2', 'other/x.jpg'),
        { messageId: 'm3', body: '<html>' },
      ],
      deps,
    );
    expect(failures(res)).toEqual(['m3']);
    expect(google.calls).toHaveLength(0);
  });

  it('leaves messages for a retry when too little time remains', async () => {
    const { store, google, deps, remaining } = harness();
    store.put('uploads/d/a.jpg', JPEG);
    remaining.ms = 100_000;
    const res = await processMessages([message('m1', 'uploads/d/a.jpg')], deps);
    expect(failures(res)).toEqual(['m1']);
    expect(google.calls).toHaveLength(0);
    expect(store.status('uploads/d/a.jpg')).toBeUndefined();
  });

  it('fails every message when the refresh token is rejected', async () => {
    const tokenFetch = vi.fn<typeof fetch>(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const tokens = new AccessTokenProvider(
      async () => ({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }),
      { fetch: tokenFetch, retry: NO_WAIT },
    );
    const { store, deps } = harness(tokens);
    store.put('uploads/d/a.jpg', JPEG);
    store.put('uploads/d/b.jpg', JPEG);
    store.put('uploads/d/c.jpg', JPEG);

    const res = await processMessages(
      [message('m1', 'uploads/d/a.jpg'), message('m2', 'uploads/d/b.jpg'), message('m3', 'uploads/d/c.jpg')],
      { ...deps, concurrency: 1 },
    );

    expect(failures(res)).toEqual(['m1', 'm2', 'm3']);
    expect(tokenFetch).toHaveBeenCalledTimes(1);
    expect(store.status('uploads/d/a.jpg')).toBeUndefined();
  });

  it('creates media items in batches of at most 50', async () => {
    const { store, google, deps } = harness();
    const messages: QueueMessage[] = [];
    for (let i = 0; i < 51; i++) {
      store.put(`uploads/d/${i}.jpg`, JPEG);
      messages.push(message(`m${i}`, `uploads/d/${i}.jpg`));
    }
    const res = await processMessages(messages, deps);
    expect(failures(res)).toEqual([]);
    expect(google.batchBodies.map((b) => b.newMediaItems.length)).toEqual([50, 1]);
  });

  it('fails the whole batch when batchCreate keeps failing', async () => {
    const { store, google, deps } = harness();
    store.put('uploads/d/a.jpg', JPEG);
    google.batchStatuses = [500, 500, 500, 500, 500];
    const res = await processMessages([message('m1', 'uploads/d/a.jpg')], deps);
    expect(failures(res)).toEqual(['m1']);
    expect(store.status('uploads/d/a.jpg')).toBeUndefined();
  });
});
