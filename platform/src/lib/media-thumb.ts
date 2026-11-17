/**
 * Thumbnail variant of an auth-gated media view URL.
 *
 * The API serves `GET /v1/media/view?key=<k>&size=thumb` — a small JPEG (longest side 400 px) of the
 * SAME watermarked evidence image, generated once and cached server-side (any other `size` is a 400;
 * no `size` = the full image). The browser reaches it through the same-origin proxy path
 * `/api/media/view?…` (the query passes through).
 *
 * Use this for list / grid / queue / report-table / card THUMBNAILS only. Full-size viewers
 * (lightboxes, detail compare views) — and the URL a thumbnail hands to its "open full photo"
 * callback — must keep the plain URL.
 *
 * Rules: only a relative `/api/media/view` URL is rewritten (a `blob:` / `data:` local preview, an
 * absolute/external URL or any other path is returned unchanged); `?` vs `&` is chosen correctly; it
 * is idempotent (an existing `size=thumb` is kept, a different `size` value is replaced — never two
 * `size` params); the rest of the query (e.g. an encoded `key`) is kept byte-for-byte, and a
 * `#fragment` stays last. Composes with `withRetryParam` (`…&size=thumb&retry=1`).
 */

const MEDIA_VIEW_PATH = '/api/media/view';
const THUMB_PARAM = 'size=thumb';

export function thumbSrc(url: string): string {
  if (!url) return url;

  const hashAt = url.indexOf('#');
  const beforeHash = hashAt === -1 ? url : url.slice(0, hashAt);
  const hash = hashAt === -1 ? '' : url.slice(hashAt);

  const qAt = beforeHash.indexOf('?');
  const path = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  if (path !== MEDIA_VIEW_PATH) return url;

  const query = qAt === -1 ? '' : beforeHash.slice(qAt + 1);
  const parts = query.split('&').filter((p) => p !== '');
  const isSize = (p: string) => p === 'size' || p.startsWith('size=');

  if (parts.some(isSize)) {
    // Normalise to exactly one `size=thumb`, at the position of the first existing `size`.
    let placed = false;
    const next: string[] = [];
    for (const p of parts) {
      if (!isSize(p)) next.push(p);
      else if (!placed) {
        next.push(THUMB_PARAM);
        placed = true;
      }
    }
    return `${path}?${next.join('&')}${hash}`;
  }

  return `${path}?${[...parts, THUMB_PARAM].join('&')}${hash}`;
}
