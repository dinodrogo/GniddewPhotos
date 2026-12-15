import { useRef, useState, type DragEvent } from 'react';
import { strings } from '../strings';

interface FilePickerProps {
  hasFiles: boolean;
  onChoose: () => void;
  onFiles: (files: FileList) => void;
}

function hasDraggedFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes('Files');
}

export function FilePicker({ hasFiles, onChoose, onFiles }: FilePickerProps) {
  const [dragging, setDragging] = useState(false);
  // dragenter/dragleave fire for every child element, so count depth to avoid flicker.
  const depth = useRef(0);

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    depth.current++;
    setDragging(true);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onDragLeave = () => {
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setDragging(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    depth.current = 0;
    setDragging(false);
    if (event.dataTransfer.files.length > 0) onFiles(event.dataTransfer.files);
  };

  return (
    <div
      className={dragging ? 'dropzone dropzone--active' : 'dropzone'}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <button className="button button--primary button--large" type="button" onClick={onChoose}>
        <svg className="button__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M12 5v14M5 12h14" />
        </svg>
        {hasFiles ? strings.pickMore : strings.pickButton}
      </button>
      <p className="dropzone__hint" aria-hidden="true">
        {dragging ? strings.dropActive : strings.dropHint}
      </p>
    </div>
  );
}
