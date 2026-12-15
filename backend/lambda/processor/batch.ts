import type { SQSBatchResponse } from 'aws-lambda';
import { SNIFF_BYTES, maxBytesFor, sniffMediaType, type SizeLimits } from '../shared/media.js';
import { InvalidMessageError, parseMessageBody, type ParsedMessage } from './events.js';
import {
  MAX_BATCH_CREATE_ITEMS,
  type ByteSource,
  type MediaItemResult,
  type NewMediaItem,
  type UploadOptions,
} from './google.js';
import { errorFields, log, type LogFields } from './log.js';
import { InvalidGrantError } from './oauth.js';
import { ObjectNotFoundError, readMetadata, type ObjectStore } from './s3.js';

export const UPLOAD_PREFIX = 'uploads/';
export const START_MIN_REMAINING_MS = 120_000;
/** A running upload stops between chunks below this, leaving time for batchCreate and tagging. */
export const CHUNK_MIN_REMAINING_MS = 45_000;
const MAX_DESCRIPTION_LENGTH = 1000;
const MAX_FILE_NAME_LENGTH = 255;

export interface PhotosService {
  upload(source: ByteSource, options: UploadOptions): Promise<string>;
  batchCreate(albumId: string, items: readonly NewMediaItem[]): Promise<MediaItemResult[]>;
}

export interface ProcessorDeps {
  bucket: string;
  limits: SizeLimits;
  store: ObjectStore;
  photos: PhotosService;
  getAlbumId: () => Promise<string>;
  remainingMs: () => number;
  concurrency?: number;
}

export interface QueueMessage {
  messageId: string;
  body: string;
}

interface ObjectTask {
  key: string;
  messageIds: Set<string>;
}

interface UploadedObject {
  task: ObjectTask;
  item: NewMediaItem;
}

type ObjectOutcome = { kind: 'finished' } | { kind: 'uploaded'; item: NewMediaItem };

export async function processMessages(
  messages: readonly QueueMessage[],
  deps: ProcessorDeps,
): Promise<SQSBatchResponse> {
  const failed = new Set<string>();
  const failTask = (task: ObjectTask) => task.messageIds.forEach((id) => failed.add(id));

  const tasks = collectTasks(messages, deps.bucket, failed);
  const uploaded: UploadedObject[] = [];
  let authBroken = false;

  await forEachLimited(tasks, deps.concurrency ?? 2, async (task) => {
    if (authBroken) {
      failTask(task);
      return;
    }
    if (deps.remainingMs() < START_MIN_REMAINING_MS) {
      log.warn('Not enough time left to start, leaving for a retry', { key: task.key, stage: 'schedule' });
      failTask(task);
      return;
    }

    const progress = { stage: 'start' };
    try {
      const outcome = await processObject(task.key, deps, progress);
      if (outcome.kind === 'uploaded') uploaded.push({ task, item: outcome.item });
    } catch (err) {
      if (err instanceof InvalidGrantError) authBroken = true;
      log.error('Processing failed', { key: task.key, stage: progress.stage, ...errorFields(err) });
      failTask(task);
    }
  });

  await createMediaItems(uploaded, deps, failTask);

  return { batchItemFailures: [...failed].map((itemIdentifier) => ({ itemIdentifier })) };
}

function collectTasks(messages: readonly QueueMessage[], bucket: string, failed: Set<string>): ObjectTask[] {
  const byKey = new Map<string, ObjectTask>();
  for (const message of messages) {
    let parsed: ParsedMessage;
    try {
      parsed = parseMessageBody(message.body);
    } catch (err) {
      const level = err instanceof InvalidMessageError ? 'warn' : 'error';
      log[level]('Unreadable message', { messageId: message.messageId, stage: 'parse', ...errorFields(err) });
      failed.add(message.messageId);
      continue;
    }

    if (parsed.kind === 'ignore') {
      log.info('Ignoring message', { messageId: message.messageId, reason: parsed.reason, stage: 'parse' });
      continue;
    }

    for (const { bucket: objectBucket, key } of parsed.objects) {
      if (objectBucket !== bucket || !key.startsWith(UPLOAD_PREFIX)) {
        log.warn('Ignoring object outside the upload prefix', { bucket: objectBucket, key, stage: 'parse' });
        continue;
      }
      const task = byKey.get(key) ?? { key, messageIds: new Set<string>() };
      task.messageIds.add(message.messageId);
      byKey.set(key, task);
    }
  }
  return [...byKey.values()];
}

async function processObject(key: string, deps: ProcessorDeps, progress: { stage: string }): Promise<ObjectOutcome> {
  const { store } = deps;
  try {
    progress.stage = 'check_status';
    const status = await store.getStatus(key);
    if (status === 'done' || status === 'rejected') {
      log.info('Already processed', { key, status, stage: progress.stage });
      return { kind: 'finished' };
    }

    progress.stage = 'head';
    const info = await store.head(key);
    const fields: LogFields = { key, size: info.size };

    progress.stage = 'validate';
    if (info.size === 0) return await reject(store, key, 'empty_file', fields);

    const head = await store.getRange(key, 0, Math.min(SNIFF_BYTES, info.size) - 1);
    const type = sniffMediaType(head);
    if (!type) return await reject(store, key, 'unsupported_type', fields);

    fields['mime'] = type.mime;
    const limit = maxBytesFor(type.kind, deps.limits);
    if (info.size > limit) return await reject(store, key, 'file_too_large', { ...fields, limit });

    progress.stage = 'upload';
    log.info('Uploading to Google Photos', { ...fields, stage: progress.stage });
    const uploadToken = await deps.photos.upload(
      { size: info.size, read: (start, end) => store.getRange(key, start, end - 1) },
      {
        mimeType: type.mime,
        shouldStop: () => deps.remainingMs() < CHUNK_MIN_REMAINING_MS,
        logFields: { key },
      },
    );

    const guestName = readMetadata(info.metadata, 'guest-name');
    return {
      kind: 'uploaded',
      item: {
        uploadToken,
        fileName: mediaFileName(readMetadata(info.metadata, 'original-name'), key),
        ...(guestName ? { description: `Uploaded by ${guestName}`.slice(0, MAX_DESCRIPTION_LENGTH) } : {}),
      },
    };
  } catch (err) {
    if (err instanceof ObjectNotFoundError) {
      log.info('Object no longer exists', { key, stage: progress.stage });
      return { kind: 'finished' };
    }
    throw err;
  }
}

async function reject(store: ObjectStore, key: string, reason: string, fields: LogFields): Promise<ObjectOutcome> {
  await store.setStatus(key, 'rejected');
  log.warn('Rejected upload', { ...fields, reason, stage: 'validate' });
  return { kind: 'finished' };
}

export function mediaFileName(originalName: string | undefined, key: string): string {
  const clean = (name: string) =>
    (name.split(/[\\/]/).pop() ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, MAX_FILE_NAME_LENGTH);
  return (originalName && clean(originalName)) || clean(key);
}

async function createMediaItems(
  uploaded: readonly UploadedObject[],
  deps: ProcessorDeps,
  failTask: (task: ObjectTask) => void,
): Promise<void> {
  if (uploaded.length === 0) return;

  let albumId: string;
  try {
    albumId = await deps.getAlbumId();
  } catch (err) {
    log.error('Could not load the album id', { stage: 'batch_create', ...errorFields(err) });
    uploaded.forEach(({ task }) => failTask(task));
    return;
  }

  for (let i = 0; i < uploaded.length; i += MAX_BATCH_CREATE_ITEMS) {
    const chunk = uploaded.slice(i, i + MAX_BATCH_CREATE_ITEMS);
    let results: MediaItemResult[];
    try {
      results = await deps.photos.batchCreate(albumId, chunk.map(({ item }) => item));
    } catch (err) {
      log.error('batchCreate failed', { stage: 'batch_create', count: chunk.length, ...errorFields(err) });
      chunk.forEach(({ task }) => failTask(task));
      continue;
    }

    for (const [index, { task }] of chunk.entries()) {
      const result = results[index];
      if (!result?.ok) {
        log.error('Media item creation failed', {
          key: task.key,
          stage: 'batch_create',
          code: result?.code,
          error: result?.message ?? 'No result',
        });
        failTask(task);
        continue;
      }

      log.info('Added to Google Photos', { key: task.key, mediaItemId: result.mediaItemId, stage: 'batch_create' });
      // The item already exists in Google Photos, so failures here are logged rather than retried.
      // The done tag lets the bucket lifecycle rule remove the object if the delete fails.
      try {
        await deps.store.setStatus(task.key, 'done');
        await deps.store.delete(task.key);
      } catch (err) {
        log.error('Could not remove the processed object', { key: task.key, stage: 'cleanup', ...errorFields(err) });
      }
    }
  }
}

async function forEachLimited<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
