import {
  SNIFF_BYTES,
  checkDeclaredFile,
  extensionOf,
  mediaTypeForExtension,
  mediaTypeForMime,
  sniffMediaType,
  type DeclaredFileProblem,
  type MediaKind,
  type SizeLimits,
} from './media';

export type RejectReason =
  | { type: 'unsupported' }
  | { type: 'mismatch' }
  | { type: 'empty' }
  | { type: 'tooLarge'; kind: MediaKind; limit: number }
  | { type: 'unreadable' };

export type FileCheck =
  | { ok: true; contentType: string; kind: MediaKind }
  | { ok: false; reason: RejectReason };

const MAX_FILE_NAME_LENGTH = 255;

function reasonFor(problem: DeclaredFileProblem, kind: MediaKind, limits: SizeLimits): RejectReason {
  switch (problem) {
    case 'unsupported_type':
      return { type: 'unsupported' };
    case 'extension_mismatch':
      return { type: 'mismatch' };
    case 'empty_file':
      return { type: 'empty' };
    case 'file_too_large':
      return { type: 'tooLarge', kind, limit: kind === 'image' ? limits.maxImageBytes : limits.maxVideoBytes };
  }
}

async function readHead(file: File): Promise<Uint8Array | undefined> {
  try {
    return new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  } catch {
    return undefined;
  }
}

export async function checkFile(file: File, limits: SizeLimits): Promise<FileCheck> {
  const ext = extensionOf(file.name);
  if (ext !== undefined && !mediaTypeForExtension(ext)) return { ok: false, reason: { type: 'unsupported' } };
  if (file.size === 0) return { ok: false, reason: { type: 'empty' } };

  const head = await readHead(file);
  if (!head) return { ok: false, reason: { type: 'unreadable' } };

  const sniffed = sniffMediaType(head);
  if (!sniffed) return { ok: false, reason: { type: 'unsupported' } };

  const declared = file.type ? mediaTypeForMime(file.type) : undefined;
  if (declared && declared.kind !== sniffed.kind) return { ok: false, reason: { type: 'mismatch' } };

  const result = checkDeclaredFile(uploadFileName(file.name), sniffed.mime, file.size, limits);
  if (!result.ok) return { ok: false, reason: reasonFor(result.problem, sniffed.kind, limits) };

  return { ok: true, contentType: sniffed.mime, kind: sniffed.kind };
}

export function uploadFileName(name: string): string {
  const trimmed = name.trim() || 'upload';
  if (trimmed.length <= MAX_FILE_NAME_LENGTH) return trimmed;
  const ext = extensionOf(trimmed);
  const suffix = ext ? `.${ext}` : '';
  return trimmed.slice(0, MAX_FILE_NAME_LENGTH - suffix.length) + suffix;
}
