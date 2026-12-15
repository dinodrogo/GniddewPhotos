import { percent } from '../lib/format';
import type { QueueSummary } from '../lib/queue';
import { strings } from '../strings';

interface UploadSummaryProps {
  summary: QueueSummary;
  onRetryAll: () => void;
}

export function UploadSummary({ summary, onRetryAll }: UploadSummaryProps) {
  const { total, done, failed, rejected, active, bytesSent, bytesTotal } = summary;
  if (total === 0 && rejected === 0) return null;

  return (
    <section className="summary">
      {total > 0 && (
        <>
          <p className="summary__count">{strings.summary(done, total)}</p>
          {active > 0 && (
            <progress
              className="progress"
              max={100}
              value={percent(bytesSent, bytesTotal)}
              aria-label={strings.summary(done, total)}
            />
          )}
        </>
      )}
      {failed > 0 && (
        <div className="summary__row">
          <p className="summary__note summary__note--error">{strings.summaryFailed(failed)}</p>
          <button className="button button--secondary button--small" type="button" onClick={onRetryAll}>
            {strings.retryAll}
          </button>
        </div>
      )}
      {rejected > 0 && <p className="summary__note">{strings.summaryRejected(rejected)}</p>}
    </section>
  );
}
