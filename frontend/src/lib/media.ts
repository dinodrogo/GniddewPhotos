export type MediaKind = 'image' | 'video';

export interface MediaType {
  mime: string;
  kind: MediaKind;
  extensions: readonly string[];
}

export const MEDIA_TYPES: readonly MediaType[] = [
  { mime: 'image/jpeg', kind: 'image', extensions: ['jpg', 'jpeg'] },
  { mime: 'image/png', kind: 'image', extensions: ['png'] },
  { mime: 'image/gif', kind: 'image', extensions: ['gif'] },
  { mime: 'image/webp', kind: 'image', extensions: ['webp'] },
  { mime: 'image/heic', kind: 'image', extensions: ['heic'] },
  { mime: 'image/heif', kind: 'image', extensions: ['heif'] },
  { mime: 'image/avif', kind: 'image', extensions: ['avif'] },
  { mime: 'video/mp4', kind: 'video', extensions: ['mp4'] },
  { mime: 'video/x-m4v', kind: 'video', extensions: ['m4v'] },
  { mime: 'video/quicktime', kind: 'video', extensions: ['mov', 'qt'] },
  { mime: 'video/3gpp', kind: 'video', extensions: ['3gp', '3gpp'] },
];

export const SNIFF_BYTES = 64;

const HEIC_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm', 'hevs']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'mif2']);
const AVIF_BRANDS = new Set(['avif', 'avis']);
const QUICKTIME_ATOMS = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

export function mediaTypeForMime(mime: string): MediaType | undefined {
  const normalized = mime.trim().toLowerCase();
  return MEDIA_TYPES.find((t) => t.mime === normalized);
}

export function mediaTypeForExtension(ext: string): MediaType | undefined {
  const normalized = ext.trim().toLowerCase().replace(/^\./, '');
  return MEDIA_TYPES.find((t) => t.extensions.includes(normalized));
}

export function extensionOf(fileName: string): string | undefined {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(fileName.trim());
  if (!match || !/[A-Za-z]/.test(match[1])) return undefined;
  return match[1].toLowerCase();
}

export function canonicalExtension(mime: string): string | undefined {
  return mediaTypeForMime(mime)?.extensions[0];
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return '';
  let out = '';
  for (let i = start; i < start + length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((b, i) => bytes[offset + i] === b);
}

function sniffIsoBmff(bytes: Uint8Array): MediaType | undefined {
  if (ascii(bytes, 4, 4) !== 'ftyp') return undefined;

  const boxSize = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  const major = ascii(bytes, 8, 4);
  const brands = [major];
  const end = Math.min(boxSize >= 16 ? boxSize : 16, bytes.length);
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, 4));

  const has = (set: Set<string>) => brands.some((b) => set.has(b));

  if (AVIF_BRANDS.has(major)) return mediaTypeForMime('image/avif');
  if (HEIC_BRANDS.has(major)) return mediaTypeForMime('image/heic');
  if (HEIF_BRANDS.has(major)) {
    if (has(AVIF_BRANDS)) return mediaTypeForMime('image/avif');
    if (has(HEIC_BRANDS)) return mediaTypeForMime('image/heic');
    return mediaTypeForMime('image/heif');
  }
  if (major === 'qt  ') return mediaTypeForMime('video/quicktime');
  if (major.startsWith('3gp') || major.startsWith('3g2')) return mediaTypeForMime('video/3gpp');
  if (major.startsWith('M4V')) return mediaTypeForMime('video/x-m4v');
  if (major.startsWith('M4A') || major.startsWith('M4B') || major.startsWith('M4P')) return undefined;
  if (major === 'crx ' || major === 'jp2 ' || major === 'jpx ') return undefined;
  return mediaTypeForMime('video/mp4');
}

export function sniffMediaType(bytes: Uint8Array): MediaType | undefined {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return mediaTypeForMime('image/jpeg');
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return mediaTypeForMime('image/png');
  const head6 = ascii(bytes, 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return mediaTypeForMime('image/gif');
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return mediaTypeForMime('image/webp');

  const iso = sniffIsoBmff(bytes);
  if (iso) return iso;

  if (QUICKTIME_ATOMS.has(ascii(bytes, 4, 4))) return mediaTypeForMime('video/quicktime');
  return undefined;
}

export interface SizeLimits {
  maxImageBytes: number;
  maxVideoBytes: number;
}

export function maxBytesFor(kind: MediaKind, limits: SizeLimits): number {
  return kind === 'image' ? limits.maxImageBytes : limits.maxVideoBytes;
}

export type DeclaredFileProblem = 'unsupported_type' | 'extension_mismatch' | 'empty_file' | 'file_too_large';

export function checkDeclaredFile(
  fileName: string,
  contentType: string,
  size: number,
  limits: SizeLimits,
): { ok: true; type: MediaType } | { ok: false; problem: DeclaredFileProblem } {
  const type = mediaTypeForMime(contentType);
  if (!type) return { ok: false, problem: 'unsupported_type' };

  const ext = extensionOf(fileName);
  if (ext !== undefined) {
    const extType = mediaTypeForExtension(ext);
    if (!extType || extType.kind !== type.kind) return { ok: false, problem: 'extension_mismatch' };
  }

  if (!Number.isSafeInteger(size) || size <= 0) return { ok: false, problem: 'empty_file' };
  if (size > maxBytesFor(type.kind, limits)) return { ok: false, problem: 'file_too_large' };

  return { ok: true, type };
}

export const DEFAULT_LIMITS: SizeLimits = {
  maxImageBytes: 200 * 1024 * 1024,
  maxVideoBytes: 4 * 1024 * 1024 * 1024,
};
