import type { UploadItem } from '../lib/queue';
import { strings } from '../strings';
import { FileRow } from './FileRow';

interface FileListProps {
  items: readonly UploadItem[];
  onRetry: (id: number) => void;
}

export function FileList({ items, onRetry }: FileListProps) {
  if (items.length === 0) return null;
  return (
    <ul className="files" aria-label={strings.fileListLabel}>
      {items.map((item) => (
        <FileRow key={item.id} item={item} onRetry={onRetry} />
      ))}
    </ul>
  );
}
