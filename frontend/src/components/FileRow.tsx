import { memo } from 'react';
import { formatBytes, percent } from '../lib/format';
import type { UploadItem } from '../lib/queue';
import type { RejectReason } from '../lib/validate';
import { strings } from '../strings';

interface FileRowProps {
  item: UploadItem;
  onRetry: (id: number) => void;
}

function rejectMessage(reason: RejectReason): string {
  switch (reason.type) {
    case 'unsupported':
      return strings.reasons.unsupported;
    case 'mismatch':
      return strings.reasons.mismatch;
    case 'empty':
      return strings.reasons.empty;
    case 'tooLarge':
      return strings.reasons.tooLarge(reason.kind, formatBytes(reason.limit));
    case 'unreadable':
      return strings.reasons.unreadable;
  }
}

function statusText(item: UploadItem): string {
  switch (item.status) {
    case 'queued':
      return strings.status.queued;
    case 'checking':
      return strings.status.checking;
    case 'uploading':
      return strings.status.uploading(percent(item.bytesSent, item.file.size));
    case 'done':
      return strings.status.done;
    case 'failed':
      return `${strings.status.failed}. ${strings.failures[item.failure ?? 'server']}`;
    case 'rejected':
      return item.rejectReason ? rejectMessage(item.rejectReason) : strings.status.rejected;
  }
}

function KindIcon({ item }: { item: UploadItem }) {
  if (item.status === 'done') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
    );
  }
  if (item.kind === 'video') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <rect x="3" y="5" width="18" height="14" rx="3" />
        <path d="M10 9.5v5l4.5-2.5Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M3 16l5-5 4 4 3-3 6 6" />
    </svg>
  );
}

export const FileRow = memo(function FileRow({ item, onRetry }: FileRowProps) {
  const name = item.file.name || strings.untitledFile;
  const showProgress = item.status === 'uploading' || item.status === 'queued';

  return (
    <li className={`file file--${item.status}`}>
      <span className="file__icon">
        <KindIcon item={item} />
      </span>
      <div className="file__body">
        <div className="file__header">
          <span className="file__name" title={name}>
            {name}
          </span>
          <span className="file__size">{formatBytes(item.file.size)}</span>
        </div>
        {showProgress && (
          <progress
            className="progress progress--small"
            max={100}
            value={percent(item.bytesSent, item.file.size)}
            aria-label={strings.progressLabel(name)}
          />
        )}
        <p className="file__status">{statusText(item)}</p>
      </div>
      {item.status === 'failed' && (
        <button
          className="button button--secondary button--small"
          type="button"
          onClick={() => onRetry(item.id)}
          aria-label={strings.retryLabel(name)}
        >
          {strings.retry}
        </button>
      )}
    </li>
  );
});
