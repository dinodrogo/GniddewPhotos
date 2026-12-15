import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

const send = vi.fn();
const createPresignedPost = vi.fn();
const getSignedUrl = vi.fn();

vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  class FakeS3Client {
    send = send;
  }
  return { ...actual, S3Client: FakeS3Client };
});
vi.mock('@aws-sdk/s3-presigned-post', () => ({ createPresignedPost }));
vi.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl }));

const MIB = 1024 * 1024;
let handler: (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>;

beforeAll(async () => {
  process.env.BUCKET_NAME = 'test-bucket';
  process.env.EVENT_CODE = 'Secret-Code';
  process.env.MAX_IMAGE_BYTES = String(200 * MIB);
  process.env.MAX_VIDEO_BYTES = String(4096 * MIB);
  ({ handler } = await import('../lambda/api/index.js'));
});

beforeEach(() => {
  send.mockReset();
  createPresignedPost.mockReset();
  getSignedUrl.mockReset();
});

function request(path: string, body: unknown, method = 'POST'): APIGatewayProxyEventV2 {
  return {
    rawPath: path,
    body: JSON.stringify(body),
    isBase64Encoded: false,
    requestContext: { http: { method } },
  } as unknown as APIGatewayProxyEventV2;
}

async function call(path: string, body: unknown) {
  const res = await handler(request(path, body));
  return { status: res.statusCode, body: JSON.parse(res.body ?? '{}') as Record<string, unknown> };
}

const code = 'secret-code';

describe('api handler', () => {
  it('rejects a wrong event code', async () => {
    const res = await call('/verify', { code: 'nope' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('invalid_code');
  });

  it('accepts the code case-insensitively and returns limits', async () => {
    const res = await call('/verify', { code: '  SECRET-CODE ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, maxImageBytes: 200 * MIB, maxVideoBytes: 4096 * MIB });
  });

  it('returns not_found for unknown routes and non-POST methods', async () => {
    expect((await call('/nope', { code })).status).toBe(404);
    const res = await handler(request('/verify', { code }, 'GET'));
    expect(res.statusCode).toBe(404);
  });

  it('rejects malformed bodies', async () => {
    const res = await handler({ ...request('/verify', {}), body: '{not json' });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    [{ fileName: 'a.pdf', contentType: 'application/pdf', size: 10 }, 415, 'unsupported_type'],
    [{ fileName: 'a.exe', contentType: 'image/jpeg', size: 10 }, 415, 'extension_mismatch'],
    [{ fileName: 'a.mov', contentType: 'image/jpeg', size: 10 }, 415, 'extension_mismatch'],
    [{ fileName: 'a.jpg', contentType: 'image/jpeg', size: 0 }, 400, 'empty_file'],
    [{ fileName: 'a.jpg', contentType: 'image/jpeg', size: 201 * MIB }, 413, 'file_too_large'],
    [{ fileName: 'a.mp4', contentType: 'video/mp4', size: 4097 * MIB }, 413, 'file_too_large'],
    [{ fileName: 'a.jpg', contentType: 'image/jpeg', size: '10' }, 400, 'invalid_request'],
  ])('rejects invalid upload %j', async (file, status, error) => {
    const res = await call('/uploads', { code, ...file });
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(error);
    expect(createPresignedPost).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('returns a presigned POST locked to type, size and metadata for small files', async () => {
    createPresignedPost.mockResolvedValue({ url: 'https://s3.example', fields: { key: 'k', Policy: 'p' } });
    const res = await call('/uploads', { code, fileName: 'IMG_1.HEIC', contentType: 'image/heic', size: 1234, guestName: '  Ana  ' });

    expect(res.status).toBe(200);
    expect(res.body.method).toBe('post');
    expect(res.body.key).toMatch(/^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.heic$/);

    const params = createPresignedPost.mock.calls[0][1];
    expect(params.Bucket).toBe('test-bucket');
    expect(params.Key).toBe(res.body.key);
    expect(params.Fields).toEqual({
      'Content-Type': 'image/heic',
      'x-amz-meta-original-name': 'IMG_1.HEIC',
      'x-amz-meta-guest-name': 'Ana',
    });
    expect(params.Conditions).toContainEqual(['content-length-range', 1, 200 * MIB]);
    expect(params.Conditions).toContainEqual({ 'Content-Type': 'image/heic' });
  });

  it('starts a multipart upload for large files', async () => {
    send.mockResolvedValue({ UploadId: 'up-1' });
    const size = 1000 * MIB;
    const res = await call('/uploads', { code, fileName: 'clip.mov', contentType: 'video/quicktime', size });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ method: 'multipart', uploadId: 'up-1', partSize: 16 * MIB, partCount: Math.ceil(size / (16 * MIB)) });
    expect(res.body.key).toMatch(/\.mov$/);
    const input = send.mock.calls[0][0].input;
    expect(input).toMatchObject({ Bucket: 'test-bucket', ContentType: 'video/quicktime', Metadata: { 'original-name': 'clip.mov' } });
  });

  const key = 'uploads/2026-12-15/123e4567-e89b-12d3-a456-426614174000.mov';

  it('signs part URLs only for well-formed keys', async () => {
    getSignedUrl.mockImplementation(async (_client: unknown, command: { input: { PartNumber: number } }) => `https://part/${command.input.PartNumber}`);
    const ok = await call('/uploads/parts', { code, key, uploadId: 'up-1', partNumbers: [1, 2, 2] });
    expect(ok.status).toBe(200);
    expect(ok.body.urls).toEqual([
      { partNumber: 1, url: 'https://part/1' },
      { partNumber: 2, url: 'https://part/2' },
    ]);

    const badKey = await call('/uploads/parts', { code, key: 'other/../secret.txt', uploadId: 'up-1', partNumbers: [1] });
    expect(badKey.status).toBe(400);

    const tooMany = await call('/uploads/parts', { code, key, uploadId: 'up-1', partNumbers: Array.from({ length: 51 }, (_, i) => i + 1) });
    expect(tooMany.status).toBe(400);
  });

  it('completes a multipart upload within the size limit', async () => {
    send.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'ListPartsCommand') return { Parts: [{ Size: 16 * MIB }, { Size: 1000 }], IsTruncated: false };
      return {};
    });
    const res = await call('/uploads/complete', {
      code,
      key,
      uploadId: 'up-1',
      parts: [
        { partNumber: 2, etag: '"b"' },
        { partNumber: 1, etag: '"a"' },
      ],
    });
    expect(res.status).toBe(200);
    const complete = send.mock.calls.map((c) => c[0]).find((c) => c.constructor.name === 'CompleteMultipartUploadCommand');
    expect(complete.input.MultipartUpload.Parts).toEqual([
      { PartNumber: 1, ETag: '"a"' },
      { PartNumber: 2, ETag: '"b"' },
    ]);
  });

  it('aborts a multipart upload that grew past the limit', async () => {
    send.mockImplementation(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'ListPartsCommand') return { Parts: [{ Size: 4097 * MIB }], IsTruncated: false };
      return {};
    });
    const res = await call('/uploads/complete', { code, key, uploadId: 'up-1', parts: [{ partNumber: 1, etag: '"a"' }] });
    expect(res.status).toBe(413);
    const names = send.mock.calls.map((c) => c[0].constructor.name);
    expect(names).toContain('AbortMultipartUploadCommand');
    expect(names).not.toContain('CompleteMultipartUploadCommand');
  });

  it('treats aborting an unknown upload as success', async () => {
    send.mockRejectedValue(Object.assign(new Error('gone'), { name: 'NoSuchUpload' }));
    const res = await call('/uploads/abort', { code, key, uploadId: 'up-1' });
    expect(res.status).toBe(200);
  });
});
