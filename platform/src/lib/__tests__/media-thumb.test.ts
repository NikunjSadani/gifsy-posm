import { describe, it, expect } from 'vitest';
import { thumbSrc } from '../media-thumb';
import { withRetryParam } from '../use-image-retry';

describe('thumbSrc — the /api/media/view thumbnail variant', () => {
  it('adds size=thumb to a media view URL with &', () => {
    expect(thumbSrc('/api/media/view?key=k1')).toBe('/api/media/view?key=k1&size=thumb');
  });

  it('keeps an encoded key byte-for-byte', () => {
    expect(thumbSrc('/api/media/view?key=posm-media%2Fc1%2Fa%20b.jpg')).toBe(
      '/api/media/view?key=posm-media%2Fc1%2Fa%20b.jpg&size=thumb',
    );
  });

  it('appends after other params', () => {
    expect(thumbSrc('/api/media/view?key=k1&v=2')).toBe('/api/media/view?key=k1&v=2&size=thumb');
  });

  it('uses ? when the URL has no query yet, and no double separator for a trailing ? or &', () => {
    expect(thumbSrc('/api/media/view')).toBe('/api/media/view?size=thumb');
    expect(thumbSrc('/api/media/view?')).toBe('/api/media/view?size=thumb');
    expect(thumbSrc('/api/media/view?key=k1&')).toBe('/api/media/view?key=k1&size=thumb');
  });

  it('is idempotent — never adds size twice', () => {
    const once = thumbSrc('/api/media/view?key=k1');
    expect(thumbSrc(once)).toBe(once);
    expect(thumbSrc('/api/media/view?size=thumb&key=k1')).toBe('/api/media/view?size=thumb&key=k1');
  });

  it('replaces a different size value rather than adding a second size param', () => {
    expect(thumbSrc('/api/media/view?key=k1&size=full')).toBe('/api/media/view?key=k1&size=thumb');
  });

  it('keeps a #fragment at the end', () => {
    expect(thumbSrc('/api/media/view?key=k1#x')).toBe('/api/media/view?key=k1&size=thumb#x');
  });

  it('leaves non-media-view URLs untouched (local previews, other assets, external URLs)', () => {
    for (const u of [
      '',
      'blob:http://localhost:3000/9a1b-uuid',
      'data:image/jpeg;base64,AAAA',
      '/brand/logo.svg',
      '/api/media/upload?key=k',
      '/api/media/viewer?key=k',
      'https://storage.example.com/media/view?key=k',
      '/v1/media/view?key=k',
    ]) {
      expect(thumbSrc(u)).toBe(u);
    }
  });

  it('composes with the image-retry param (thumb first, then retry=1)', () => {
    expect(withRetryParam(thumbSrc('/api/media/view?key=k1'))).toBe('/api/media/view?key=k1&size=thumb&retry=1');
  });
});
