/**
 * Nearby-map pin colours + legend — pure (no Leaflet), shared by the map markers AND the page legend
 * so they never drift.
 *
 *  - All tab: one colour per execution STAGE (`NearbySite.stage`, computed by the API).
 *  - Recce to do / Install tabs: every shown pin reads as that tab's category (unchanged).
 *  - The SELECTED pin keeps its own hue and is set apart by SIZE + a brand-red outline + a white halo, so
 *    the legend needs no "Selected" colour.
 *
 * Stage palette: the amber / green FAMILIES the category pins already use, but a lighter amber and a
 * darker green — the exact category pair (#d97706 / #16a34a) is only ~16 ΔE apart under protanopia,
 * while this set keeps every pair ≥ ~40 ΔE under protan/deutan/tritan simulation (Machado 2009). Purple
 * (not blue) for In review, so it never reads as the blue device-location dot / range ring; near-black
 * slate for Installed (the "done" state recedes, distinct by lightness from all three).
 */

import { RECCE_TODO_PIN_COLOR, READY_INSTALL_PIN_COLOR, type NearbySite, type NearbyStage } from './sites';
import type { NearbyFilter } from './nearby-filter';

export const NEARBY_STAGE_PIN_COLOR: Record<NearbyStage, string> = {
  RECCE_PENDING: '#f59e0b' /* amber-500 */,
  IN_REVIEW: '#9333ea' /* purple-600 */,
  INSTALLATION_PENDING: '#15803d' /* green-700 */,
  INSTALLED: '#0f172a' /* slate-900 */,
};

export const NEARBY_STAGE_LABEL: Record<NearbyStage, string> = {
  RECCE_PENDING: 'Recce pending',
  IN_REVIEW: 'In review',
  INSTALLATION_PENDING: 'Installation pending',
  INSTALLED: 'Installed',
};

/** The All-tab legend, in execution order. */
export const NEARBY_STAGE_ORDER: NearbyStage[] = ['RECCE_PENDING', 'IN_REVIEW', 'INSTALLATION_PENDING', 'INSTALLED'];

/** One legend entry per tab: All = the 4 stages; the category tabs = their single category. */
export function nearbyLegend(filter: NearbyFilter): { key: string; label: string; color: string }[] {
  if (filter === 'recce') return [{ key: 'recce', label: 'Recce to do', color: RECCE_TODO_PIN_COLOR }];
  if (filter === 'install') return [{ key: 'install', label: 'Ready to install', color: READY_INSTALL_PIN_COLOR }];
  return NEARBY_STAGE_ORDER.map((s) => ({ key: s, label: NEARBY_STAGE_LABEL[s], color: NEARBY_STAGE_PIN_COLOR[s] }));
}

/**
 * A row's stage, always one of the four legend buckets. A row WITHOUT a (known) `stage` — an older API
 * payload — is derived from the work flags every nearby row carries (`readyToInstall` → Installation
 * pending; otherwise Recce pending), so no pin is ever an unlabeled colour the legend can't explain.
 */
export function nearbySiteStage(site: Partial<Pick<NearbySite, 'stage' | 'readyToInstall' | 'recceToDo'>>): NearbyStage {
  if (site.stage && site.stage in NEARBY_STAGE_PIN_COLOR) return site.stage;
  if (site.readyToInstall) return 'INSTALLATION_PENDING';
  // recceToDo → Recce pending; with no flag at all we still can't claim review/installed progress.
  return 'RECCE_PENDING';
}

/** A pin's fill: the tab's category colour, or (All) its stage colour. */
export function nearbyPinColor(
  filter: NearbyFilter,
  site: Partial<Pick<NearbySite, 'stage' | 'readyToInstall' | 'recceToDo'>>,
): string {
  if (filter === 'recce') return RECCE_TODO_PIN_COLOR;
  if (filter === 'install') return READY_INSTALL_PIN_COLOR;
  return NEARBY_STAGE_PIN_COLOR[nearbySiteStage(site)];
}

/**
 * Selected-pin outline: the brand red (mirrors --brand-primary #E3000F in globals.css, hard-coded
 * because Leaflet DivIcon markup is built as a string). Red is not one of the four stage hues, so the
 * outline reads on every stage — including the near-black Installed pin, where a dark outline vanished.
 */
export const SELECTED_PIN_OUTLINE = '#E3000F';

/**
 * The DivIcon markup for a pin. Selected = enlarged (28 vs 18 px) + a 3 px brand-red outline + a white
 * halo + a stronger shadow — same fill hue, so it still reads as its stage/category.
 */
export function nearbyPinIcon(color: string, selected = false): { size: number; html: string } {
  const size = selected ? 28 : 18;
  const border = selected ? `3px solid ${SELECTED_PIN_OUTLINE}` : '2px solid #fff';
  const shadow = selected ? '0 0 0 2px #fff, 0 2px 8px rgba(0,0,0,0.55)' : '0 1px 3px rgba(0,0,0,0.4)';
  const html = `<span data-selected="${selected}" style="display:block;width:${size}px;height:${size}px;border-radius:50% 50% 50% 0;background:${color};transform:rotate(-45deg);border:${border};box-shadow:${shadow};"></span>`;
  return { size, html };
}
