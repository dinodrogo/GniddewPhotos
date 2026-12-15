import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';
import { useBeforeUnload } from '../hooks/useBeforeUnload';
import { useWakeLock } from '../hooks/useWakeLock';
import type { Api } from '../lib/api';
import { MEDIA_TYPES, type SizeLimits } from '../lib/media';
import { UploadQueue, summarize, type QueueSummary } from '../lib/queue';
import { loadName, saveName } from '../lib/storage';
import { strings } from '../strings';
import { FileList } from './FileList';
import { FilePicker } from './FilePicker';
import { NameField } from './NameField';
import { ThankYou } from './ThankYou';
import { UploadSummary } from './UploadSummary';

const ACCEPT = MEDIA_TYPES.flatMap((t) => [t.mime, ...t.extensions.map((ext) => `.${ext}`)]).join(',');

interface UploadScreenProps {
  api: Api;
  limits: SizeLimits;
}

function announcement(summary: QueueSummary, finished: boolean): string {
  if (finished) return `${strings.thanksHeading}. ${strings.thanksBody(summary.done)}`;
  const parts: string[] = [];
  if (summary.total > 0) parts.push(strings.summary(summary.done, summary.total));
  if (summary.failed > 0) parts.push(strings.summaryFailed(summary.failed));
  if (summary.rejected > 0) parts.push(strings.summaryRejected(summary.rejected));
  return parts.join('. ');
}

export function UploadScreen({ api, limits }: UploadScreenProps) {
  const [name, setName] = useState(loadName);
  const nameRef = useRef(name);
  const inputRef = useRef<HTMLInputElement>(null);

  const [queue] = useState(() => new UploadQueue({ api, limits, getGuestName: () => nameRef.current }));
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const summary = useMemo(() => summarize(items), [items]);

  const busy = summary.active > 0;
  const finished = !busy && summary.failed === 0 && summary.done > 0;

  useBeforeUnload(busy);
  useWakeLock(busy);

  useEffect(() => {
    nameRef.current = name;
    saveName(name.trim());
  }, [name]);

  const addFiles = useCallback((files: FileList) => queue.add(Array.from(files)), [queue]);

  // Files dropped anywhere on the page are added instead of the browser navigating to them.
  useEffect(() => {
    const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
    const onDragOver = (event: DragEvent) => {
      if (carriesFiles(event)) event.preventDefault();
    };
    const onDrop = (event: DragEvent) => {
      if (event.defaultPrevented || !carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer && event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles]);

  const openPicker = useCallback(() => inputRef.current?.click(), []);
  const retry = useCallback((id: number) => queue.retry(id), [queue]);

  const onInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const { files } = event.target;
    if (files && files.length > 0) addFiles(files);
    event.target.value = '';
  };

  const addMore = () => {
    queue.clearFinished();
    openPicker();
  };

  return (
    <div className="stack stack--loose">
      <p className="intro">{strings.intro}</p>

      <NameField value={name} onChange={setName} />

      <input
        ref={inputRef}
        className="visually-hidden"
        type="file"
        multiple
        accept={ACCEPT}
        onChange={onInputChange}
        tabIndex={-1}
        aria-hidden="true"
      />

      {finished ? (
        <ThankYou count={summary.done} onAddMore={addMore} />
      ) : (
        <FilePicker hasFiles={items.length > 0} onChoose={openPicker} onFiles={addFiles} />
      )}

      {busy && (
        <p className="notice" role="note">
          {strings.keepOpen}
        </p>
      )}

      <UploadSummary summary={summary} onRetryAll={() => queue.retryAllFailed()} />
      <FileList items={items} onRetry={retry} />

      <p className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement(summary, finished)}
      </p>
    </div>
  );
}
