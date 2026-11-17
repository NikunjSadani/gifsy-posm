/**
 * Provisional Outlet-ID (Site.code) sentinel for the Manual Recce feature.
 *
 * When a field executive submits a MANUAL recce WITHOUT typing an Outlet ID, the Site is created
 * with an internal, unique provisional code `MAN-<uuid>` so the (clientId, code) unique still
 * holds. HO finalises the real Outlet ID at approval, which overwrites this code after the
 * exists-check. Any code still carrying this prefix is a placeholder, NOT a real Outlet ID — the
 * HO queue therefore surfaces `outletId: null` for it, and HO must supply a real one to approve.
 *
 * Centralised here so the recce (submit), recce-ho-review (queue + approve) and any report lane
 * all agree on one convention. Uses node:crypto `randomUUID` — no cuid dependency.
 */
export const PROVISIONAL_CODE_PREFIX = 'MAN-';

/**
 * Is this STORED Site.code a provisional manual-recce placeholder (not yet a real Outlet ID)?
 * Classifies SYSTEM-minted codes, which are always exactly `MAN-<uuid>` — so this stays exact.
 * For USER-TYPED input use {@link isReservedOutletCode}.
 */
export function isProvisionalCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && code.startsWith(PROVISIONAL_CODE_PREFIX);
}

/**
 * What people see in place of a provisional code in server-built output (Excel reports, emails).
 * Mirrors the platform's `PROVISIONAL_OUTLET_LABEL` (platform/src/lib/provisional-code.ts) so the
 * screens and the downloaded files say the same thing. The raw `MAN-<uuid>` is meaningless to people.
 */
export const PROVISIONAL_OUTLET_LABEL = 'Provisional — Outlet ID pending';

/**
 * Short form for the photo watermark: its bitmap font has no em-dash glyph and the strip is narrow.
 */
export const PROVISIONAL_WATERMARK_LABEL = 'PROVISIONAL OUTLET';

/**
 * Label for a provisional code in a server-built report row (Excel + the report screen's cell). Adds a
 * short reference (the uuid's first 8 chars) so two walk-ins stay distinguishable and support can
 * still find the row (the report's Outlet code search matches it). An INACTIVE provisional outlet is
 * the orphan left behind when HO attached its recce to an existing outlet — it will never get an
 * Outlet ID, so it must not claim one is "pending".
 */
export function reportOutletCode(code: string | null | undefined, status?: string | null): string {
  if (!isProvisionalCode(code)) return code ?? '';
  const ref = (code as string).slice(PROVISIONAL_CODE_PREFIX.length, PROVISIONAL_CODE_PREFIX.length + 8);
  const head = status === 'INACTIVE' ? 'Provisional walk-in (inactive)' : PROVISIONAL_OUTLET_LABEL;
  return ref ? `${head} · ref ${ref}` : head;
}

/** Human-readable outlet code: the provisional label for a `MAN-` code, else the code unchanged. */
export function displayOutletCode(code: string | null | undefined): string {
  if (code == null) return '';
  return isProvisionalCode(code) ? PROVISIONAL_OUTLET_LABEL : code;
}

/** The 400 message for a user-supplied Outlet ID that uses the reserved prefix. */
export const RESERVED_PREFIX_MESSAGE = `Outlet ID cannot start with the reserved prefix "${PROVISIONAL_CODE_PREFIX}".`;

/**
 * Does a USER-SUPPLIED Outlet ID use the reserved provisional prefix — case- and space-insensitively
 * (`MAN-x`, `man-x`, ` Man-x ` all do)? Outlet IDs match case-insensitively + trimmed
 * (common/outlet-code), so the reserved-prefix guard must fold the same way or `man-x` would slip
 * past it. Enforced on every user-write path: manual-recce typed Outlet ID (DTO + service), HO
 * approveManual, admin site create/update, outlet bulk upload (new rows).
 */
export function isReservedOutletCode(raw: string | null | undefined): boolean {
  return (raw ?? '').trim().toLowerCase().startsWith(PROVISIONAL_CODE_PREFIX.toLowerCase());
}
