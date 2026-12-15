export interface S3ObjectRef {
  bucket: string;
  key: string;
}

export type ParsedMessage = { kind: 'ignore'; reason: string } | { kind: 'objects'; objects: S3ObjectRef[] };

export class InvalidMessageError extends Error {
  override readonly name = 'InvalidMessageError';
}

export function decodeS3Key(key: string): string {
  return decodeURIComponent(key.replace(/\+/g, ' '));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringAt(value: unknown, ...path: string[]): string | undefined {
  let current = value;
  for (const segment of path) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return typeof current === 'string' ? current : undefined;
}

export function parseMessageBody(body: string): ParsedMessage {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new InvalidMessageError('Message body is not JSON');
  }
  if (!isRecord(payload)) throw new InvalidMessageError('Message body is not an object');

  if (payload['Event'] === 's3:TestEvent') return { kind: 'ignore', reason: 'test_event' };

  const records = payload['Records'];
  if (!Array.isArray(records) || records.length === 0) return { kind: 'ignore', reason: 'no_records' };

  const objects: S3ObjectRef[] = [];
  for (const record of records) {
    const eventName = stringAt(record, 'eventName');
    if (eventName !== undefined && !eventName.startsWith('ObjectCreated:')) continue;

    const bucket = stringAt(record, 's3', 'bucket', 'name');
    const rawKey = stringAt(record, 's3', 'object', 'key');
    if (bucket === undefined || rawKey === undefined) {
      throw new InvalidMessageError('S3 record is missing the bucket name or object key');
    }

    let key: string;
    try {
      key = decodeS3Key(rawKey);
    } catch {
      throw new InvalidMessageError('S3 object key is not valid URL encoding');
    }
    objects.push({ bucket, key });
  }

  if (objects.length === 0) return { kind: 'ignore', reason: 'no_object_created_records' };
  return { kind: 'objects', objects };
}
