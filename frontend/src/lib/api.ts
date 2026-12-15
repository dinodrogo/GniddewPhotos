import { HttpError, NetworkError } from './errors';
import type { SizeLimits } from './media';

export interface PostUpload {
  method: 'post';
  key: string;
  url: string;
  fields: Record<string, string>;
}

export interface MultipartUpload {
  method: 'multipart';
  key: string;
  uploadId: string;
  partSize: number;
  partCount: number;
}

export type StartedUpload = PostUpload | MultipartUpload;

export interface StartUploadRequest {
  fileName: string;
  contentType: string;
  size: number;
  guestName?: string;
}

export interface PartUrl {
  partNumber: number;
  url: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(obj: Json, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string') throw new Error(`Invalid API response: ${key}`);
  return value;
}

function int(obj: Json, key: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid API response: ${key}`);
  }
  return value;
}

function parseStartedUpload(body: Json): StartedUpload {
  if (body.method === 'post') {
    const fields = body.fields;
    if (!isObject(fields)) throw new Error('Invalid API response: fields');
    const stringFields: Record<string, string> = {};
    for (const [name, value] of Object.entries(fields)) {
      if (typeof value !== 'string') throw new Error('Invalid API response: fields');
      stringFields[name] = value;
    }
    return { method: 'post', key: str(body, 'key'), url: str(body, 'url'), fields: stringFields };
  }
  if (body.method === 'multipart') {
    return {
      method: 'multipart',
      key: str(body, 'key'),
      uploadId: str(body, 'uploadId'),
      partSize: int(body, 'partSize'),
      partCount: int(body, 'partCount'),
    };
  }
  throw new Error('Invalid API response: method');
}

function parsePartUrls(body: Json): PartUrl[] {
  const urls = body.urls;
  if (!Array.isArray(urls)) throw new Error('Invalid API response: urls');
  return urls.map((entry: unknown) => {
    if (!isObject(entry)) throw new Error('Invalid API response: urls');
    return { partNumber: int(entry, 'partNumber'), url: str(entry, 'url') };
  });
}

export class Api {
  private readonly baseUrl: string;
  private readonly code: string;

  constructor(baseUrl: string, code: string) {
    this.baseUrl = baseUrl;
    this.code = code;
  }

  async verify(): Promise<SizeLimits> {
    const body = await this.post('/verify', {});
    return { maxImageBytes: int(body, 'maxImageBytes'), maxVideoBytes: int(body, 'maxVideoBytes') };
  }

  async startUpload(request: StartUploadRequest): Promise<StartedUpload> {
    return parseStartedUpload(await this.post('/uploads', { ...request }));
  }

  async presignParts(key: string, uploadId: string, partNumbers: number[]): Promise<PartUrl[]> {
    return parsePartUrls(await this.post('/uploads/parts', { key, uploadId, partNumbers }));
  }

  async completeUpload(key: string, uploadId: string, parts: CompletedPart[]): Promise<void> {
    await this.post('/uploads/complete', { key, uploadId, parts });
  }

  async abortUpload(key: string, uploadId: string): Promise<void> {
    await this.post('/uploads/abort', { key, uploadId });
  }

  private async post(path: string, payload: Json): Promise<Json> {
    let response: Response;
    try {
      response = await fetch(this.baseUrl + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: this.code, ...payload }),
      });
    } catch {
      throw new NetworkError();
    }

    let body: unknown = undefined;
    try {
      body = await response.json();
    } catch {
      if (response.ok) throw new HttpError(502, 'server_error', 'Response was not JSON');
    }

    if (!response.ok) {
      const errorCode = isObject(body) && typeof body.error === 'string' ? body.error : undefined;
      const message = isObject(body) && typeof body.message === 'string' ? body.message : undefined;
      throw new HttpError(response.status, errorCode, message);
    }
    if (!isObject(body)) throw new HttpError(502, 'server_error', 'Response was not a JSON object');
    return body;
  }
}
