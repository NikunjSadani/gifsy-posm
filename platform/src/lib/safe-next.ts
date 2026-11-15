/**
 * Validate a `next` return path (e.g. the proxy's busy redirect `/auth/login?busy=1&next=…`) so it can
 * only ever point back into THIS app — never an open redirect.
 *
 * Accepts only a same-origin RELATIVE path: must start with a single `/`, no `//` or `/\` (browsers read
 * both as protocol-relative → another host), no backslashes or control characters anywhere, must still
 * resolve to the same origin, and must not point back at the login page (no loop). Returns the
 * normalised `pathname + search + hash`, or null.
 */
const PROBE_ORIGIN = 'https://same-origin.invalid';

export function safeNextPath(raw: string | null | undefined): string | null {
  if (!raw || raw.length > 2048) return null;
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, PROBE_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PROBE_ORIGIN) return null;
  if (url.pathname === '/auth/login' || url.pathname.startsWith('/auth/login/')) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
