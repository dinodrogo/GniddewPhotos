import {
  DeleteObjectCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  PutObjectTaggingCommand,
  type S3Client,
  type Tag,
} from '@aws-sdk/client-s3';

export const STATUS_TAG = 'status';
export type ObjectStatus = 'done' | 'rejected';

export interface ObjectInfo {
  size: number;
  metadata: Record<string, string>;
}

/** The S3 operations the processor needs. Every method throws ObjectNotFoundError for a missing object. */
export interface ObjectStore {
  getStatus(key: string): Promise<string | undefined>;
  head(key: string): Promise<ObjectInfo>;
  /** Returns bytes [start, endInclusive]. */
  getRange(key: string, start: number, endInclusive: number): Promise<Uint8Array>;
  setStatus(key: string, status: ObjectStatus): Promise<void>;
  delete(key: string): Promise<void>;
}

export class ObjectNotFoundError extends Error {
  override readonly name = 'ObjectNotFoundError';
  constructor(readonly key: string) {
    super('Object does not exist');
  }
}

function isNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'NoSuchKey' || err.name === 'NotFound') return true;
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return status === 404;
}

async function mapNotFound<T>(key: string, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (isNotFound(err)) throw new ObjectNotFoundError(key);
    throw err;
  }
}

export function createS3Store(client: S3Client, bucket: string): ObjectStore {
  const getTags = (key: string): Promise<Tag[]> =>
    mapNotFound(key, async () => {
      const res = await client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key }));
      return res.TagSet ?? [];
    });

  return {
    async getStatus(key) {
      const tags = await getTags(key);
      return tags.find((t) => t.Key === STATUS_TAG)?.Value;
    },

    head: (key) =>
      mapNotFound(key, async () => {
        const res = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return { size: res.ContentLength ?? 0, metadata: res.Metadata ?? {} };
      }),

    getRange: (key, start, endInclusive) =>
      mapNotFound(key, async () => {
        const res = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${endInclusive}` }),
        );
        if (!res.Body) return new Uint8Array(0);
        return res.Body.transformToByteArray();
      }),

    async setStatus(key, status) {
      const others = (await getTags(key)).filter((t) => t.Key !== STATUS_TAG);
      await mapNotFound(key, () =>
        client.send(
          new PutObjectTaggingCommand({
            Bucket: bucket,
            Key: key,
            Tagging: { TagSet: [...others, { Key: STATUS_TAG, Value: status }] },
          }),
        ),
      );
    },

    async delete(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Reads a user metadata value that the API stored encodeURIComponent-encoded. */
export function readMetadata(metadata: Record<string, string>, name: string): string | undefined {
  const raw = metadata[name.toLowerCase()];
  if (raw === undefined) return undefined;
  const value = safeDecode(raw).trim();
  return value === '' ? undefined : value;
}
