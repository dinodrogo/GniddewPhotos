import { describe, expect, it } from 'vitest';
import { SNIFF_BYTES, checkDeclaredFile, maxBytesFor, sniffMediaType, type SizeLimits } from '../lambda/shared/media.js';

function bytes(...parts: (string | number[])[]): Uint8Array {
  const out: number[] = [];
  for (const part of parts) {
    if (typeof part === 'string') for (const ch of part) out.push(ch.charCodeAt(0));
    else out.push(...part);
  }
  while (out.length < SNIFF_BYTES) out.push(0);
  return Uint8Array.from(out);
}

function u32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function ftyp(major: string, compatible: string[]): Uint8Array {
  const size = 16 + compatible.length * 4;
  return bytes(u32(size), 'ftyp', major, u32(0), compatible.join(''));
}

const mime = (data: Uint8Array) => sniffMediaType(data)?.mime;

describe('sniffMediaType', () => {
  it.each([
    ['JPEG', bytes([0xff, 0xd8, 0xff, 0xe1]), 'image/jpeg'],
    ['PNG', bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
    ['GIF87a', bytes('GIF87a'), 'image/gif'],
    ['GIF89a', bytes('GIF89a'), 'image/gif'],
    ['WEBP', bytes('RIFF', u32(1234), 'WEBPVP8 '), 'image/webp'],
    ['HEIC', ftyp('heic', ['mif1', 'heic']), 'image/heic'],
    ['mif1 with heic compatible brand', ftyp('mif1', ['mif1', 'heic']), 'image/heic'],
    ['plain mif1', ftyp('mif1', ['mif1', 'miaf']), 'image/heif'],
    ['AVIF', ftyp('avif', ['avif', 'mif1', 'miaf']), 'image/avif'],
    ['mif1 with avif compatible brand', ftyp('mif1', ['mif1', 'avif']), 'image/avif'],
    ['iPhone MOV', ftyp('qt  ', ['qt  ']), 'video/quicktime'],
    ['MP4 isom', ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']), 'video/mp4'],
    ['MP4 mp42', ftyp('mp42', ['mp42', 'isom']), 'video/mp4'],
    ['M4V', ftyp('M4V ', ['M4V ', 'mp42']), 'video/x-m4v'],
    ['3GP', ftyp('3gp4', ['3gp4', 'isom']), 'video/3gpp'],
    ['legacy QuickTime moov atom', bytes(u32(0x1000), 'moov'), 'video/quicktime'],
    ['legacy QuickTime wide atom', bytes(u32(8), 'wide', u32(0x1000), 'mdat'), 'video/quicktime'],
  ])('detects %s', (_name, data, expected) => {
    expect(mime(data)).toBe(expected);
  });

  it.each([
    ['M4A audio', ftyp('M4A ', ['M4A ', 'mp42', 'isom'])],
    ['JPEG 2000', ftyp('jp2 ', ['jp2 '])],
    ['PDF', bytes('%PDF-1.7\n')],
    ['ZIP', bytes([0x50, 0x4b, 0x03, 0x04])],
    ['HTML', bytes('<!DOCTYPE html><html>')],
    ['EXE', bytes('MZ', [0x90, 0x00, 0x03])],
    ['empty input', new Uint8Array(0)],
    ['truncated JPEG', Uint8Array.from([0xff, 0xd8])],
  ])('rejects %s', (_name, data) => {
    expect(sniffMediaType(data)).toBeUndefined();
  });

  it('reports the kind of the detected type', () => {
    expect(sniffMediaType(ftyp('qt  ', ['qt  ']))?.kind).toBe('video');
    expect(sniffMediaType(ftyp('heic', ['heic']))?.kind).toBe('image');
  });
});

describe('checkDeclaredFile', () => {
  const limits: SizeLimits = { maxImageBytes: 1000, maxVideoBytes: 5000 };

  it('accepts a matching name and type', () => {
    const result = checkDeclaredFile('IMG_0001.HEIC', 'image/heic', 500, limits);
    expect(result).toEqual({ ok: true, type: expect.objectContaining({ mime: 'image/heic', kind: 'image' }) });
  });

  it('accepts another extension of the same kind', () => {
    expect(checkDeclaredFile('photo.jpg', 'image/heic', 500, limits).ok).toBe(true);
    expect(checkDeclaredFile('clip.mp4', 'video/quicktime', 500, limits).ok).toBe(true);
  });

  it('accepts a name without an extension', () => {
    expect(checkDeclaredFile('photo', 'image/jpeg', 500, limits).ok).toBe(true);
  });

  it('treats a numeric pseudo-extension as no extension', () => {
    expect(checkDeclaredFile('IMG.0001', 'image/jpeg', 500, limits).ok).toBe(true);
  });

  it('rejects an extension of the other kind', () => {
    expect(checkDeclaredFile('clip.mov', 'image/jpeg', 500, limits)).toEqual({
      ok: false,
      problem: 'extension_mismatch',
    });
  });

  it('rejects an unknown extension', () => {
    expect(checkDeclaredFile('setup.exe', 'image/jpeg', 500, limits)).toEqual({
      ok: false,
      problem: 'extension_mismatch',
    });
  });

  it('rejects a content type that is not allowed', () => {
    expect(checkDeclaredFile('doc.pdf', 'application/pdf', 500, limits)).toEqual({
      ok: false,
      problem: 'unsupported_type',
    });
    expect(checkDeclaredFile('song.m4a', 'audio/mp4', 500, limits)).toEqual({
      ok: false,
      problem: 'unsupported_type',
    });
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects size %s as empty', (size) => {
    expect(checkDeclaredFile('a.jpg', 'image/jpeg', size, limits)).toEqual({ ok: false, problem: 'empty_file' });
  });

  it('applies the limit of the declared kind', () => {
    expect(checkDeclaredFile('a.jpg', 'image/jpeg', 1000, limits).ok).toBe(true);
    expect(checkDeclaredFile('a.jpg', 'image/jpeg', 1001, limits)).toEqual({ ok: false, problem: 'file_too_large' });
    expect(checkDeclaredFile('a.mov', 'video/quicktime', 5000, limits).ok).toBe(true);
    expect(checkDeclaredFile('a.mov', 'video/quicktime', 5001, limits)).toEqual({
      ok: false,
      problem: 'file_too_large',
    });
  });

  it('maxBytesFor picks the limit by kind', () => {
    expect(maxBytesFor('image', limits)).toBe(1000);
    expect(maxBytesFor('video', limits)).toBe(5000);
  });
});
