import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
  type Part,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { canonicalExtension, checkDeclaredFile, maxBytesFor, mediaTypeForExtension, type SizeLimits } from '../shared/media.js';

const BUCKET_NAME = requireEnv('BUCKET_NAME');
const EVENT_CODE = requireEnv('EVENT_CODE');
const LIMITS: SizeLimits = {
  maxImageBytes: Number(requireEnv('MAX_IMAGE_BYTES')),
  maxVideoBytes: Number(requireEnv('MAX_VIDEO_BYTES')),
};

const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
const MIN_PART_SIZE = 16 * 1024 * 1024;
const MAX_PARTS = 10_000;
const MAX_PART_URLS_PER_REQUEST = 50;
const POST_URL_TTL_SECONDS = 60 * 60;
const PART_URL_TTL_SECONDS = 60 * 60;
const KEY_PATTERN = /^uploads\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$/;

const s3 = new S3Client({});

type ErrorCode =
  | 'invalid_request'
  | 'invalid_code'
  | 'not_found'
  | 'file_too_large'
  | 'unsupported_type'
  | 'extension_mismatch'
  | 'empty_file'
  | 'server_error';

const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  invalid_code: 403,
  not_found: 404,
  file_too_large: 413,
  unsupported_type: 415,
  extension_mismatch: 415,
  empty_file: 400,
  server_error: 500,
};

const MESSAGES: Record<ErrorCode, string> = {
  invalid_request: 'The request is not valid.',
  invalid_code: 'The event code is not correct.',
  not_found: 'Not found.',
  file_too_large: 'This file is too large.',
  unsupported_type: 'This type of file is not supported.',
  extension_mismatch: 'The file name does not match a supported photo or video type.',
  empty_file: 'This file is empty.',
  server_error: 'Something went wrong. Please try again.',
};

class ApiError extends Error {
  constructor(readonly code: ErrorCode, message?: string) {
    super(message ?? MESSAGES[code]);
  }
}

type Body = Record<string, unknown>;
type Route = (body: Body) => Promise<unknown>;

const routes: Record<string, Route> = {
  '/verify': verify,
  '/uploads': startUpload,
  '/uploads/parts': signParts,
  '/uploads/complete': completeUpload,
  '/uploads/abort': abortUpload,
};

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    if (event.requestContext.http.method !== 'POST') throw new ApiError('not_found');
    const route = routes[event.rawPath];
    if (!route) throw new ApiError('not_found');

    const body = parseBody(event);
    if (!codeMatches(body.code)) throw new ApiError('invalid_code');

    return json(200, await route(body));
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code !== 'invalid_code') console.warn(JSON.stringify({ level: 'warn', path: event.rawPath, error: err.code, detail: err.message }));
      return json(STATUS[err.code], { error: err.code, message: err.message });
    }
    console.error(JSON.stringify({ level: 'error', path: event.rawPath, error: errorMessage(err) }));
    return json(500, { error: 'server_error', message: MESSAGES.server_error });
  }
}

async function verify(): Promise<unknown> {
  return { ok: true, maxImageBytes: LIMITS.maxImageBytes, maxVideoBytes: LIMITS.maxVideoBytes };
}

async function startUpload(body: Body): Promise<unknown> {
  const fileName = requireString(body, 'fileName', 255);
  const contentType = requireString(body, 'contentType', 100).toLowerCase();
  const size = body.size;
  const guestName = optionalString(body, 'guestName', 100);

  if (typeof size !== 'number') throw new ApiError('invalid_request', 'size must be a number.');
  const check = checkDeclaredFile(fileName, contentType, size, LIMITS);
  if (!check.ok) throw new ApiError(check.problem);

  const ext = canonicalExtension(check.type.mime);
  const key = `uploads/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${ext}`;
  const metadata: Record<string, string> = { 'original-name': encodeURIComponent(fileName) };
  if (guestName) metadata['guest-name'] = encodeURIComponent(guestName);

  if (size <= MULTIPART_THRESHOLD) {
    const metaFields = Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`x-amz-meta-${k}`, v]));
    const fields = { 'Content-Type': check.type.mime, ...metaFields };
    const { url, fields: signedFields } = await createPresignedPost(s3, {
      Bucket: BUCKET_NAME,
      Key: key,
      Expires: POST_URL_TTL_SECONDS,
      Fields: fields,
      Conditions: [
        ['content-length-range', 1, maxBytesFor(check.type.kind, LIMITS)],
        ...Object.entries(fields).map(([k, v]) => ({ [k]: v })),
      ],
    });
    return { method: 'post', key, url, fields: signedFields };
  }

  const partSize = Math.max(MIN_PART_SIZE, Math.ceil(size / MAX_PARTS));
  const partCount = Math.ceil(size / partSize);
  const created = await s3.send(
    new CreateMultipartUploadCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      ContentType: check.type.mime,
      Metadata: metadata,
    }),
  );
  if (!created.UploadId) throw new Error('CreateMultipartUpload returned no UploadId');
  return { method: 'multipart', key, uploadId: created.UploadId, partSize, partCount };
}

async function signParts(body: Body): Promise<unknown> {
  const key = requireKey(body);
  const uploadId = requireString(body, 'uploadId', 1024);
  const partNumbers = body.partNumbers;
  if (
    !Array.isArray(partNumbers) ||
    partNumbers.length === 0 ||
    partNumbers.length > MAX_PART_URLS_PER_REQUEST ||
    !partNumbers.every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_PARTS)
  ) {
    throw new ApiError('invalid_request', `partNumbers must be 1 to ${MAX_PART_URLS_PER_REQUEST} integers between 1 and ${MAX_PARTS}.`);
  }

  const urls = await Promise.all(
    [...new Set(partNumbers as number[])].map(async (partNumber) => ({
      partNumber,
      url: await getSignedUrl(s3, new UploadPartCommand({ Bucket: BUCKET_NAME, Key: key, UploadId: uploadId, PartNumber: partNumber }), {
        expiresIn: PART_URL_TTL_SECONDS,
      }),
    })),
  );
  return { urls };
}

async function completeUpload(body: Body): Promise<unknown> {
  const key = requireKey(body);
  const uploadId = requireString(body, 'uploadId', 1024);
  const parts = body.parts;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS) {
    throw new ApiError('invalid_request', 'parts must be a non-empty array.');
  }
  const completed = parts.map((p): Part => {
    const part = p as Body;
    if (!Number.isInteger(part.partNumber) || typeof part.etag !== 'string' || part.etag.length > 200) {
      throw new ApiError('invalid_request', 'Each part needs a partNumber and an etag.');
    }
    return { PartNumber: part.partNumber as number, ETag: part.etag };
  });
  completed.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0));

  await assertUploadedSizeAllowed(key, uploadId);

  await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: completed },
    }),
  );
  return { ok: true, key };
}

async function abortUpload(body: Body): Promise<unknown> {
  const key = requireKey(body);
  const uploadId = requireString(body, 'uploadId', 1024);
  try {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET_NAME, Key: key, UploadId: uploadId }));
  } catch (err) {
    if ((err as { name?: string }).name !== 'NoSuchUpload') throw err;
  }
  return { ok: true };
}

// Presigned part URLs cannot cap their own size, so the total is enforced before completing.
async function assertUploadedSizeAllowed(key: string, uploadId: string): Promise<void> {
  const type = mediaTypeForExtension(key.slice(key.lastIndexOf('.') + 1));
  if (!type) throw new ApiError('invalid_request');
  const limit = maxBytesFor(type.kind, LIMITS);

  let total = 0;
  let marker: string | undefined;
  do {
    let page;
    try {
      page = await s3.send(new ListPartsCommand({ Bucket: BUCKET_NAME, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    } catch (err) {
      if ((err as { name?: string }).name === 'NoSuchUpload') throw new ApiError('invalid_request', 'Unknown upload.');
      throw err;
    }
    for (const part of page.Parts ?? []) total += part.Size ?? 0;
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined;
  } while (marker);

  if (total > limit) {
    await s3.send(new AbortMultipartUploadCommand({ Bucket: BUCKET_NAME, Key: key, UploadId: uploadId }));
    throw new ApiError('file_too_large');
  }
}

function parseBody(event: APIGatewayProxyEventV2): Body {
  if (!event.body || event.body.length > 32_768) throw new ApiError('invalid_request');
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError('invalid_request', 'Body must be JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ApiError('invalid_request');
  return parsed as Body;
}

function codeMatches(code: unknown): boolean {
  if (typeof code !== 'string' || code.length === 0 || code.length > 200) return false;
  const digest = (s: string) => createHash('sha256').update(s.trim().toLowerCase()).digest();
  return timingSafeEqual(digest(code), digest(EVENT_CODE));
}

function requireKey(body: Body): string {
  const key = requireString(body, 'key', 200);
  if (!KEY_PATTERN.test(key)) throw new ApiError('invalid_request', 'Unknown upload key.');
  return key;
}

function requireString(body: Body, field: string, maxLength: number): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    throw new ApiError('invalid_request', `${field} is missing or too long.`);
  }
  return value;
}

function optionalString(body: Body, field: string, maxLength: number): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new ApiError('invalid_request', `${field} must be at most ${maxLength} characters.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify(body),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}
