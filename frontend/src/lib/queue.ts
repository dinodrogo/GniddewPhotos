import type { Api } from './api';
import { HttpError, NetworkError } from './errors';
import type { MediaKind, SizeLimits } from './media';
import { withRetry } from './retry';
import { uploadMultipart, uploadPost, type ProgressReporter } from './transfer';
import { checkFile, uploadFileName, type RejectReason } from './validate';

export type UploadStatus = 'checking' | 'queued' | 'uploading' | 'done' | 'failed' | 'rejected';
export type FailureReason = 'network' | 'server' | 'code';

export interface UploadItem {
  readonly id: number;
  readonly file: File;
  readonly status: UploadStatus;
  readonly bytesSent: number;
  readonly kind?: MediaKind;
  readonly contentType?: string;
  readonly rejectReason?: RejectReason;
  readonly failure?: FailureReason;
}

export interface QueueSummary {
  total: number;
  done: number;
  failed: number;
  rejected: number;
  active: number;
  bytesTotal: number;
  bytesSent: number;
}

export interface QueueOptions {
  api: Api;
  limits: SizeLimits;
  getGuestName: () => string;
}

const FILE_CONCURRENCY = 3;
const PROGRESS_EMIT_MS = 150;
export const MAX_GUEST_NAME = 100;

export class UploadQueue {
  private items: readonly UploadItem[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly options: QueueOptions;
  private running = 0;
  private nextId = 1;
  private emitTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: QueueOptions) {
    this.options = options;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): readonly UploadItem[] => this.items;

  add(files: Iterable<File>): void {
    const added: UploadItem[] = [];
    for (const file of files) added.push({ id: this.nextId++, file, status: 'checking', bytesSent: 0 });
    if (added.length === 0) return;

    this.items = [...this.items, ...added];
    this.emit();
    for (const item of added) void this.check(item);
  }

  retry(id: number): void {
    const item = this.items.find((i) => i.id === id);
    if (item?.status !== 'failed') return;
    this.update(id, { status: 'queued', bytesSent: 0, failure: undefined });
    this.pump();
  }

  retryAllFailed(): void {
    for (const item of this.items) {
      if (item.status === 'failed') this.update(item.id, { status: 'queued', bytesSent: 0, failure: undefined });
    }
    this.pump();
  }

  clearFinished(): void {
    this.items = this.items.filter((i) => i.status !== 'done' && i.status !== 'rejected');
    this.emit();
  }

  private async check(item: UploadItem): Promise<void> {
    const result = await checkFile(item.file, this.options.limits);
    if (result.ok) {
      this.update(item.id, { status: 'queued', contentType: result.contentType, kind: result.kind });
    } else {
      this.update(item.id, { status: 'rejected', rejectReason: result.reason });
    }
    this.pump();
  }

  private pump(): void {
    while (this.running < FILE_CONCURRENCY) {
      const next = this.items.find((i) => i.status === 'queued');
      if (!next) return;
      this.running++;
      this.update(next.id, { status: 'uploading', bytesSent: 0 });
      void this.run(next).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async run(item: UploadItem): Promise<void> {
    const { api } = this.options;
    const { file } = item;
    const slots = new Map<number, number>();
    const report: ProgressReporter = (slot, loaded) => {
      slots.set(slot, loaded);
      let sent = 0;
      for (const value of slots.values()) sent += value;
      this.update(item.id, { bytesSent: Math.min(sent, file.size) }, false);
    };

    try {
      if (!item.contentType) throw new Error('File was not checked');
      const contentType = item.contentType;
      const guestName = this.options.getGuestName().trim().slice(0, MAX_GUEST_NAME);
      const started = await withRetry(() =>
        api.startUpload({
          fileName: uploadFileName(file.name),
          contentType,
          size: file.size,
          ...(guestName ? { guestName } : {}),
        }),
      );

      if (started.method === 'post') await uploadPost(file, started, report);
      else await uploadMultipart(api, file, started, report);

      this.update(item.id, { status: 'done', bytesSent: file.size });
    } catch (error) {
      this.handleFailure(item, error);
    }
  }

  private handleFailure(item: UploadItem, error: unknown): void {
    if (error instanceof HttpError) {
      const rejectReason = this.rejectReasonFor(item, error.code);
      if (rejectReason) {
        this.update(item.id, { status: 'rejected', rejectReason, bytesSent: 0 });
        return;
      }
    }
    this.update(item.id, { status: 'failed', failure: failureReasonFor(error) });
  }

  private rejectReasonFor(item: UploadItem, code: string | undefined): RejectReason | undefined {
    const { limits } = this.options;
    switch (code) {
      case 'file_too_large': {
        const kind = item.kind ?? 'video';
        return { type: 'tooLarge', kind, limit: kind === 'image' ? limits.maxImageBytes : limits.maxVideoBytes };
      }
      case 'unsupported_type':
        return { type: 'unsupported' };
      case 'extension_mismatch':
        return { type: 'mismatch' };
      case 'empty_file':
        return { type: 'empty' };
      default:
        return undefined;
    }
  }

  private update(id: number, patch: Partial<Omit<UploadItem, 'id' | 'file'>>, immediate = true): void {
    this.items = this.items.map((i) => (i.id === id ? { ...i, ...patch } : i));
    this.emit(immediate);
  }

  private emit(immediate = true): void {
    if (!immediate) {
      this.emitTimer ??= setTimeout(() => this.emit(), PROGRESS_EMIT_MS);
      return;
    }
    clearTimeout(this.emitTimer);
    this.emitTimer = undefined;
    for (const listener of this.listeners) listener();
  }
}

function failureReasonFor(error: unknown): FailureReason {
  if (error instanceof NetworkError) return 'network';
  if (error instanceof HttpError && error.code === 'invalid_code') return 'code';
  return 'server';
}

export function summarize(items: readonly UploadItem[]): QueueSummary {
  const summary: QueueSummary = { total: 0, done: 0, failed: 0, rejected: 0, active: 0, bytesTotal: 0, bytesSent: 0 };
  for (const item of items) {
    if (item.status === 'rejected') {
      summary.rejected++;
      continue;
    }
    summary.total++;
    summary.bytesTotal += item.file.size;
    summary.bytesSent += item.bytesSent;
    if (item.status === 'done') summary.done++;
    else if (item.status === 'failed') summary.failed++;
    else summary.active++;
  }
  return summary;
}
