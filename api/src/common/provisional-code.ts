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
