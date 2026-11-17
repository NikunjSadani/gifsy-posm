/**
 * Provisional Outlet-ID display helpers — the platform mirror of `api/src/common/provisional-code.ts`.
 *
 * A MANUAL (walk-in) recce submitted WITHOUT an Outlet ID creates its Site with a system-minted
 * placeholder code `MAN-<uuid>`; Head Office assigns the real Outlet ID at HO approval. That raw
 * uuid is meaningless to people, so every screen that DISPLAYS an outlet code should route it
 * through {@link displayOutletCode} (strings / aria-labels) or `<OutletCode>` (rendered UI).
 *
 * Keep the prefix + exact `startsWith` check identical to the API's `isProvisionalCode` (system-
 * minted codes are always exactly `MAN-<uuid>`).
 */
export const PROVISIONAL_CODE_PREFIX = 'MAN-';

/** Plain-text label shown in place of a provisional code. */
export const PROVISIONAL_OUTLET_LABEL = 'Provisional — Outlet ID pending';

/** Explanation (tooltip / hint) for a provisional code. */
export const PROVISIONAL_OUTLET_EXPLANATION = 'Outlet ID will be assigned by Head Office at approval';

/** Is this stored Site.code a provisional manual-recce placeholder (not yet a real Outlet ID)? */
export function isProvisionalCode(code?: string | null): boolean {
  return typeof code === 'string' && code.startsWith(PROVISIONAL_CODE_PREFIX);
}

/** Human-readable outlet code: the provisional label for a `MAN-` code, else the code unchanged. */
export function displayOutletCode(code?: string | null): string {
  if (code == null) return '';
  return isProvisionalCode(code) ? PROVISIONAL_OUTLET_LABEL : code;
}
