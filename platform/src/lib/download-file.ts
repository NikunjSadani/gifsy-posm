/**
 * Download an auth-gated file (same-origin `/api/...`, the edge proxy injects the cookie→Bearer) into
 * a blob and trigger a browser save — so the caller KNOWS whether it worked and can tell the user
 * (a toast), instead of a plain `<a download>` that fails or succeeds silently.
 *
 * The saved name comes from the response's `Content-Disposition` filename when present, else
 * `fallbackName`. Returns an error message for the user on failure, else null.
 */
/** How long the blob URL stays alive after the save click (the file is in memory until then). */
export const BLOB_REVOKE_DELAY_MS = 60_000;

export async function downloadFile(url: string, fallbackName: string): Promise<string | null> {
  try {
    const res = await fetch(url, { method: 'GET', credentials: 'include' });
    if (!res.ok) {
      if (res.status === 401) return 'Your session has expired — please sign in again.';
      if (res.status === 403) return 'You are not allowed to download this file.';
      return `Download failed (${res.status}). Please try again.`;
    }
    const blob = await res.blob();
    const name = filenameFromDisposition(res.headers.get('content-disposition')) ?? fallbackName;
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke LATE: Safari/iOS can fail a blob download whose URL is revoked straight after the click.
    setTimeout(() => URL.revokeObjectURL(objectUrl), BLOB_REVOKE_DELAY_MS);
    return null;
  } catch {
    return 'Could not download the file. Please check your connection and try again.';
  }
}

/** `attachment; filename*=UTF-8''a%20b.xlsx` / `filename="a b.xlsx"` → `a b.xlsx`; else null. */
export function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) {
    try {
      const v = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ''));
      if (v) return v;
    } catch {
      /* fall through to the plain filename */
    }
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  const v = (plain?.[2] ?? plain?.[1] ?? '').trim();
  return v || null;
}
