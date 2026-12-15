import type { Api, CompletedPart, MultipartUpload, PartUrl, PostUpload } from './api';
import { HttpError } from './errors';
import { withRetry } from './retry';
import { sendXhr } from './xhr';

const PART_CONCURRENCY = 3;
const MAX_PARTS_PER_PRESIGN = 50;

export type ProgressReporter = (slot: number, loaded: number) => void;

export async function uploadPost(file: File, upload: PostUpload, onProgress: ProgressReporter): Promise<void> {
  await withRetry(async () => {
    onProgress(0, 0);
    const form = new FormData();
    for (const [name, value] of Object.entries(upload.fields)) form.append(name, value);
    form.append('file', file);
    await sendXhr({
      method: 'POST',
      url: upload.url,
      body: form,
      // The multipart body is slightly larger than the file because of the fields.
      onProgress: (loaded) => onProgress(0, Math.min(loaded, file.size)),
    });
    onProgress(0, file.size);
  });
}

class PartUrlCache {
  private readonly urls = new Map<number, string>();
  private readonly loading = new Map<number, Promise<void>>();
  private readonly fetchUrls: (partNumbers: number[]) => Promise<PartUrl[]>;
  private readonly partCount: number;

  constructor(fetchUrls: (partNumbers: number[]) => Promise<PartUrl[]>, partCount: number) {
    this.fetchUrls = fetchUrls;
    this.partCount = partCount;
  }

  async get(partNumber: number): Promise<string> {
    const cached = this.urls.get(partNumber);
    if (cached) return cached;

    await (this.loading.get(partNumber) ?? this.load(this.batchFrom(partNumber)));

    const url = this.urls.get(partNumber);
    if (!url) throw new Error(`No presigned URL returned for part ${partNumber}`);
    return url;
  }

  forget(partNumber: number): void {
    this.urls.delete(partNumber);
  }

  private batchFrom(first: number): number[] {
    const batch = [first];
    for (let n = first + 1; n <= this.partCount && batch.length < MAX_PARTS_PER_PRESIGN; n++) {
      if (!this.urls.has(n) && !this.loading.has(n)) batch.push(n);
    }
    return batch;
  }

  private load(partNumbers: number[]): Promise<void> {
    const request = withRetry(() => this.fetchUrls(partNumbers))
      .then((urls) => {
        for (const { partNumber, url } of urls) this.urls.set(partNumber, url);
      })
      .finally(() => {
        for (const n of partNumbers) this.loading.delete(n);
      });
    for (const n of partNumbers) this.loading.set(n, request);
    return request;
  }
}

export async function uploadMultipart(
  api: Api,
  file: File,
  upload: MultipartUpload,
  onProgress: ProgressReporter,
): Promise<void> {
  const { key, uploadId, partSize, partCount } = upload;
  const urls = new PartUrlCache((numbers) => api.presignParts(key, uploadId, numbers), partCount);
  const parts: CompletedPart[] = [];
  let nextPart = 1;
  let failed = false;

  const uploadPart = async (partNumber: number): Promise<void> => {
    const start = (partNumber - 1) * partSize;
    const blob = file.slice(start, Math.min(start + partSize, file.size));

    const etag = await withRetry(
      async () => {
        onProgress(partNumber, 0);
        const url = await urls.get(partNumber);
        const response = await sendXhr({
          method: 'PUT',
          url,
          body: blob,
          onProgress: (loaded) => onProgress(partNumber, loaded),
        });
        const value = response.header('ETag');
        if (!value) throw new Error('S3 did not expose the ETag header');
        return value;
      },
      (error) => {
        // A 403 on a presigned part URL almost always means it expired: get a fresh one.
        if (error instanceof HttpError && error.status === 403) {
          urls.forget(partNumber);
          return 'retry-now';
        }
        return 'default';
      },
    );

    urls.forget(partNumber);
    onProgress(partNumber, blob.size);
    parts.push({ partNumber, etag });
  };

  const worker = async (): Promise<void> => {
    while (!failed && nextPart <= partCount) {
      const partNumber = nextPart++;
      try {
        await uploadPart(partNumber);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  try {
    const workers = Array.from({ length: Math.min(PART_CONCURRENCY, partCount) }, () => worker());
    const results = await Promise.allSettled(workers);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason as unknown;
    }

    parts.sort((a, b) => a.partNumber - b.partNumber);
    await withRetry(() => api.completeUpload(key, uploadId, parts));
  } catch (error) {
    void api.abortUpload(key, uploadId).catch(() => undefined);
    throw error;
  }
}
